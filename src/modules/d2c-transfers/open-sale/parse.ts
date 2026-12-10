import { OPEN_SALE_COLUMNS, OPEN_SALE_HEADER_SCAN, OPEN_SALE_SHEET, OpenSaleColumn } from '../../../constants/d2c-open-sale';
import { readXlsxSheet, xlsxSheetNames } from '../../intransit/sources/files';

/*
 * The Open Sale attachment (plan v2 s.2): the "Transfer detail" tab (any case / spacing), else the first tab. The
 * header row is the first of the top rows holding every required column; columns may be in any order. Pure.
 */

export interface OpenSaleLine {
  /** Sheet row (1 = first row of the tab). */
  row: number;
  rank: number | null;
  sku: string;
  name: string;
  sender: string;
  location: string;
  /** As written (validateRows checks it). */
  qty: string;
  remark: string;
  /** "MWH to close first" text, '' when none. */
  note: string;
}

export interface ParsedSheet { sheet: string | null; lines: OpenSaleLine[]; error: string | null }

const norm = (s: string): string => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** The tab to read: "Transfer detail" (case / spaces ignored), else the first tab. */
export const pickSheet = (names: string[]): string | null =>
  names.find((n) => norm(n) === norm(OPEN_SALE_SHEET)) ?? names[0] ?? null;

/** Column index per field from a header row, or null when a required column is missing. */
export const headerOf = (row: string[]): Partial<Record<OpenSaleColumn, number>> | null => {
  const cells = row.map(norm);
  const out: Partial<Record<OpenSaleColumn, number>> = {};
  for (const [key, c] of Object.entries(OPEN_SALE_COLUMNS) as [OpenSaleColumn, (typeof OPEN_SALE_COLUMNS)[OpenSaleColumn]][]) {
    const i = c.aliases.map((a) => cells.indexOf(a)).find((x) => x >= 0);
    if (i !== undefined) out[key] = i;
    else if (c.required) return null;
  }
  return out;
};

const missingColumns = (rows: string[][]): string[] => {
  const best = rows.slice(0, OPEN_SALE_HEADER_SCAN).map((r) => r.map(norm));
  return Object.values(OPEN_SALE_COLUMNS).filter((c) => c.required && !best.some((cells) => c.aliases.some((a) => cells.includes(a)))).map((c) => c.label);
};

/** "548.0" -> "548"; other text kept as written. */
const qtyText = (s: string): string => {
  const t = (s ?? '').trim();
  return /^\d+\.0+$/.test(t) ? t.replace(/\.0+$/, '') : t;
};

/** Text rows -> lines sorted by Priority (blank last), then sheet order. */
export const parseRows = (rows: string[][], maxRows: number): { lines: OpenSaleLine[]; error: string | null } => {
  const at = rows.slice(0, OPEN_SALE_HEADER_SCAN).findIndex((r) => headerOf(r) !== null);
  if (at < 0) return { lines: [], error: `Required column missing: ${missingColumns(rows).join(', ') || 'header row not found'}` };
  const h = headerOf(rows[at]) as Partial<Record<OpenSaleColumn, number>>;
  const cell = (r: string[], k: OpenSaleColumn): string => (h[k] === undefined ? '' : String(r[h[k]] ?? '').trim());
  const lines: OpenSaleLine[] = [];
  rows.slice(at + 1).forEach((r, i) => {
    if (!r.some((c) => String(c ?? '').trim())) return;
    const rank = Number(cell(r, 'rank'));
    lines.push({
      row: at + i + 2, rank: cell(r, 'rank') && Number.isFinite(rank) ? rank : null, sku: cell(r, 'sku'), name: cell(r, 'name'),
      sender: cell(r, 'sender'), location: cell(r, 'location'), qty: qtyText(cell(r, 'qty')), remark: cell(r, 'remark'), note: cell(r, 'note'),
    });
  });
  if (!lines.length) return { lines: [], error: 'The sheet has no lines' };
  if (lines.length > maxRows) return { lines: [], error: `The sheet has ${lines.length} lines, more than ${maxRows}` };
  lines.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.row - b.row);
  return { lines, error: null };
};

/** The attachment's bytes -> lines. */
export const parseOpenSale = (raw: Uint8Array, maxRows: number): ParsedSheet => {
  let names: string[];
  try {
    names = xlsxSheetNames(raw);
  } catch {
    return { sheet: null, lines: [], error: 'The attachment is not a readable .xlsx' };
  }
  const sheet = pickSheet(names);
  if (!sheet) return { sheet: null, lines: [], error: 'The workbook has no sheets' };
  const rows = readXlsxSheet(raw, sheet);
  if (!rows) return { sheet, lines: [], error: `Sheet ${sheet} could not be read` };
  return { sheet, ...parseRows(rows, maxRows) };
};
