import { AppDataSource } from '../../../../config/data-source';
import { APP_STATE_KEY, QC_PORTAL_LAST_CLAIM_IST, QC_PORTAL_LEDGER_DAYS, QcPortal, QcPortalReportKind, TABLES } from '../../../../constants';

/*
 * The requested-once ledger (user 2026-11-27: each portal report is requested ONCE; plan R2 section 3). One app_state
 * row per report per IST day, qc:req:<portal>:<report>:<day>, written by the MAIN process (the worker never touches the
 * database) BEFORE the robot clicks Request: INSERT IGNORE, so of two builds only one gets the row. A row that exists
 * means "do not request again today" - whatever happened after (no click, no report, a refused file); later builds only
 * collect, or say what went wrong.
 */

export interface LedgerEntry {
  portal: QcPortal;
  report: QcPortalReportKind;
  day: string;
  runId: string;
  claimedAt: string;
  /** Set right after the click (the worker says so). */
  clickedAt?: string | null;
  /** What the report list showed before the click (the row the new one must differ from). */
  rowHint?: string | null;
  /** GRN range asked for. */
  from?: string | null;
  to?: string | null;
  downloadedAt?: string | null;
  file?: string | null;
  rows?: number | null;
  status?: string | null;
  message?: string | null;
  codeUsedAt?: string | null;
}

export const ledgerKey = (portal: QcPortal, report: QcPortalReportKind, day: string): string =>
  `${APP_STATE_KEY.QC_REQUESTS}:${portal}:${report}:${day}`;

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const istParts = (ms: number): { day: string; hhmm: string } => {
  const s = new Date(ms + IST_OFFSET_MS).toISOString();
  return { day: s.slice(0, 10), hhmm: s.slice(11, 16) };
};
/** hh:mm IST of an ISO time, for messages. */
export const istTime = (iso: string | null | undefined): string => (iso ? istParts(Date.parse(iso)).hhmm : '?');

/** Why no new request may be made now for a build of `asOf`, or null (midnight IST; EC2 runs on UTC). */
export const claimRefusal = (asOf: string, nowMs: number): string | null => {
  const { day, hhmm } = istParts(nowMs);
  if (day !== asOf) return `the day changed (now ${day} IST) - the next build asks`;
  if (hhmm >= QC_PORTAL_LAST_CLAIM_IST) return `too close to midnight (${hhmm} IST) - the next build asks`;
  return null;
};

/** The GRN range a build of `asOf` asks for: the last `days` days, to the day itself (IST days). */
export const grnRange = (asOf: string, days: number): { from: string; to: string } => ({
  from: new Date(Date.parse(`${asOf}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10),
  to: asOf,
});

export type LedgerAction = 'request' | 'collect' | 'done' | 'failed';

/**
 * What a build does with a report, given today's row. `queued` = the portal prepares the report in a list (Zepto,
 * Instamart); Purplle's Export is the download itself, so a click with no file is final for the day.
 */
export const decide = (e: LedgerEntry | null, nowMs: number, giveupMin: number, queued: boolean): { action: LedgerAction; message?: string } => {
  if (!e) return { action: 'request' };
  if (e.downloadedAt) return { action: 'done' };
  if (!e.clickedAt) {
    return { action: 'failed', message: `asked to request at ${istTime(e.claimedAt)} but the request may not have been sent - request it on the portal by hand, or upload the file` };
  }
  if (!queued) return { action: 'failed', message: e.message ?? `exported at ${istTime(e.clickedAt)} but no file came - upload the file by hand today` };
  if (nowMs - Date.parse(e.clickedAt) > giveupMin * 60_000) {
    return { action: 'failed', message: e.message ?? `requested at ${istTime(e.clickedAt)}, no report appeared on the portal - download it there by hand, or upload the file` };
  }
  return { action: 'collect' };
};

// ---- database (main process only) -----------------------------------------------------------------------------------

const parse = (v: unknown): LedgerEntry | null => {
  if (!v) return null;
  return (typeof v === 'string' ? JSON.parse(v) : v) as LedgerEntry;
};

export const readEntry = async (key: string): Promise<LedgerEntry | null> => {
  const [row] = (await AppDataSource.query(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [key])) as { value: unknown }[];
  return parse(row?.value);
};

/** Claims the day's row; ok=false with the row already there (another build claimed it: collect only). */
export const claim = async (e: LedgerEntry): Promise<{ ok: true } | { ok: false; entry: LedgerEntry | null }> => {
  const key = ledgerKey(e.portal, e.report, e.day);
  const res = (await AppDataSource.query(
    `INSERT IGNORE INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), ?)`,
    [key, JSON.stringify(e), new Date()],
  )) as { affectedRows?: number };
  if (res.affectedRows === 1) return { ok: true };
  return { ok: false, entry: await readEntry(key) };
};

/** Merges `patch` into an existing row (never creates one). */
export const updateEntry = async (key: string, patch: Partial<LedgerEntry>): Promise<void> => {
  await AppDataSource.query(
    `UPDATE ${TABLES.APP_STATE} SET value = JSON_MERGE_PATCH(value, CAST(? AS JSON)), updated_at = ? WHERE state_key = ?`,
    [JSON.stringify(patch), new Date(), key],
  );
};

/** Every report row of an IST day. */
export const readDay = async (day: string): Promise<LedgerEntry[]> => {
  const rows = (await AppDataSource.query(
    `SELECT value FROM ${TABLES.APP_STATE} WHERE state_key LIKE ?`,
    [`${APP_STATE_KEY.QC_REQUESTS}:%:%:${day}`],
  )) as { value: unknown }[];
  return rows.map((r) => parse(r.value)).filter((x): x is LedgerEntry => !!x);
};

/** Rows older than QC_PORTAL_LEDGER_DAYS go. */
export const cleanupLedger = async (nowMs = Date.now()): Promise<void> => {
  await AppDataSource.query(
    `DELETE FROM ${TABLES.APP_STATE} WHERE state_key LIKE ? AND updated_at < ?`,
    [`${APP_STATE_KEY.QC_REQUESTS}:%`, new Date(nowMs - QC_PORTAL_LEDGER_DAYS * DAY_MS)],
  );
};
