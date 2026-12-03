import { QC_GRN_GROUP, QC_GRN_KEEP_DAYS, QC_GRN_RECEIVED_COLUMN, QC_INPUT_CATALOG } from '../../../constants';
import { fileKind, readRows, readXlsxSheet, toCsv, unpack, xlsxSheetNames } from '../sources/files';

/*
 * QC input files (2026-12-02): whatever a portal, a mail or a person gives (CSV, or xlsx with the header on any of the
 * first rows and the data over several sheets) is checked against QC_INPUT_CATALOG and kept as one plain CSV with
 * trimmed headers. GRN files are then merged into their history (mergeGrn).
 */

/** Rows read for the header search. */
const HEADER_ROWS = 20;
const DAY_MS = 86_400_000;

export const qcRequired = (name: string): readonly string[] | null => QC_INPUT_CATALOG.find(([n]) => n === name)?.[1] ?? null;

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Index of the header row in `rows` (the first one naming every required column), or -1. */
const headerRow = (rows: string[][], required: readonly string[]): number => {
  const want = required.map(norm);
  for (let i = 0; i < Math.min(rows.length, HEADER_ROWS); i++) {
    const cells = new Set(rows[i].map((c) => norm(String(c ?? ''))));
    if (want.every((w) => cells.has(w))) return i;
  }
  return -1;
};

export interface QcTable {
  /** Header + rows, headers trimmed. */
  rows: string[][];
  problems: string[];
}

/** The file as one table: every sheet whose header names the required columns, its rows under the first sheet's header. */
export const readQcFile = (name: string, raw: Uint8Array): QcTable => {
  const required = qcRequired(name);
  if (!required) return { rows: [], problems: [`${name} is not a QC input`] };
  let data: Uint8Array;
  try {
    data = unpack(raw, name);
  } catch (err) {
    return { rows: [], problems: [err instanceof Error ? err.message : String(err)] };
  }
  const sheets: string[][][] = fileKind(data) === 'xlsx'
    ? xlsxSheetNames(data).map((s) => readXlsxSheet(data, s) ?? [])
    : [readRows(data)];
  let header: string[] | null = null;
  const out: string[][] = [];
  for (const rows of sheets) {
    const h = headerRow(rows, required);
    if (h < 0) continue;
    const own = rows[h].map((c) => String(c ?? '').replace(/\s+/g, ' ').trim());
    header ??= own;
    const at = header.map((c) => own.indexOf(c));
    for (const r of rows.slice(h + 1)) {
      if (!r.some((c) => String(c ?? '').trim() !== '')) continue;
      out.push(at.map((i) => (i < 0 ? '' : String(r[i] ?? ''))));
    }
  }
  if (!header) {
    return { rows: [], problems: [`no header row with the columns ${required.join(', ')} (in the first ${HEADER_ROWS} rows of any sheet)`] };
  }
  return { rows: [header, ...out], problems: [] };
};

export const tableCsv = (t: string[][]): string => toCsv(t);

const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * A GRN file merged into its history: history rows of a group (QC_GRN_GROUP) that the new file holds are replaced by
 * its rows, the others kept; every row carries the day it came in (`day` for the new rows); rows that came in more than
 * QC_GRN_KEEP_DAYS before `day` go. Rows with no PO are left out (BigBasket's "Total:" line). Columns: the history's,
 * then any new ones, then the received day.
 */
export const mergeGrn = (name: string, history: string[][] | null, incoming: string[][], day: string, keepDays = QC_GRN_KEEP_DAYS): string[][] => {
  const group = QC_GRN_GROUP[name] ?? [];
  const hHead = history?.[0] ?? [];
  const nHead = incoming[0] ?? [];
  const cols = [...hHead.filter((c) => c !== QC_GRN_RECEIVED_COLUMN)];
  for (const c of nHead) if (c !== QC_GRN_RECEIVED_COLUMN && !cols.includes(c)) cols.push(c);
  const header = [...cols, QC_GRN_RECEIVED_COLUMN];
  const project = (head: string[], r: string[], received: string): string[] => {
    const at = new Map(head.map((c, i) => [c, i]));
    return [...cols.map((c) => (at.has(c) ? String(r[at.get(c) as number] ?? '') : '')), received];
  };
  const keyOf = (r: string[]): string => group.map((g) => norm(r[cols.indexOf(g)] ?? '')).join('\u0000');
  const hasPo = (r: string[]): boolean => !!group.length && norm(r[cols.indexOf(group[0])] ?? '') !== '';
  const fresh = incoming.slice(1).map((r) => project(nHead, r, day)).filter(hasPo);
  const replaced = new Set(fresh.map(keyOf));
  const recvAt = hHead.indexOf(QC_GRN_RECEIVED_COLUMN);
  const kept = (history ?? []).slice(1)
    .map((r) => project(hHead, r, recvAt >= 0 ? String(r[recvAt] ?? '') : day))
    .filter((r) => hasPo(r) && !replaced.has(keyOf(r)));
  const cut = addDays(day, -keepDays);
  return [header, ...[...kept, ...fresh].filter((r) => (r[r.length - 1] || day) >= cut)];
};

/** A history cut to the rows received on or before `day` (header kept): a past day's build when the history began later. */
export const rowsReceivedBy = (rows: string[][], day: string): string[][] => {
  const at = (rows[0] ?? []).indexOf(QC_GRN_RECEIVED_COLUMN);
  if (at < 0) return rows;
  return [rows[0], ...rows.slice(1).filter((r) => String(r[at] ?? '') !== '' && String(r[at]) <= day)];
};
