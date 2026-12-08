/*
 * Reading the portals' report lists (pure, tested on real row texts; plan R2 section 3). A report row is never matched
 * on its whole text: an older row going from Pending to Completed changes its text without being new (review I1).
 */

const MONTHS_SHORT = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** "01 Dec 2026" -> "2026-12-01" (null when not such a date). */
export const shortDate = (s: string): string | null => {
  const m = /\b(\d{1,2})\s+([A-Za-z]{3})[A-Za-z]*\s+(\d{4})\b/.exec(s);
  if (!m) return null;
  const mon = MONTHS_SHORT.indexOf(m[2].toLowerCase());
  return mon < 0 ? null : `${m[3]}-${String(mon + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
};

// ---- Zepto: Reports list ---------------------------------------------------------------------------------------------

export interface ZeptoRow {
  index: number;
  /** IST day it was requested. */
  created: string | null;
  id: string | null;
  /** Lower-case cells (the type is one of them: its name or its code, e.g. INVENTORY for Vendor Inventory_F). */
  cells: string[];
  range: { from: string; to: string } | null;
  status: 'completed' | 'failed' | 'pending';
}

const RANGE = /(\d{1,2}\s+[A-Za-z]{3}\s+\d{4})\s*-\s*(\d{1,2}\s+[A-Za-z]{3}\s+\d{4})/;
const ID = /^[0-9a-f][0-9a-f-]{11,}$/i;

/** A row of the Reports table, e.g. "01 Dec 2026 4:36 pm | <uuid> | GRN | 01 Nov 2026 - 01 Dec 2026 | Completed | Download". */
export const parseZeptoRow = (cells: string[], index: number): ZeptoRow => {
  const c = cells.map(clean);
  const rangeCell = c.find((x) => RANGE.test(x));
  const r = rangeCell ? RANGE.exec(rangeCell) : null;
  const createdCell = c.find((x) => x !== rangeCell && shortDate(x));
  const statusCell = c.find((x) => /^(completed|failed|pending|in progress|processing|queued|success(ful)?)$/i.test(x)) ?? '';
  return {
    index,
    created: createdCell ? shortDate(createdCell) : null,
    id: c.find((x) => ID.test(x)) ?? null,
    cells: c.map((x) => x.toLowerCase()),
    range: r ? { from: shortDate(r[1]) as string, to: shortDate(r[2]) as string } : null,
    status: /completed|success/i.test(statusCell) ? 'completed' : /failed/i.test(statusCell) ? 'failed' : 'pending',
  };
};

/** The ids of the rows of a type now (the "seen before the click" list kept in the ledger as rowHint). */
export const zeptoIdsOf = (rows: ZeptoRow[], names: string[]): string[] => {
  const want = new Set(names.map((n) => n.toLowerCase()));
  return rows.filter((r) => r.id && r.cells.some((c) => want.has(c))).map((r) => r.id as string);
};

export type ZeptoPick = { state: 'ready'; row: ZeptoRow } | { state: 'failed'; row: ZeptoRow } | { state: 'pending' } | { state: 'none' };

/**
 * Our request's row: of the type, an id not seen before the click, requested on the day, and (GRN) the range asked
 * for. The newest such row; ready when Completed.
 */
export const pickZeptoRow = (rows: ZeptoRow[], o: { names: string[]; seen: string[]; day: string; range?: { from: string; to: string } | null }): ZeptoPick => {
  const want = new Set(o.names.map((n) => n.toLowerCase()));
  const seen = new Set(o.seen);
  const ours = rows.filter((r) => r.id && !seen.has(r.id) && r.cells.some((c) => want.has(c)) && r.created === o.day
    && (!o.range || (r.range?.from === o.range.from && r.range?.to === o.range.to)));
  const row = ours[0];
  if (!row) return { state: 'none' };
  if (row.status === 'completed') return { state: 'ready', row };
  if (row.status === 'failed') return { state: 'failed', row };
  return { state: 'pending' };
};

/** Clicks on the calendar's month arrows from the shown month ("December 2026") to the wanted one: + next, - previous. */
export const monthSteps = (shown: string, year: number, month1: number): number => {
  const [m, y] = clean(shown).split(' ');
  const at = Number(y) * 12 + MONTHS_LONG.indexOf(m);
  return year * 12 + (month1 - 1) - at;
};

// ---- Instamart: Downloads list --------------------------------------------------------------------------------------

export interface InstamartRow {
  index: number;
  text: string;
  hasDownload: boolean;
}

/**
 * The day's Stock On Hand file: the Downloads page shows only a date (no time, no id), so the newest ready "Stock On
 * Hand" row requested on the day. A row from earlier the same day is the same day's stock, so it is good data.
 */
export const pickInstamartRow = (rows: InstamartRow[], day: string): InstamartRow | null =>
  rows.find((r) => /^\s*Stock On Hand\b/i.test(r.text) && r.hasDownload && shortDate(r.text) === day) ?? null;

/** Rows of the day's Stock On Hand (ready or not), for the log. */
export const instamartRowsOf = (rows: InstamartRow[], day: string): number =>
  rows.filter((r) => /^\s*Stock On Hand\b/i.test(r.text) && shortDate(r.text) === day).length;

/**
 * Logged in to the Instamart Supply Portal: its sidebar is there. /account-select or a "Session expired" overlay is
 * logged out (the lab's check passed there, then every click hung for 60 s).
 */
export const instamartLoggedIn = (url: string, text: string): boolean => {
  if (/\/login\b/i.test(url)) return false;
  if (/session expired|log ?in again/i.test(text)) return false;
  return /\/im-vendor\b/i.test(url) && /Stock On Hand/i.test(text) && /Downloads/i.test(text);
};

// ---- Nykaa: Report History (/download-history) ----------------------------------------------------------------------

/*
 * A row (lab, 2026-12-01): "175355 Appointments_export_2026_12_01_164038 Appointments 01-Dec'26 4:40 PM Complete
 * 01-Dec'26 4:40 PM Your report is ready ...". Ids only grow, so "ours" = a higher id than the newest before the click.
 * Every report of the seller account is listed (people's too): the kind is told by the file name.
 */

export type NykaaKind = 'soh' | 'grn' | 'other';

export interface NykaaRow {
  index: number;
  id: number;
  kind: NykaaKind;
  day: string | null;
  status: 'complete' | 'failed' | 'pending';
}

const NYKAA_DATE = /\b(\d{1,2})-([A-Za-z]{3})'(\d{2})\b/;

export const parseNykaaRow = (text: string, index: number): NykaaRow | null => {
  const t = clean(text);
  const m = /^(\d{3,})\b/.exec(t);
  if (!m) return null;
  const d = NYKAA_DATE.exec(t);
  const mon = d ? MONTHS_SHORT.indexOf(d[2].toLowerCase()) : -1;
  // the GRN listing's "GRN Report" = Goods Received Notification_export_...; the SKU-wise one is not ours
  const kind: NykaaKind = /catalogue_?inventory/i.test(t) ? 'soh' : /goods received notification/i.test(t) && !/sku.?wise/i.test(t) ? 'grn' : 'other';
  return {
    index,
    id: Number(m[1]),
    kind,
    day: d && mon >= 0 ? `20${d[3]}-${String(mon + 1).padStart(2, '0')}-${d[1].padStart(2, '0')}` : null,
    status: /\bcomplete(d)?\b/i.test(t) ? 'complete' : /\bfail(ed)?\b/i.test(t) ? 'failed' : 'pending',
  };
};

/** The newest row id now (the rowHint kept before the click); 0 = empty list. */
export const nykaaTopId = (rows: NykaaRow[]): number => rows.reduce((a, r) => Math.max(a, r.id), 0);

export type ListPick<R> = { state: 'ready'; row: R } | { state: 'failed'; row: R } | { state: 'pending' } | { state: 'none' };

/** Our report's row: of the kind, newer than `since`; the newest such row. */
export const pickNykaaRow = (rows: NykaaRow[], kind: 'soh' | 'grn', since: number): ListPick<NykaaRow> => {
  const ours = rows.filter((r) => r.kind === kind && r.id > since).sort((a, b) => b.id - a.id);
  const row = ours[0];
  if (!row) return { state: 'none' };
  if (row.status === 'complete') return { state: 'ready', row };
  if (row.status === 'failed') return { state: 'failed', row };
  return { state: 'pending' };
};

// ---- Blinkit: Report Requests (/app/report-requests) ----------------------------------------------------------------

/* A row (lab, 2026-12-01): "4185106 SOH Details Excel success 01-12-2026 04:36 pm 4 sec -". */

export interface BlinkitRow {
  index: number;
  id: number;
  soh: boolean;
  day: string | null;
  status: 'success' | 'failed' | 'pending';
}

export const parseBlinkitRow = (text: string, index: number): BlinkitRow | null => {
  const t = clean(text);
  const m = /^(\d{3,})\b/.exec(t);
  if (!m) return null;
  const d = /\b(\d{2})-(\d{2})-(\d{4})\b/.exec(t);
  return {
    index,
    id: Number(m[1]),
    soh: /SOH Details Excel/i.test(t),
    day: d ? `${d[3]}-${d[2]}-${d[1]}` : null,
    status: /\bsuccess(ful)?\b/i.test(t) ? 'success' : /\bfail(ed|ure)?\b/i.test(t) ? 'failed' : 'pending',
  };
};

export const blinkitTopSohId = (rows: BlinkitRow[]): number => rows.filter((r) => r.soh).reduce((a, r) => Math.max(a, r.id), 0);

/** Our SOH request's row: an SOH row newer than `since`; the newest such row. */
export const pickBlinkitRow = (rows: BlinkitRow[], since: number): ListPick<BlinkitRow> => {
  const row = rows.filter((r) => r.soh && r.id > since).sort((a, b) => b.id - a.id)[0];
  if (!row) return { state: 'none' };
  if (row.status === 'success') return { state: 'ready', row };
  if (row.status === 'failed') return { state: 'failed', row };
  return { state: 'pending' };
};
