import { QC_NO_STATUS, QC_OPEN_PO } from '../../../constants';
import { Context, fmtInt } from '../context';
import { Frame, stripped, toNum } from '../frame';

/*
 * The QC report's Open PO Qty (user, 2026-12-10), on df_b2b_intransit (the Export-B2B lines of the POs counted in
 * transit, after the D2C b2b_orders stage):
 *   - a line with no Final Status (its PO is in PO_Format but has no Shipment_Status row) becomes QC_NO_STATUS
 *     (Manual Check), as Intransit_Stock already shows it;
 *   - 'Open PO Qty' = Unallocated + Unfulfillable Quantity on Working / Working Hold / Manual Check lines, 0 for a
 *     COMPLETE / CANCELLED sale order, never more than Total - Cancelled - final Intransit units (constants QC_OPEN_PO).
 * Put right after 'final Intransit units'; PEPIMS-only lines (df_po_not_found) have none.
 */

export interface OpenPoLine { qty: number; trimmed: number }

/** The Open PO Qty of one Export-B2B line (and how much the cap left out). */
export const openPoQty = (finalStatus: string, soStatus: string, unallocated: number, unfulfillable: number, total: number, cancelled: number, finalIntransit: number): OpenPoLine => {
  if (!QC_OPEN_PO.STATUSES.some((s) => s === finalStatus.trim())) return { qty: 0, trimmed: 0 };
  if (QC_OPEN_PO.CLOSED_ORDERS.includes(soStatus.trim().toUpperCase())) return { qty: 0, trimmed: 0 };
  const open = Math.max(0, unallocated) + Math.max(0, unfulfillable);
  const cap = Math.max(0, total - cancelled - finalIntransit);
  const qty = Math.min(open, cap);
  return { qty, trimmed: open - qty };
};

export interface OpenPoResult {
  frame: Frame;
  /** Lines given QC_NO_STATUS, and their POs. */
  blankLines: number;
  blankPos: number;
  /** Lines the cap trimmed, and the units it left out. */
  trimmedLines: number;
  trimmedUnits: number;
  /** POs with open qty on 2+ distinct sale orders (possible double count; warned, nothing removed). */
  multiOrderPos: string[];
  units: number;
  lines: number;
}

const col = (df: Frame, c: string): readonly unknown[] => (df.has(c) ? df.get(c) : new Array<string>(df.length).fill(''));

export const applyOpenPo = (b2b: Frame): OpenPoResult => {
  const status = stripped(col(b2b, 'Final Status') as string[]);
  const blank = status.map((s) => s === '');
  const po = stripped(col(b2b, 'Display Order Code') as string[]);
  const blankPos = new Set(po.filter((_, i) => blank[i])).size;
  const fixed = status.map((s) => s || QC_NO_STATUS);
  const so = stripped(col(b2b, 'Sale Order Status') as string[]);
  const [unalloc, unful, total, cancelled, fin] = ['Unallocated Quantity', 'Unfulfillable Quantity', 'Total Quantity', 'Cancelled Quantity', 'final Intransit units']
    .map((c) => toNum(col(b2b, c) as string[]));
  const lines = fixed.map((s, i) => openPoQty(s, so[i], unalloc[i], unful[i], total[i], cancelled[i], fin[i]));
  const qty = lines.map((l) => l.qty);

  const orders = new Map<string, Set<string>>();
  const soCode = stripped(col(b2b, 'Sale Order Code') as string[]);
  qty.forEach((q, i) => {
    if (q <= 0) return;
    const set = orders.get(po[i]) ?? new Set<string>();
    set.add(soCode[i]);
    orders.set(po[i], set);
  });

  let frame = b2b.has('Final Status') ? b2b.set('Final Status', fixed) : b2b;
  frame = frame.drop([QC_OPEN_PO.COLUMN]);
  const at = frame.has('final Intransit units') ? frame.columns.indexOf('final Intransit units') + 1 : frame.columns.length;
  frame = frame.insert(at, QC_OPEN_PO.COLUMN, qty);
  return {
    frame,
    blankLines: blank.filter(Boolean).length,
    blankPos,
    trimmedLines: lines.filter((l) => l.trimmed > 0).length,
    trimmedUnits: lines.reduce((t, l) => t + l.trimmed, 0),
    multiOrderPos: [...orders].filter(([, s]) => s.size > 1).map(([p]) => p),
    units: qty.reduce((t, q) => t + q, 0),
    lines: qty.filter((q) => q > 0).length,
  };
};

export const run = async (ctx: Context): Promise<void> => {
  const r = applyOpenPo(ctx.get('df_b2b_intransit'));
  ctx.set('df_b2b_intransit', r.frame);
  if (r.blankLines) {
    ctx.warn(`${fmtInt(r.blankLines)} Export-B2B line(s) of ${fmtInt(r.blankPos)} PO(s) had no shipment status in PEPIMS (PO in PO_Format, no Shipment_Status row): counted as ${QC_NO_STATUS}`);
  }
  if (r.trimmedLines) {
    ctx.warn(`${fmtInt(r.trimmedLines)} line(s): Uniware open qty (unallocated + unfulfillable) more than ordered - cancelled - in transit; ${fmtInt(r.trimmedUnits)} unit(s) left out of Open PO Qty`);
  }
  if (r.multiOrderPos.length) {
    const list = r.multiOrderPos.slice(0, QC_OPEN_PO.WARN_LIST).join(', ');
    ctx.warn(`${fmtInt(r.multiOrderPos.length)} PO(s) have open qty on 2+ live Uniware sale orders (possible double count): ${list}${r.multiOrderPos.length > QC_OPEN_PO.WARN_LIST ? ' ...' : ''}`);
  }
  ctx.log(`open PO: ${fmtInt(r.units)} unit(s) on ${fmtInt(r.lines)} line(s) (${QC_OPEN_PO.STATUSES.join(' / ')})`);
};
