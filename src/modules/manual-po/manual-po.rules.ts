import { MANUAL_PO, MANUAL_PO_COLUMNS, ManualPoField, round2 } from '../../constants';

/*
 * The PO format's rows -> POs with their problems (pure, no database; manual-po.service.ts adds the masters + duplicates).
 */

export interface ManualPoLine { row: number; srNo: string; productName: string; skuCode: string; labelCode: string; qty: number; gmv: number; poValue: number }
export interface ManualPoDraft {
  /** Platform + PO number, lower case: the key the screen sends the warehouse under. */
  key: string;
  platform: string; location: string; poNumber: string;
  /** YYYY-MM-DD, '' when it cannot be read. */
  poDate: string;
  lines: ManualPoLine[];
  totals: { qty: number; gmv: number; poValue: number };
  errors: string[];
  warnings: string[];
}

type Cells = Record<ManualPoField, string>;
const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '');
const label = (k: ManualPoField): string => MANUAL_PO_COLUMNS.find((c) => c.key === k)!.label;
export const poKeyOf = (platform: string, poNumber: string): string => `${platform}|${poNumber}`.toLowerCase();

const DAY_MS = 86_400_000;
const real = (y: number, m: number, d: number): string => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : '';
};
/** With slashes Excel writes the computer's own order (1/15/2026 or 15/1/2026): both numbers up to 12 = no way to tell. */
const SLASHED = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
export const isUnclearDate = (v: string): boolean => {
  const m = SLASHED.exec(v);
  return !!m && Number(m[1]) <= 12 && Number(m[2]) <= 12 && Number(m[1]) !== Number(m[2]);
};
/** An Excel date (its serial number), 2026-12-29, day first 29-12-2026, or 12/29/2026 -> YYYY-MM-DD; '' = not a date / unclear. */
export const dateOf = (v: string): string => {
  if (/^\d{5}(\.\d+)?$/.test(v)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(v)) * DAY_MS).toISOString().slice(0, 10);
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(v);
  if (iso) return real(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  if (isUnclearDate(v)) return '';
  const slashed = SLASHED.exec(v);
  if (slashed && Number(slashed[2]) > 12) return real(Number(slashed[3]), Number(slashed[1]), Number(slashed[2]));
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(v);
  return dmy ? real(Number(dmy[3]), Number(dmy[2]), Number(dmy[1])) : '';
};

/** "1,20,000.50" -> 120000.5; NaN = not a number. */
const num = (v: string): number => (/^\d[\d,]*(\.\d+)?$/.test(v) ? Number(v.replace(/,/g, '')) : NaN);

export const readManualPos = (input: Record<string, unknown>[], today: string): ManualPoDraft[] => {
  const pos = new Map<string, ManualPoDraft & { total: { row: number; cells: Cells } | null }>();
  input.forEach((raw, i) => {
    const cells = Object.fromEntries(MANUAL_PO_COLUMNS.map((c) => [c.key, text(raw[c.key])])) as Cells;
    if (Object.values(cells).every((v) => !v)) return;
    const row = Number.isInteger(raw._row) ? (raw._row as number) : i + 2;
    const key = poKeyOf(cells.platform, cells.poNumber);
    let po = pos.get(key);
    if (!po) {
      po = {
        key, platform: cells.platform, location: cells.location, poNumber: cells.poNumber, poDate: dateOf(cells.poDate),
        lines: [], totals: { qty: 0, gmv: 0, poValue: 0 }, errors: [], warnings: [], total: null,
      };
      pos.set(key, po);
    }
    const bad = (m: string) => po.errors.push(`Row ${row}: ${m}`);

    if (MANUAL_PO.TOTAL_WORD.test(cells.srNo)) {
      if (po.total) bad('a second Total row for this PO');
      else po.total = { row, cells };
      return;
    }
    for (const k of ['platform', 'location', 'poDate', 'poNumber', 'productName', 'skuCode', 'qty', 'gmv', 'poValue'] as const) {
      if (!cells[k]) bad(`${label(k)} is empty`);
    }
    for (const c of MANUAL_PO_COLUMNS) if (cells[c.key].length > MANUAL_PO.TEXT_MAX) bad(`${c.label} is longer than ${MANUAL_PO.TEXT_MAX} characters`);
    const date = dateOf(cells.poDate);
    if (isUnclearDate(cells.poDate)) bad(`PO Date "${cells.poDate}" can be read two ways (day or month first): write it as 2026-12-29`);
    else if (cells.poDate && !date) bad(`PO Date "${cells.poDate}" is not a date (use 2026-12-29 or 29-12-2026)`);
    else if (date && Math.abs(Date.parse(date) - Date.parse(today)) > MANUAL_PO.DATE_DAYS * DAY_MS) bad(`PO Date ${date} is more than a year from today`);
    // one PO = one location and one date
    if (cells.location && cells.location.toLowerCase() !== po.location.toLowerCase()) bad(`Location "${cells.location}" differs from "${po.location}" on the PO's first row`);
    if (date && date !== po.poDate) bad(`PO Date ${date} differs from ${po.poDate || 'the PO\'s first row'}`);

    const qty = num(cells.qty), gmv = num(cells.gmv), poValue = num(cells.poValue);
    if (cells.qty && !(Number.isInteger(qty) && qty > 0 && qty <= MANUAL_PO.QTY_MAX)) bad(`Qty "${cells.qty}" must be a whole number above 0`);
    if (cells.gmv && !(gmv > 0 && gmv <= MANUAL_PO.MONEY_MAX)) bad(`GMV "${cells.gmv}" must be a number above 0`);
    if (cells.poValue && !(poValue > 0 && poValue <= MANUAL_PO.MONEY_MAX)) bad(`PO Value "${cells.poValue}" must be a number above 0`);
    if (!cells.labelCode) po.warnings.push(`Row ${row}: Channel SKU Code is empty`);
    if (poValue > gmv) po.warnings.push(`Row ${row}: PO Value is more than GMV`);
    if (cells.skuCode && po.lines.some((l) => l.skuCode.toLowerCase() === cells.skuCode.toLowerCase())) po.warnings.push(`Row ${row}: ${cells.skuCode} is on this PO more than once`);
    po.lines.push({
      row, srNo: cells.srNo || String(po.lines.length + 1), productName: cells.productName, skuCode: cells.skuCode, labelCode: cells.labelCode,
      qty: qty || 0, gmv: round2(gmv || 0), poValue: round2(poValue || 0),
    });
  });

  return [...pos.values()].map(({ total, ...po }) => {
    for (const l of po.lines) { po.totals.qty += l.qty; po.totals.gmv += l.gmv; po.totals.poValue += l.poValue; }
    po.totals.gmv = round2(po.totals.gmv);
    po.totals.poValue = round2(po.totals.poValue);
    if (!po.lines.length) po.errors.push(`Row ${total?.row ?? ''}: a Total row with no product rows (Channel and PO Number must be the same as on them)`);
    else if (total) {
      for (const [k, within] of [['qty', 0], ['gmv', MANUAL_PO.TOTAL_TOLERANCE], ['poValue', MANUAL_PO.TOTAL_TOLERANCE]] as const) {
        const said = total.cells[k];
        if (said && !(Math.abs(num(said) - po.totals[k]) <= within)) po.errors.push(`Row ${total.row}: Total ${label(k)} is ${said} but the lines add up to ${po.totals[k]}`);
      }
    }
    return po;
  });
};
