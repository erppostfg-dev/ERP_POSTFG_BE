import fsp from 'fs/promises';
import path from 'path';
import { AppDataSource } from '../../../config/data-source';
import { env } from '../../../config/env';
import {
  DASH_ISSUE_SHEETS, DASH_RULE_CHANGES, DASH_TREND, ERROR_CODES, errorMessage, INTRANSIT_FOLDERS, INTRANSIT_RUN_KIND, QC_DASH_SHEETS, QC_FLOW, TABLES,
  type QcFlowType,
} from '../../../constants';
import { IntransitRun } from '../../../entities';
import { appError } from '../../../utils/AppError';
import { checkDate, istToday } from '../input-store';
import { qcReportDir } from '../qc/store';
import { flowUnits, QcChannelRow, totalIntransit } from '../qc/summary';
import { storageOn } from '../s3/scope';
import { head } from '../s3/store';
import type { WhSummaryRow } from '../stages/wh-summary';
import { finalOnOrBefore, pickFinalRuns, RunHead, runHeads } from './final-run';

/*
 * GET /intransit/dashboard/trend and /day (2026-12-13, plan v2 2c): nothing new stored on a build. The day totals are
 * the builds' own numbers: B2C = the stored WH table (result.whSummary, rounded per row = the mail), B2B = the stored
 * channel table (summary = result.channels; flowUnits reads its three shapes). One narrow query for the heads, then one
 * per report kind for the final builds' columns (JSON_EXTRACT; never the log nor the whole result).
 */

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** A JSON column / JSON_EXTRACT as the driver gives it (parsed, or text). */
const json = <T>(v: unknown, fallback: T): T => {
  if (v === null || v === undefined) return fallback;
  if (typeof v !== 'string') return v as T;
  try {
    const p = JSON.parse(v) as T | null;
    return p ?? fallback;
  } catch {
    return fallback;
  }
};

const sum = <T>(rows: readonly T[], f: (r: T) => number): number => rows.reduce((t, r) => t + (Number(f(r)) || 0), 0);

/** ?days= of the trend: a whole number 1..DAYS_MAX (default DAYS_DEFAULT); 400 otherwise. */
export const trendDays = (raw: unknown): number => {
  if (raw === undefined || raw === '') return DASH_TREND.DAYS_DEFAULT;
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > DASH_TREND.DAYS_MAX) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([
      { field: 'days', code: ERROR_CODES.FIELD_NOT_INT_RANGE, message: errorMessage(ERROR_CODES.FIELD_NOT_INT_RANGE, 'days', 1, DASH_TREND.DAYS_MAX) },
    ]);
  }
  return n;
};

/** Issue counts of a build: the rows of its issue sheets (a sheet the build does not have is left out). */
export const issuesOf = (sheetRows: Record<string, number> | null, kind: keyof typeof DASH_ISSUE_SHEETS): Record<string, number> =>
  Object.fromEntries(DASH_ISSUE_SHEETS[kind].filter((s) => typeof sheetRows?.[s] === 'number').map((s) => [s, sheetRows?.[s] as number]));

// ---- trend ---------------------------------------------------------------------------------------------------------

export interface DashWh {
  wh: string;
  units: number;
  gmv: number;
  cogs: number;
}

export interface DashB2cPoint {
  runId: string;
  units: number;
  gmv: number;
  cogs: number;
  byWh: DashWh[];
  /** Units of the unsynced (quarantined) table; null before 2026-12-02 (no such table). */
  unsyncedUnits: number | null;
  issues: Record<string, number>;
}

export interface DashChannel {
  channel: string;
  units: number;
  gmv: number;
  cogs: number;
  soh: number;
  totalIntransit: number;
}

export interface DashB2bPoint {
  runId: string;
  units: number;
  gmv: number;
  cogs: number;
  soh: number;
  totalIntransit: number;
  /** Units per flow Stock Type; null unless every channel row is of the 2026-12-11 layout (layout 2). */
  flow: Record<QcFlowType, number> | null;
  byChannel: DashChannel[];
  issues: Record<string, number>;
}

export interface DashTrend {
  from: string;
  to: string;
  markers: { day: string; kind: 'report' | 'qc_report'; text: string }[];
  days: { day: string; b2c: DashB2cPoint | null; b2b: DashB2bPoint | null }[];
}

