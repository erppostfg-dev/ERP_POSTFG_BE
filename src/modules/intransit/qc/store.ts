import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { AppDataSource } from '../../../config/data-source';
import { env } from '../../../config/env';
import { QC_INPUT_DAYS, QC_REPORT_NAME, QC_SHEETS_DIR, RUN_RECORD_FILE } from '../../../constants';
import { IntransitRun } from '../../../entities';
import { runRecord } from '../run-record';
import { baseName, fyOf, monthOf, newStamp, stampTime } from '../s3/layout';
import { withLock } from '../s3/lock';
import { rootOf, Scope, storageOn, visibleScopes, writeScope } from '../s3/scope';
import { getBytes, getToFile, head, list, put } from '../s3/store';
import { readRows, toCsv } from '../sources/files';
import { mergeGrn } from './files';

/*
 * Where the QC report keeps its files (2026-12-02; plan v2 "Storage"), apart from the D2C report's. <R> = inventory/
 * (live) or inventory-test/ (a test machine, which reads inventory/ too - its own copy first):
 *   <R>QC Inputs/<FY>/<Month>/<day>/<name>/<stamp>__<name>           a day's file (SOH; a GRN file as it came)   30 days
 *   <R>QC GRN History/<name>/<stamp>__<name>                          the merged GRN history, a version per change 95 days
 *   <R>QC GRN History/<name>/<stamp>__<name>.state.json               the mails merged into that version
 *   <R>QC Report/<FY>/<Month>/<day>/<HH-MM-SS>_run<id>/QC_InTransit_SOH_Report.xlsx, run.json            90 days
 *   <R>QC Report/.../<HH-MM-SS>_run<id>/sheets/<sheet>.csv.gz   the dashboard's sheets (2026-12-13, QC_DASH_SHEETS)
 * A machine without the S3 store keeps the same tree on its disk under INTRANSIT_DIR/qc-store/ (a .meta.json beside
 * each file). Writes are never queued: a GRN history that did not reach S3 would be merged again from an older one.
 */

export const QC_FOLDER = { INPUTS: 'QC Inputs', GRN_HISTORY: 'QC GRN History', REPORT: 'QC Report' } as const;
const STATE_SUFFIX = '.state.json';
const DAY_MS = 86_400_000;

export interface QcWho {
  id: number | null;
  name: string | null;
}

interface Meta {
  byId: number | null;
  byName: string | null;
  source: string;
  day?: string | null;
  runId?: string | null;
  /** why a portal file was refused (_refused/) */
  problem?: string;
}

interface Backend {
  list(prefix: string): Promise<string[]>;
  put(key: string, data: Buffer, meta: Meta): Promise<void>;
  meta(key: string): Promise<(Meta & { size: number }) | null>;
  toFile(key: string, file: string): Promise<void>;
  bytes(key: string): Promise<Buffer | null>;
}

const s3Backend: Backend = {
  list: async (prefix) => (await list(prefix)).map((o) => o.key),
  put: async (key, data, meta) => {
    await put(key, data, { ...meta, origName: baseName(key).split('__').pop() ?? null }, { noQueue: true });
  },
  meta: async (key) => {
    const h = await head(key);
    return h ? { byId: h.meta.byId ?? null, byName: h.meta.byName ?? null, source: h.meta.source, day: h.meta.day ?? null, size: h.size } : null;
  },
  toFile: async (key, file) => {
    if (!(await getToFile(key, file))) throw new Error(`${baseName(key)} is no longer in S3`);
  },
  bytes: (key) => getBytes(key),
};

const diskRoot = (): string => path.join(path.resolve(env.intransit.dir), 'qc-store');
const diskPath = (key: string): string => path.join(diskRoot(), ...key.split('/'));
const META = '.meta.json';

const walk = async (dir: string): Promise<string[]> => {
  const out: string[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (!e.name.endsWith(META)) out.push(p);
  }
  return out;
};

