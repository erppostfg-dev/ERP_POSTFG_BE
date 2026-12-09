import { PO_UNIWARE_SYNC } from '../../constants';
import type { MasterPurchaseOrder } from '../../entities';
import type { UniwareView } from './view';

/*
 * Fill-only-empty (2026-12-09, user, constants PO_UNIWARE_SYNC.FILL_EMPTY): what Uniware's answer may write into the
 * team's PO Overview columns. Pure (no database, no Uniware call): it works on the answer the sync already read and the
 * row it already holds. Only once the whole PO is out (fully dispatched / COMPLETE), so a partly sent PO never looks
 * closed and the invoice list is complete; only columns that are empty now; never over a value a person typed.
 */

type FillCol = (typeof PO_UNIWARE_SYNC.FILL_EMPTY)[number]['col'];
export type FillView = Pick<UniwareView, 'fullyDispatched' | 'soStatus' | 'dispatchDate' | 'invoiceCodes' | 'invoiceDate' | 'invoiceValue' | 'deliveredDate'>;
export type FillRow = Record<string, unknown>;
type FillSet = Partial<Pick<MasterPurchaseOrder, FillCol>>;

const empty = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

export const fillEmpty = (row: FillRow, v: FillView): { set: FillSet; logs: { field: string; oldValue: unknown; newValue: unknown }[] } => {
  const set: FillSet = {};
  const logs: { field: string; oldValue: unknown; newValue: unknown }[] = [];
  const out = Number(v.fullyDispatched) === 1 || (v.soStatus ?? '').toUpperCase() === 'COMPLETE';
  if (!out) return { set, logs };
  for (const { col, from } of PO_UNIWARE_SYNC.FILL_EMPTY) {
    const val = v[from];
    if (empty(val) || !empty(row[col])) continue;
    let typed: string | number;
    if (col === 'invoiceValue') {
      typed = Number(val);
      if (!Number.isFinite(typed)) continue;
      set.invoiceValue = typed;
    } else {
      typed = String(val);
      set[col] = typed;
    }
    logs.push({ field: col, oldValue: row[col] ?? null, newValue: typed });
  }
  return { set, logs };
};
