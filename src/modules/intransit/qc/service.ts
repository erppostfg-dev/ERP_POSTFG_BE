import { AppDataSource } from '../../../config/data-source';
import { env } from '../../../config/env';
import { ERROR_CODES, QC_CHANNELS, QC_GRN_FILES, QC_GRN_MAILS, QC_INPUT_CATALOG, QC_PORTAL_REPORTS, QC_SOH_FILES } from '../../../constants';
import { appError } from '../../../utils/AppError';
import { checkDate, istToday } from '../input-store';
import { activeRuns, latestQcRunOf, qcRunsOfDays, Requester, RunView } from '../runs.service';
import { readQcFile, tableCsv } from './files';
import { storageOn } from '../s3/scope';
import type { PortalReportStatus } from './portals/fetch';
import { robotsAllowed } from './portals/guard';
import { LedgerEntry, readDay, readLoginDay } from './portals/ledger';
import { PersonLoginView, personLoginView, readPersonLogin } from './portals/person-login';
import { grnHistoryOf, mergeIntoHistory, resolveQcInputs, saveQcInput } from './store';

/*
 * The QC / B2B report's page (2026-12-02, R1 step 2): what each QC file is for a day, uploads, and the channel table of
 * the day's build. Routes in routes/intransit.routes.ts (/intransit/qc/...).
 */

const DAY_MS = 86_400_000;
const RIBBON_DAYS = 14;

export interface QcFileState {
  name: string;
  channel: string;
  kind: 'soh' | 'grn';
  /** soh: date (the day's copy) | earlier | missing; grn: history | missing */
  state: 'date' | 'earlier' | 'history' | 'missing';
  /** soh: the day of the copy used; grn: null. */
  day: string | null;
  at: string | null;
  byName: string | null;
  source: string | null;
  rows: number | null;
  /** grn: the subject searched when the file comes by mail (read at each build for today). */
  mail: string | null;
  required: readonly string[];
}

/** The portal robots on the page (R2, 2026-12-03): allowed here or why not, and each report's state for the day. */
export interface QcPortalsDay {
  robots: { enabled: boolean; reason: string | null; lookOnly: boolean };
  reports: {
    portal: string; report: string; file: string;
    /** The day's ledger row (requested / downloaded today), when there is one. */
    requestedAt: string | null; downloadedAt: string | null; rows: number | null;
    /** How the latest build of the day ended for it. */
    status: string | null; message: string | null;
  }[];
  /** A person's login for a robot (Connect Nykaa, 2026-12-14): who connected it, when it worked / stopped; never the token. */
  logins: { nykaa: PersonLoginView };
}

const portalsDay = async (day: string, latest: RunView | null): Promise<QcPortalsDay> => {
  const allowed = robotsAllowed({ storage: storageOn(), db: AppDataSource.isInitialized });
  const ledger: LedgerEntry[] = AppDataSource.isInitialized ? await readDay(day).catch(() => []) : [];
  const built = (((latest?.result ?? {}) as { portals?: PortalReportStatus[] | null }).portals ?? []);
  const nykaa = personLoginView(
    await readPersonLogin('nykaa').catch(() => null),
    AppDataSource.isInitialized ? await readLoginDay('nykaa', day).catch(() => null) : null,
  );
  return {
    robots: { enabled: allowed.ok, reason: allowed.reason, lookOnly: env.intransit.qcRobots.lookOnly },
    reports: QC_PORTAL_REPORTS.map((r) => {
      const e = ledger.find((x) => x.portal === r.portal && x.report === r.report);
      const b = built.find((x) => x.portal === r.portal && x.report === r.report);
      return {
        portal: r.portal, report: r.report, file: r.file,
        requestedAt: e?.clickedAt ?? null, downloadedAt: e?.downloadedAt ?? null, rows: e?.rows ?? b?.rows ?? null,
        status: b?.status ?? null, message: b?.message ?? e?.message ?? null,
      };
    }),
    logins: { nykaa },
  };
};

const channelOf = (name: string): string => QC_CHANNELS.find((c) => c.soh === name || c.grn === name)?.name ?? '';