const diskBackend: Backend = {
  list: async (prefix) => {
    const base = diskPath(prefix.replace(/\/$/, ''));
    return (await walk(base)).map((p) => path.relative(diskRoot(), p).split(path.sep).join('/'));
  },
  put: async (key, data, meta) => {
    const file = diskPath(key);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(`${file}.part`, data);
    await fsp.rename(`${file}.part`, file);
    await fsp.writeFile(`${file}${META}`, JSON.stringify(meta), 'utf8');
  },
  meta: async (key) => {
    const file = diskPath(key);
    const st = await fsp.stat(file).catch(() => null);
    if (!st) return null;
    const m = JSON.parse(await fsp.readFile(`${file}${META}`, 'utf8').catch(() => '{}')) as Partial<Meta>;
    return { byId: m.byId ?? null, byName: m.byName ?? null, source: m.source ?? '', day: m.day ?? null, size: st.size };
  },
  toFile: async (key, file) => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.copyFile(diskPath(key), file);
  },
  bytes: (key) => fsp.readFile(diskPath(key)).catch(() => null),
};

const backend = (): Backend => (storageOn() ? s3Backend : diskBackend);
/** The scopes read: every visible one with the S3 store, else this machine's own (its disk). */
const readScopes = (): Scope[] => (storageOn() ? visibleScopes() : [writeScope()]);

const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const dayPath = (day: string): string => `${fyOf(day)}/${monthOf(day)}/${day}`;

// ---- a day's files -----------------------------------------------------------------------------------------------

const inputKey = (scope: Scope, name: string, day: string, stamp: string): string => `${rootOf(scope)}${QC_FOLDER.INPUTS}/${dayPath(day)}/${name}/${stamp}__${name}`;

interface Version {
  key: string;
  scope: Scope;
  name: string;
  day: string;
  stamp: string;
  at: Date;
}

const parseInput = (key: string, scope: Scope): Version | null => {
  const m = new RegExp(`^${rootOf(scope)}${QC_FOLDER.INPUTS}/FY\\d{2}-\\d{2}/[A-Za-z]+/(\\d{4}-\\d{2}-\\d{2})/([^/]+)/([^/]+?)__([^/]+)$`).exec(key);
  if (!m || m[4] !== m[2]) return null;
  const at = stampTime(m[3]);
  return at ? { key, scope, name: m[2], day: m[1], stamp: m[3], at } : null;
};

/** The month folders from `from` to `to`. */
const months = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (!out.some((o) => o.slice(0, 7) === d.slice(0, 7))) out.push(d);
  return out;
};

/** Every version of the QC inputs kept for the days up to `day` (QC_INPUT_DAYS back). */
const inputVersions = async (day: string): Promise<Version[]> => {
  const from = addDays(day, -QC_INPUT_DAYS);
  const out: Version[] = [];
  for (const scope of readScopes()) {
    for (const d of months(from, day)) {
      for (const key of await backend().list(`${rootOf(scope)}${QC_FOLDER.INPUTS}/${fyOf(d)}/${monthOf(d)}/`)) {
        const v = parseInput(key, scope);
        if (v && v.day >= from && v.day <= day) out.push(v);
      }
    }
  }
  return out;
};

export interface QcInputCopy {
  name: string;
  key: string;
  /** The day of the copy (the day asked for, or an earlier one). */
  day: string;
  at: string;
  byName: string | null;
  source: string;
  size: number;
}

/** The copy of `name` a build of `day` uses: that day's newest, else the latest earlier day's (own scope first). */
export const resolveQcInput = async (name: string, day: string, all?: Version[]): Promise<QcInputCopy | null> => {
  const versions = (all ?? (await inputVersions(day))).filter((v) => v.name === name);
  const order = readScopes();
  versions.sort((a, b) => b.day.localeCompare(a.day) || order.indexOf(a.scope) - order.indexOf(b.scope) || b.stamp.localeCompare(a.stamp));
  const v = versions[0];
  if (!v) return null;
  const m = await backend().meta(v.key);
  return { name, key: v.key, day: v.day, at: v.at.toISOString(), byName: m?.byName ?? null, source: m?.source ?? '', size: m?.size ?? 0 };
};