/** A B2C build's day totals: Σ of its stored (rounded) WH rows = the mail's Total. Pure. */
export const b2cPoint = (runId: string, wh: WhSummaryRow[] | null, unsynced: WhSummaryRow[] | null, sheetRows: Record<string, number> | null): DashB2cPoint => {
  const rows = wh ?? [];
  return {
    runId, units: sum(rows, (r) => r.units), gmv: sum(rows, (r) => r.gmv), cogs: sum(rows, (r) => r.cogs),
    byWh: rows.map((r) => ({ wh: r.wh, units: r.units, gmv: r.gmv, cogs: r.cogs })),
    unsyncedUnits: unsynced ? sum(unsynced, (r) => r.units) : null,
    issues: issuesOf(sheetRows, INTRANSIT_RUN_KIND.REPORT),
  };
};

/**
 * Total In-transit of a stored channel row: layout 2 its own Working + RTS + Dispatched; a build of 2026-12-10 the same
 * from its per-status units; older builds (no per-status units) their in-transit units.
 */
export const channelIntransit = (r: QcChannelRow): number => {
  if (r.layout === 2) return r.totalIntransitUnits ?? totalIntransit(flowUnits(r));
  if (r.statusUnits && Object.keys(r.statusUnits).length) return totalIntransit(flowUnits(r));
  return r.intransitUnits ?? 0;
};

/** A B2B build's day totals from its stored channel table. Pure. */
export const b2bPoint = (runId: string, channels: QcChannelRow[] | null, sheetRows: Record<string, number> | null): DashB2bPoint => {
  const rows = channels ?? [];
  const layout2 = rows.length > 0 && rows.every((r) => r.layout === 2);
  const flow = layout2
    ? (Object.fromEntries(QC_FLOW.map((s) => [s, sum(rows, (r) => flowUnits(r)[s])])) as Record<QcFlowType, number>)
    : null;
  const byChannel = rows.map((r) => ({ channel: r.channel, units: r.units ?? 0, gmv: r.gmv ?? 0, cogs: r.cogs ?? 0, soh: r.sohUnits ?? 0, totalIntransit: channelIntransit(r) }));
  return {
    runId, units: sum(byChannel, (c) => c.units), gmv: sum(byChannel, (c) => c.gmv), cogs: sum(byChannel, (c) => c.cogs),
    soh: sum(byChannel, (c) => c.soh), totalIntransit: sum(byChannel, (c) => c.totalIntransit), flow, byChannel,
    issues: issuesOf(sheetRows, INTRANSIT_RUN_KIND.QC_REPORT),
  };
};

/** The trend's days from..to, each with its final builds' points (null: no final build that day = a gap). Pure. */
export const shapeTrend = (
  from: string, to: string, b2c: Map<string, DashB2cPoint>, b2b: Map<string, DashB2bPoint>,
): DashTrend => {
  const days: DashTrend['days'] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push({ day: d, b2c: b2c.get(d) ?? null, b2b: b2b.get(d) ?? null });
  return { from, to, markers: DASH_RULE_CHANGES.filter((m) => m.day >= from && m.day <= to).map((m) => ({ ...m })), days };
};

/** The final build per day from `start` on (a report's line starts at its own start day). */
const finalsFrom = (heads: RunHead[], kind: typeof INTRANSIT_RUN_KIND.REPORT | typeof INTRANSIT_RUN_KIND.QC_REPORT, start: string): Map<string, RunHead> =>
  new Map([...pickFinalRuns(heads, kind)].filter(([d]) => d >= start));

