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

/** Rows older than QC_PORTAL_LEDGER_DAYS go (the requests and the logins of the day). */
export const cleanupLedger = async (nowMs = Date.now()): Promise<void> => {
  await AppDataSource.query(
    `DELETE FROM ${TABLES.APP_STATE} WHERE (state_key LIKE ? OR state_key LIKE ?) AND updated_at < ?`,
    [`${APP_STATE_KEY.QC_REQUESTS}:%`, `${APP_STATE_KEY.QC_LOGINS}:%`, new Date(nowMs - QC_PORTAL_LEDGER_DAYS * DAY_MS)],
  );
};

// ---- a portal's logins of the day (2026-12-08) ----------------------------------------------------------------------

/**
 * qc:login:<portal>:<day>: logins with a mailed code that day, and a block (Nykaa's CAPTCHA, Blinkit's Cloudflare
 * page) that keeps the robots off that portal until the next IST day. Never a bypass: a person decides.
 */
export interface LoginDay {
  count: number;
  lastAt?: string | null;
  blocked?: string | null;
  blockedAt?: string | null;
  /** A person connected a fresh login after the block (Connect Nykaa): the block was lifted once that day (2026-12-14). */
  reopenedAt?: string | null;
}

export const loginDayKey = (portal: QcPortal, day: string): string => `${APP_STATE_KEY.QC_LOGINS}:${portal}:${day}`;

/** Why a login with a mailed code may not be made now, or null. max = null: no daily cap. */
export const loginRefusal = (d: LoginDay | null, max: number | null): string | null => {
  if (d?.blocked) return `blocked today at ${istTime(d.blockedAt)} (${d.blocked}) - not tried again before tomorrow; upload the file by hand`;
  if (max !== null && (d?.count ?? 0) >= max) return `the ${max} login(s) allowed today were used (last at ${istTime(d?.lastAt)}) - upload the file by hand`;
  return null;
};

export const readLoginDay = async (portal: QcPortal, day: string): Promise<LoginDay | null> => {
  const [row] = (await AppDataSource.query(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [loginDayKey(portal, day)])) as { value: unknown }[];
  if (!row?.value) return null;
  return (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) as LoginDay;
};

/**
 * Counts one login with a mailed code BEFORE the code is asked for; refused (with why) when the day's cap is reached or
 * the portal is blocked today. One UPDATE with the cap in its WHERE, so two builds cannot both pass.
 */
export const claimLogin = async (portal: QcPortal, day: string, max: number | null, nowMs = Date.now()): Promise<{ ok: true } | { ok: false; reason: string }> => {
  const key = loginDayKey(portal, day);
  const at = new Date(nowMs);
  await AppDataSource.query(
    `INSERT IGNORE INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), ?)`,
    [key, JSON.stringify({ count: 0 } satisfies LoginDay), at],
  );
  const res = (await AppDataSource.query(
    `UPDATE ${TABLES.APP_STATE}
        SET value = JSON_SET(value, '$.count', CAST(JSON_EXTRACT(value, '$.count') AS UNSIGNED) + 1, '$.lastAt', ?), updated_at = ?
      WHERE state_key = ?
        AND (JSON_EXTRACT(value, '$.blocked') IS NULL OR JSON_TYPE(JSON_EXTRACT(value, '$.blocked')) = 'NULL')
        AND (? IS NULL OR CAST(JSON_EXTRACT(value, '$.count') AS UNSIGNED) < ?)`,
    [at.toISOString(), at, key, max, max],
  )) as { affectedRows?: number };
  if (res.affectedRows === 1) return { ok: true };
  return { ok: false, reason: loginRefusal(await readLoginDay(portal, day), max) ?? 'not allowed now' };
};

/**
 * A fresh person's login lifts the day's block ONCE (user 2026-12-14): one UPDATE that clears `blocked` only when the
 * day is blocked and was not reopened before. 'lifted' = the next build tries again; 'still-blocked' = it was lifted
 * once already and a CAPTCHA came again (till tomorrow); null = the day was not blocked.
 */
export const reopenLoginDay = async (portal: QcPortal, day: string, nowMs = Date.now()): Promise<'lifted' | 'still-blocked' | null> => {
  const at = new Date(nowMs);
  const res = (await AppDataSource.query(
    `UPDATE ${TABLES.APP_STATE}
        SET value = JSON_SET(value, '$.blocked', CAST('null' AS JSON), '$.reopenedAt', ?), updated_at = ?
      WHERE state_key = ?
        AND JSON_TYPE(JSON_EXTRACT(value, '$.blocked')) = 'STRING'
        AND (JSON_EXTRACT(value, '$.reopenedAt') IS NULL OR JSON_TYPE(JSON_EXTRACT(value, '$.reopenedAt')) = 'NULL')`,
    [at.toISOString(), at, loginDayKey(portal, day)],
  )) as { affectedRows?: number };
  if (res.affectedRows === 1) return 'lifted';
  return (await readLoginDay(portal, day))?.blocked ? 'still-blocked' : null;
};

/** Marks the portal blocked for the rest of the day (CAPTCHA / Cloudflare). */
export const blockLoginDay = async (portal: QcPortal, day: string, why: string, nowMs = Date.now()): Promise<void> => {
  const at = new Date(nowMs);
  await AppDataSource.query(
    `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), ?)
       ON DUPLICATE KEY UPDATE value = JSON_SET(value, '$.blocked', ?, '$.blockedAt', ?), updated_at = ?`,
    [loginDayKey(portal, day), JSON.stringify({ count: 0, blocked: why, blockedAt: at.toISOString() } satisfies LoginDay), at, why.slice(0, 200), at.toISOString(), at],
  );
};