/** Every QC input's copy for `day` (one listing). */
export const resolveQcInputs = async (names: readonly string[], day: string): Promise<Map<string, QcInputCopy | null>> => {
  const all = await inputVersions(day);
  return new Map(await Promise.all(names.map(async (n) => [n, await resolveQcInput(n, day, all)] as [string, QcInputCopy | null])));
};

export const saveQcInput = async (name: string, day: string, csv: string, who: QcWho, source: string): Promise<string> => {
  const key = inputKey(writeScope(), name, day, newStamp());
  await backend().put(key, Buffer.from(csv, 'utf8'), { byId: who.id, byName: who.name, source, day });
  return key;
};

export const fetchQcFile = (key: string, file: string): Promise<void> => backend().toFile(key, file);

/**
 * A portal file that failed the column check, kept aside for a person to look at (2026-12-03):
 * <R>QC Inputs/<FY>/<Month>/<day>/_refused/<stamp>__<name><ext>. Never read as an input (parseInput needs the file's own
 * folder name in the file name).
 */
export const saveRefusedQcInput = async (name: string, day: string, raw: Uint8Array, ext: string, who: QcWho, problem: string): Promise<string> => {
  const key = `${rootOf(writeScope())}${QC_FOLDER.INPUTS}/${dayPath(day)}/_refused/${newStamp()}__${name}${ext}`;
  await backend().put(key, Buffer.from(raw), { byId: who.id, byName: who.name, source: 'robot', day, problem: problem.slice(0, 200) });
  return key;
};

// ---- GRN history ---------------------------------------------------------------------------------------------------

export interface GrnState {
  /** Newest mail merged (Gmail internalDate, ms); older or equal mails are never merged again. */
  lastMailAt?: number;
  /** What changed it last. */
  source?: string;
  rows?: number;
}

export interface GrnHistory {
  key: string;
  at: string;
  state: GrnState;
}

const historyDir = (scope: Scope, name: string): string => `${rootOf(scope)}${QC_FOLDER.GRN_HISTORY}/${name}/`;

/** The newest history version of `name` saved at or before `until` (default now); own scope first. */
export const grnHistory = async (name: string, until?: Date): Promise<GrnHistory | null> => {
  for (const scope of readScopes()) {
    const keys = (await backend().list(historyDir(scope, name))).filter((k) => baseName(k).endsWith(`__${name}`));
    const dated = keys.map((k) => ({ k, at: stampTime(baseName(k).split('__')[0]) })).filter((x): x is { k: string; at: Date } => !!x.at && (!until || x.at <= until));
    dated.sort((a, b) => b.at.getTime() - a.at.getTime());
    if (!dated.length) continue;
    const raw = await backend().bytes(`${dated[0].k}${STATE_SUFFIX}`);
    const state = raw ? (JSON.parse(raw.toString('utf8')) as GrnState) : {};
    return { key: dated[0].k, at: dated[0].at.toISOString(), state };
  }
  return null;
};

const endOfIstDay = (day: string): Date => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS - 330 * 60_000 - 1);

/**
 * The history a build / the page uses for `day`: today the newest; a past day the newest version saved by the end of
 * that day, else (the history began later, 2026-12-02) the newest with only the rows received by that day - `cutTo`
 * names the day to cut it to (rowsReceivedBy).
 */
export const grnHistoryOf = async (name: string, day: string, today: string): Promise<(GrnHistory & { cutTo: string | null }) | null> => {
  if (day === today) {
    const h = await grnHistory(name);
    return h ? { ...h, cutTo: null } : null;
  }
  const asOf = await grnHistory(name, endOfIstDay(day));
  if (asOf) return { ...asOf, cutTo: null };
  const newest = await grnHistory(name);
  return newest ? { ...newest, cutTo: day } : null;
};

/** The rows of a history version (header first). */
export const historyRows = async (h: GrnHistory | null): Promise<string[][] | null> => {
  if (!h) return null;
  const raw = await backend().bytes(h.key);
  return raw ? readRows(new Uint8Array(raw)) : null;
};