export const dashTrend = async (days: number): Promise<DashTrend> => {
  const to = istToday();
  const from = addDays(to, -(days - 1));
  const heads = await runHeads([INTRANSIT_RUN_KIND.REPORT, INTRANSIT_RUN_KIND.QC_REPORT], from, to);
  const b2cFinal = finalsFrom(heads, INTRANSIT_RUN_KIND.REPORT, DASH_TREND.B2C_START);
  const b2bFinal = finalsFrom(heads, INTRANSIT_RUN_KIND.QC_REPORT, DASH_TREND.B2B_START);
  const b2c = new Map<string, DashB2cPoint>();
  const b2b = new Map<string, DashB2bPoint>();
  const b2cIds = [...b2cFinal.values()].map((h) => h.id);
  if (b2cIds.length) {
    const rows = await AppDataSource.query<{ id: string | number; sheet_rows: unknown; wh: unknown; unsynced: unknown }[]>(
      `SELECT id, sheet_rows, JSON_EXTRACT(result, '$.whSummary') AS wh, JSON_EXTRACT(result, '$.whSummaryUnsynced') AS unsynced
         FROM ${TABLES.INTRANSIT_RUNS} WHERE id IN (?)`,
      [b2cIds],
    );
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    for (const [d, h] of b2cFinal) {
      const r = byId.get(h.id);
      if (r) b2c.set(d, b2cPoint(h.id, json<WhSummaryRow[] | null>(r.wh, null), json<WhSummaryRow[] | null>(r.unsynced, null), json<Record<string, number> | null>(r.sheet_rows, null)));
    }
  }
  const b2bIds = [...b2bFinal.values()].map((h) => h.id);
  if (b2bIds.length) {
    const rows = await AppDataSource.query<{ id: string | number; summary: unknown; sheet_rows: unknown }[]>(
      `SELECT id, summary, sheet_rows FROM ${TABLES.INTRANSIT_RUNS} WHERE id IN (?)`,
      [b2bIds],
    );
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    for (const [d, h] of b2bFinal) {
      const r = byId.get(h.id);
      if (r) b2b.set(d, b2bPoint(h.id, json<QcChannelRow[] | null>(r.summary, null), json<Record<string, number> | null>(r.sheet_rows, null)));
    }
  }
  return shapeTrend(from, to, b2c, b2b);
};

// ---- the picked day ------------------------------------------------------------------------------------------------

export interface DashShown {
  day: string;
  runId: string;
  finishedAt: string | null;
}

export interface DashB2cDay {
  shown: DashShown | null;
  /** The asked day has no final B2C build (an earlier day's is shown, or none). */
  latestMissing: boolean;
  /** Summary_Dashboard rows (shipment units per Final Status: the PO-stage strip). */
  summary: Record<string, unknown>[];
  whSummary: WhSummaryRow[];
  whSummaryUnsynced: WhSummaryRow[] | null;
  sheetRows: Record<string, number>;
  warnings: string[];
  /** Inputs of an earlier day the build used. */
  inputsEarlier: { name: string; date: string }[];
  /** Fetches before the build that went wrong. */
  fetchedErrors: { source: string; error: string }[];
}

export interface DashFile {
  name: string;
  key: string;
  etag: string;
  size: number;
}

export interface DashB2bDay {
  shown: DashShown | null;
  latestMissing: boolean;
  channels: QcChannelRow[];
  sheetRows: Record<string, number>;
  inputsUsed: { name: string; from: string; day: string | null; at: string | null }[];
  portals: { portal: string; report: string; status: string }[];
  warnings: string[];
  /** The build's sheets saved for the dashboard (QC_DASH_SHEETS; open with GET /snapshot/file?key=). Empty for older builds. */
  files: DashFile[];
}

export interface DashDay {
  requested: string;
  b2c: DashB2cDay;
  b2b: DashB2bDay;
}

const shownOf = (h: RunHead, finishedAt: unknown): DashShown => ({
  day: h.asOf, runId: h.id, finishedAt: finishedAt ? new Date(finishedAt as string).toISOString() : null,
});

/** The B2C part of the day. Pure. */
export const b2cDay = (requested: string, h: RunHead | null, row: Record<string, unknown> | null): DashB2cDay => {
  if (!h || !row) return { shown: null, latestMissing: true, summary: [], whSummary: [], whSummaryUnsynced: null, sheetRows: {}, warnings: [], inputsEarlier: [], fetchedErrors: [] };
  const fetched = json<{ source?: string; error?: string | null }[]>(row.fetched, []);
  return {
    shown: shownOf(h, row.finished_at), latestMissing: h.asOf !== requested,
    summary: json<Record<string, unknown>[]>(row.summary, []),
    whSummary: json<WhSummaryRow[]>(row.wh, []),
    whSummaryUnsynced: json<WhSummaryRow[] | null>(row.unsynced, null),
    sheetRows: json<Record<string, number>>(row.sheet_rows, {}),
    warnings: json<string[]>(row.warnings, []),
    inputsEarlier: json<{ name: string; date: string }[]>(row.earlier, []),
    fetchedErrors: (Array.isArray(fetched) ? fetched : []).filter((f) => !!f?.error).map((f) => ({ source: String(f.source ?? ''), error: String(f.error) })),
  };
};