export const getQcDay = async (date: unknown): Promise<{
  date: string; today: string; files: QcFileState[]; days: { date: string; run: { id: string; status: string } | null }[];
  latestRun: RunView | null; running: RunView[]; portals: QcPortalsDay;
}> => {
  const day = checkDate(date);
  const today = istToday();
  const soh = await resolveQcInputs(QC_SOH_FILES, day);
  const files: QcFileState[] = [];
  for (const [name, required] of QC_INPUT_CATALOG) {
    const base = { name, channel: channelOf(name), required, mail: QC_GRN_MAILS.find((m) => m.file === name)?.subject.join(' ... ') ?? null };
    if (QC_SOH_FILES.includes(name)) {
      const c = soh.get(name);
      files.push(c
        ? { ...base, kind: 'soh', state: c.day === day ? 'date' : 'earlier', day: c.day, at: c.at, byName: c.byName, source: c.source, rows: null }
        : { ...base, kind: 'soh', state: 'missing', day: null, at: null, byName: null, source: null, rows: null });
    } else if (QC_GRN_FILES.includes(name)) {
      const h = await grnHistoryOf(name, day, today);
      files.push(h
        ? { ...base, kind: 'grn', state: 'history', day: h.cutTo, at: h.at, byName: null, source: h.state.source ?? null, rows: h.cutTo ? null : h.state.rows ?? null }
        : { ...base, kind: 'grn', state: 'missing', day: null, at: null, byName: null, source: null, rows: null });
    }
  }
  const dates = Array.from({ length: RIBBON_DAYS }, (_, i) => new Date(Date.parse(`${today}T00:00:00Z`) - i * DAY_MS).toISOString().slice(0, 10));
  const runs = await qcRunsOfDays(dates);
  const latestRun = await latestQcRunOf(day);
  return {
    date: day, today, files, days: dates.map((d) => ({ date: d, run: runs.get(d) ?? null })), latestRun, running: await activeRuns('qc'),
    portals: await portalsDay(day, latestRun),
  };
};

/**
 * A QC file uploaded by hand (POST /intransit/qc/inputs/:name?date=): checked (QC_INPUT_CATALOG columns; CSV, or xlsx
 * with the header in its first rows), kept as the day's copy, and a GRN file merged into its history as of that day.
 */
export const saveQcUpload = async (name: string, raw: Uint8Array, date: unknown, who: Requester): Promise<{ name: string; rows: number; historyRows: number | null }> => {
  if (!QC_INPUT_CATALOG.some(([n]) => n === name)) throw appError(ERROR_CODES.INTRANSIT_INPUT_UNKNOWN, name);
  const day = checkDate(date);
  const t = readQcFile(name, raw);
  if (t.problems.length) throw appError(ERROR_CODES.INTRANSIT_INPUT_INVALID, name, t.problems.join('; ')).withDetails({ name, problems: t.problems });
  if (t.rows.length < 2) throw appError(ERROR_CODES.INTRANSIT_INPUT_INVALID, name, 'no rows under the header').withDetails({ name, problems: ['no rows under the header'] });
  await saveQcInput(name, day, tableCsv(t.rows), who, 'upload');
  const merged = QC_GRN_FILES.includes(name) ? await mergeIntoHistory(name, [{ rows: t.rows, day }], who, 'upload') : null;
  return { name, rows: t.rows.length - 1, historyRows: merged?.rows ?? null };
};

/** The channel table of the day's latest finished QC build (the newest day <= `date` with one), for Central Ops later. */
export const qcStock = async (date: unknown): Promise<{ requested: string; runId: string | null; asOf: string | null; builtAt: Date | null; channels: unknown[] }> => {
  const day = checkDate(date);
  for (let i = 0; i < RIBBON_DAYS; i++) {
    const d = new Date(Date.parse(`${day}T00:00:00Z`) - i * DAY_MS).toISOString().slice(0, 10);
    const run = await latestQcRunOf(d, true);
    if (run) return { requested: day, runId: run.id, asOf: run.asOf, builtAt: run.finishedAt, channels: ((run.result ?? {}) as { channels?: unknown[] }).channels ?? [] };
  }
  return { requested: day, runId: null, asOf: null, builtAt: null, channels: [] };
};
