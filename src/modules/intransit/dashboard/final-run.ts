import { AppDataSource } from '../../../config/data-source';
import { INTRANSIT_RUN_KIND, INTRANSIT_RUN_STATUS, IntransitRunKind, TABLES } from '../../../constants';
import { IntransitRun } from '../../../entities';
import { isDeleted, scopeOfRun } from '../s3/run-store';
import { PROD_SCOPE, Scope, storageOn, visibleScopes } from '../s3/scope';

/*
 * The final build of each day for the Dashboard (2026-12-13, plan v2 P3), one rule for the day and the trend:
 *   - S3 store: succeeded, not deleted, of a scope this machine reads; a D2C build needs its folder (no folder = never
 *     published, finalRunOf / _build.json skip it); the first scope in visibleScopes() order wins (a test machine's own
 *     copy first, as buildJsonFor and latestQcRunOf), then the highest id (the build started last);
 *   - disk store (no S3 on this machine): the live server's (prod) builds only, the highest id (diskSnapshot).
 * The day of a build is its as-of day. Only narrow columns are read (never the log nor the whole result).
 */

export interface RunHead {
  id: string;
  kind: IntransitRunKind;
  asOf: string;
  status: string;
  scope: Scope;
  folder: string | null;
  deletedAt: string | null;
}

interface HeadRow {
  id: string | number;
  kind: IntransitRunKind;
  as_of: string;
  status: string;
  scope: string | null;
  folder: string | null;
  deleted_at: string | null;
}

/** JSON_UNQUOTE of a JSON null is the text 'null'. */
const text = (v: string | null): string | null => (v === null || v === undefined || v === 'null' || v === '' ? null : String(v));

/** A head as the run-store helpers read it (only options matter to scopeOfRun / isDeleted). */
const asRun = (scope: string | null, deletedAt: string | null): IntransitRun => ({ options: { scope, deletedAt } }) as unknown as IntransitRun;

export const headOf = (r: HeadRow): RunHead => {
  const deletedAt = text(r.deleted_at);
  return { id: String(r.id), kind: r.kind, asOf: r.as_of, status: r.status, scope: scopeOfRun(asRun(text(r.scope), null)), folder: text(r.folder), deletedAt };
};

/** The succeeded builds of `kinds` with an as-of day from `from` to `to` (both included): one narrow query. */
export const runHeads = async (kinds: readonly IntransitRunKind[], from: string, to: string): Promise<RunHead[]> => {
  if (!kinds.length) return [];
  const rows = await AppDataSource.query<HeadRow[]>(
    `SELECT id, kind, DATE_FORMAT(as_of, '%Y-%m-%d') AS as_of, status,
            JSON_UNQUOTE(JSON_EXTRACT(options, '$.scope')) AS scope,
            JSON_UNQUOTE(JSON_EXTRACT(options, '$.folder')) AS folder,
            JSON_UNQUOTE(JSON_EXTRACT(options, '$.deletedAt')) AS deleted_at
       FROM ${TABLES.INTRANSIT_RUNS}
      WHERE kind IN (?) AND status = ? AND as_of BETWEEN ? AND ?`,
    [kinds, INTRANSIT_RUN_STATUS.SUCCEEDED, from, to],
  );
  return rows.map(headOf);
};

export interface PickOptions {
  /** The S3 store is on (default: this machine's). */
  storage?: boolean;
  /** The scopes read, own first (default visibleScopes()). */
  scopes?: readonly Scope[];
}

/** The final build of `kind` per as-of day (day -> head). Pure. */
export const pickFinalRuns = (rows: readonly RunHead[], kind: IntransitRunKind, opts: PickOptions = {}): Map<string, RunHead> => {
  const storage = opts.storage ?? storageOn();
  const scopes = storage ? opts.scopes ?? visibleScopes() : [PROD_SCOPE];
  const ok = rows.filter((r) => r.kind === kind && r.status === INTRANSIT_RUN_STATUS.SUCCEEDED && !!r.asOf
    && !isDeleted(asRun(r.scope, r.deletedAt)) && scopes.includes(r.scope)
    && (!storage || kind !== INTRANSIT_RUN_KIND.REPORT || !!r.folder));
  ok.sort((a, b) => scopes.indexOf(a.scope) - scopes.indexOf(b.scope) || Number(b.id) - Number(a.id));
  const out = new Map<string, RunHead>();
  for (const r of ok) if (!out.has(r.asOf)) out.set(r.asOf, r);
  return out;
};

/** The final build of the newest day on or before `day` (null: none among `rows`). Pure. */
export const finalOnOrBefore = (rows: readonly RunHead[], kind: IntransitRunKind, day: string, opts: PickOptions = {}): RunHead | null => {
  const finals = pickFinalRuns(rows, kind, opts);
  const best = [...finals.keys()].filter((d) => d <= day).sort().pop();
  return best ? finals.get(best) ?? null : null;
};