/** The B2B part of the day. Pure. */
export const b2bDay = (requested: string, h: RunHead | null, row: Record<string, unknown> | null, files: DashFile[] = []): DashB2bDay => {
  if (!h || !row) return { shown: null, latestMissing: true, channels: [], sheetRows: {}, inputsUsed: [], portals: [], warnings: [], files: [] };
  const portals = json<{ portal?: string; report?: string; status?: string }[] | null>(row.portals, null) ?? [];
  return {
    shown: shownOf(h, row.finished_at), latestMissing: h.asOf !== requested,
    channels: json<QcChannelRow[]>(row.summary, []),
    sheetRows: json<Record<string, number>>(row.sheet_rows, {}),
    inputsUsed: json<DashB2bDay['inputsUsed']>(row.inputs, []),
    portals: (Array.isArray(portals) ? portals : []).map((p) => ({ portal: String(p.portal ?? ''), report: String(p.report ?? ''), status: String(p.status ?? '') })),
    warnings: json<string[]>(row.warnings, []),
    files,
  };
};

/** The QC_DASH_SHEETS a B2B build saved (S3: beside its workbook; disk: its run folder's sheets/). */
export const qcDashFiles = async (h: RunHead): Promise<DashFile[]> => {
  const out: DashFile[] = [];
  if (storageOn()) {
    const base = qcReportDir({ asOf: h.asOf, options: { folder: h.folder } } as unknown as IntransitRun, h.scope);
    if (!base) return out;
    for (const name of QC_DASH_SHEETS) {
      const key = `${base}sheets/${name}.csv.gz`;
      const got = await head(key).catch(() => null);
      if (got) out.push({ name, key, etag: got.etag, size: got.size });
    }
    return out;
  }
  for (const name of QC_DASH_SHEETS) {
    const st = await fsp.stat(path.join(path.resolve(env.intransit.dir), INTRANSIT_FOLDERS.RUNS, h.id, 'sheets', `${name}.csv.gz`)).catch(() => null);
    if (st) out.push({ name, key: `disk:${h.id}/${name}`, etag: `${st.size}-${Math.round(st.mtimeMs)}`, size: st.size });
  }
  return out;
};

export const dashDay = async (date: unknown): Promise<DashDay> => {
  const requested = checkDate(date);
  const heads = await runHeads([INTRANSIT_RUN_KIND.REPORT, INTRANSIT_RUN_KIND.QC_REPORT], addDays(requested, -DASH_TREND.DAY_LOOK_BACK_DAYS), requested);
  const hc = finalOnOrBefore(heads, INTRANSIT_RUN_KIND.REPORT, requested);
  const hb = finalOnOrBefore(heads, INTRANSIT_RUN_KIND.QC_REPORT, requested);
  const [rc] = hc
    ? await AppDataSource.query<Record<string, unknown>[]>(
      `SELECT id, finished_at, summary, sheet_rows,
              JSON_EXTRACT(result, '$.whSummary') AS wh, JSON_EXTRACT(result, '$.whSummaryUnsynced') AS unsynced,
              JSON_EXTRACT(result, '$.warnings') AS warnings, JSON_EXTRACT(result, '$.inputsUsed.earlier') AS earlier,
              JSON_EXTRACT(result, '$.fetched') AS fetched
         FROM ${TABLES.INTRANSIT_RUNS} WHERE id = ?`,
      [hc.id],
    )
    : [];
  const [rb] = hb
    ? await AppDataSource.query<Record<string, unknown>[]>(
      `SELECT id, finished_at, summary, sheet_rows,
              JSON_EXTRACT(result, '$.inputsUsed') AS inputs, JSON_EXTRACT(result, '$.portals') AS portals,
              JSON_EXTRACT(result, '$.warnings') AS warnings
         FROM ${TABLES.INTRANSIT_RUNS} WHERE id = ?`,
      [hb.id],
    )
    : [];
  return {
    requested,
    b2c: b2cDay(requested, hc, rc ?? null),
    b2b: b2bDay(requested, hb, rb ?? null, hb && rb ? await qcDashFiles(hb) : []),
  };
};