/** A day-to-run lock (MySQL) when there is a database, else one in this process. */
const local = new Map<string, Promise<unknown>>();
const lock = <T>(name: string, job: () => Promise<T>): Promise<T> => {
  if (AppDataSource.isInitialized) return withLock(name, job, 120);
  const next = (local.get(name) ?? Promise.resolve()).then(job, job);
  local.set(name, next.catch(() => undefined));
  return next;
};

/**
 * Merge GRN tables into `name`'s history, in the order given (each newer than the last), and save one new version.
 * `tables[i].day` is the day its rows came in. mailAt: the newest mail merged (kept in the state).
 */
export const mergeIntoHistory = async (
  name: string, tables: { rows: string[][]; day: string }[], who: QcWho, source: string, mailAt?: number,
): Promise<{ rows: number; key: string }> =>
  lock(`qc:grn:${writeScope()}:${name}`, async () => {
    const h = await grnHistory(name);
    let rows = await historyRows(h);
    for (const t of tables) rows = mergeGrn(name, rows, t.rows, t.day);
    const merged = rows ?? [];
    const stamp = newStamp();
    const key = `${historyDir(writeScope(), name)}${stamp}__${name}`;
    const state: GrnState = { lastMailAt: Math.max(h?.state.lastMailAt ?? 0, mailAt ?? 0) || undefined, source, rows: Math.max(0, merged.length - 1) };
    const meta: Meta = { byId: who.id, byName: who.name, source };
    await backend().put(key, Buffer.from(toCsv(merged), 'utf8'), meta);
    await backend().put(`${key}${STATE_SUFFIX}`, Buffer.from(JSON.stringify(state), 'utf8'), meta);
    return { rows: state.rows ?? 0, key };
  });

// ---- builds ------------------------------------------------------------------------------------------------------

/** The build's folder of a QC run (options.folder, set when it starts). */
export const qcReportDir = (run: IntransitRun, scope: Scope): string | null => {
  const folder = ((run.options ?? {}) as { folder?: string }).folder;
  return folder && run.asOf ? `${rootOf(scope)}${QC_FOLDER.REPORT}/${dayPath(run.asOf)}/${folder}/` : null;
};

/** The workbook of a finished QC build into its report folder; returns its key. */
export const publishQcReport = async (run: IntransitRun, file: string): Promise<string> => {
  const base = qcReportDir(run, writeScope());
  if (!base) throw new Error(`run ${run.id} has no build folder`);
  const key = `${base}${QC_REPORT_NAME}`;
  await backend().put(key, await fsp.readFile(file), { byId: run.createdBy, byName: ((run.options ?? {}) as { byName?: string }).byName ?? null, source: 'build', runId: run.id, day: run.asOf });
  return key;
};

/** The dashboard's sheets of a finished QC build (<dir>/sheets/*.csv.gz, qc/sheets.ts) beside its workbook; returns how many. */
export const publishQcSheets = async (run: IntransitRun, dir: string): Promise<number> => {
  const base = qcReportDir(run, writeScope());
  if (!base) throw new Error(`run ${run.id} has no build folder`);
  const from = path.join(dir, QC_SHEETS_DIR);
  const names = (await fsp.readdir(from).catch(() => [] as string[])).filter((n) => n.endsWith('.csv.gz'));
  const byName = ((run.options ?? {}) as { byName?: string }).byName ?? null;
  for (const name of names) {
    await backend().put(`${base}${QC_SHEETS_DIR}/${name}`, await fsp.readFile(path.join(from, name)), { byId: run.createdBy, byName, source: 'build', runId: run.id, day: run.asOf });
  }
  return names.length;
};

/** run.json of a QC build beside its workbook (when it ends). */
export const storeQcRunJson = async (run: IntransitRun): Promise<void> => {
  const base = qcReportDir(run, writeScope());
  if (!base) return;
  await backend().put(`${base}${RUN_RECORD_FILE}`, Buffer.from(`${JSON.stringify(runRecord(run), null, 2)}\n`, 'utf8'), { byId: run.createdBy, byName: null, source: 'run', runId: run.id, day: run.asOf });
};

/** The local path of a stored file (disk store only; null with S3). */
export const qcDiskPath = (key: string): string | null => (storageOn() ? null : diskPath(key));
