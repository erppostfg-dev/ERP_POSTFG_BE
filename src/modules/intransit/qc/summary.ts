import {
  INTRANSIT_STOCK_STATUSES, QC_CHANNELS, QC_FLOW, QC_NO_STATUS, QC_STATUS_ORDER, QC_STOCK, QC_STOCK_TYPE_OF, QC_TOTAL_INTRANSIT, type QcFlowType,
} from '../../../constants';
import { Context, fmtInt } from '../context';
import { Cell, Frame, pyStr, toNumber } from '../frame';
import { STATUS_ORDER } from '../stages/shipments';
import { qcChannelOf } from './inventory';

/*
 * The QC report's tables (2026-12-02), on the D2C WH summary's rules: from Sheet35(2) rows marked Consider? = Yes,
 * GMV = units x MRP, COGS = units x COGS (With TAX), COGS Split = share of the total COGS; a SKU with no MRP / COGS
 * counts in Units only. One row per QC channel: units per Stock Type in the flow's order (QC_FLOW, 2026-12-11:
 * Unallocated (Uniware), Working, Working Hold, RTS, Dispatched, Manual Check), Total In-transit (Working + RTS +
 * Dispatched), the Manual Check POs, SOH; Total Units, GMV and COGS count every Stock Type. Summary_Dashboard: the shipments
 * per channel x Final Status, "Counted" = the statuses whose lines are in transit (INTRANSIT_STOCK_STATUSES, as D2C).
 */

export interface QcChannelRow {
  channel: string;
  sohUnits: number;
  /** Allocated in-transit units: every flow Stock Type but Unallocated (Working, Working Hold, RTS, Dispatched, Manual Check). */
  intransitUnits: number;
  /**
   * Units per Stock Type. From 2026-12-11 (layout 2) keyed by QC_FLOW (Unallocated (Uniware) ... Dispatched ...); builds
   * of 2026-12-10 by QC_STATUS_ORDER (Intransit, no Unallocated); absent before. Read them with flowUnits().
   */
  statusUnits: Record<string, number>;
  /** Working + RTS + Dispatched (layout 2). */
  totalIntransitUnits?: number;
  /** POs counted as Manual Check (layout 2). */
  manualCheckPos?: number;
  /** Unallocated (Uniware) units = Uniware's open qty on Working / Working Hold / Manual Check POs (absent before 2026-12-10). */
  openPoUnits: number;
  /** SOH + in transit + unallocated (builds before 2026-12-10: SOH + in transit). */
  units: number;
  gmv: number;
  cogs: number;
  /** Share of the total COGS, 0..1. */
  cogsSplit: number;
  /** Units with no MRP in the Sheet35 master (counted in units only). */
  unpricedUnits: number;
  /** 2 = the flow layout of 2026-12-11. */
  layout?: number;
}

const num = (c: Cell): number => toNumber(pyStr(c).replace(/,/g, '')) ?? 0;
const zeroFlow = (): Record<QcFlowType, number> => Object.fromEntries(QC_FLOW.map((s) => [s, 0])) as Record<QcFlowType, number>;
/** A Sheet35(2) Stock Type as a flow column ('Intransit' of a status name too); anything else -> Manual Check. */
const flowOf = (v: string): QcFlowType => {
  const st = QC_STATUS_ORDER.find((s) => s.toLowerCase() === v.toLowerCase());
  return st ? QC_STOCK_TYPE_OF[st] : QC_FLOW.find((s) => s.toLowerCase() === v.toLowerCase()) ?? QC_STOCK_TYPE_OF[QC_NO_STATUS];
};

/** A channel row's units per flow Stock Type, for any build with per-status units (one of 2026-12-10: Intransit -> Dispatched, Open PO -> Unallocated). */
export const flowUnits = (r: QcChannelRow): Record<QcFlowType, number> => {
  const st = r.statusUnits ?? {};
  if (r.layout === 2) return Object.fromEntries(QC_FLOW.map((s) => [s, st[s] ?? 0])) as Record<QcFlowType, number>;
  const out = zeroFlow();
  for (const s of QC_STATUS_ORDER) out[QC_STOCK_TYPE_OF[s]] += st[s] ?? 0;
  out[QC_STOCK.UNALLOCATED] = r.openPoUnits ?? 0;
  return out;
};
export const totalIntransit = (f: Record<QcFlowType, number>): number => QC_TOTAL_INTRANSIT.reduce((t, s) => t + f[s], 0);

export const channelSummary = (s35: Frame, manualPos: ReadonlyMap<string, number> = new Map()): QcChannelRow[] => {
  const acc = new Map(QC_CHANNELS.map((c) => [c.name, { soh: 0, st: zeroFlow(), gmv: 0, cogs: 0, unpriced: 0 }]));
  const col = (c: string): readonly Cell[] => (s35.has(c) ? s35.get(c) : new Array<Cell>(s35.length).fill(''));
  const [ct, st, consider, units, mrp, cogs] = ['Channel type', 'Stock Type', 'Consider?', 'Final Units', 'MRP', 'COGS (With TAX)'].map(col);
  for (let i = 0; i < s35.length; i++) {
    if (pyStr(consider[i]).trim() !== 'Yes') continue;
    const a = acc.get(pyStr(ct[i]).trim());
    if (!a) continue;
    // the Open PO Qty column is a memo: its units are the Unallocated (Uniware) rows (2026-12-11)
    const u = num(units[i]);
    const price = num(mrp[i]);
    const type = pyStr(st[i]).trim();
    if (type === QC_STOCK.SOH) a.soh += u;
    else a.st[flowOf(type)] += u;
    if (u && !price) a.unpriced += u;
    a.gmv += u * price;
    a.cogs += u * num(cogs[i]);
  }
  const total = [...acc.values()].reduce((t, a) => t + a.cogs, 0);
  return QC_CHANNELS.map((c) => {
    const a = acc.get(c.name)!;
    const statusUnits = Object.fromEntries(QC_FLOW.map((s) => [s, Math.round(a.st[s])])) as Record<QcFlowType, number>;
    const open = statusUnits[QC_STOCK.UNALLOCATED];
    const it = QC_FLOW.reduce((t, s) => t + (s === QC_STOCK.UNALLOCATED ? 0 : statusUnits[s]), 0);
    return {
      channel: c.name, sohUnits: Math.round(a.soh), intransitUnits: it, statusUnits, totalIntransitUnits: totalIntransit(statusUnits),
      manualCheckPos: manualPos.get(c.name) ?? 0, openPoUnits: open, units: Math.round(a.soh) + it + open, gmv: Math.round(a.gmv),
      cogs: Math.round(a.cogs), cogsSplit: total ? a.cogs / total : 0, unpricedUnits: Math.round(a.unpriced), layout: 2,
    };
  });
};

/** POs per QC channel whose in-transit lines are Manual Check (the combined in-transit frame). */
export const manualCheckPos = (comb: Frame): Map<string, number> => {
  const out = new Map<string, Set<string>>();
  if (comb.empty || !comb.has('Final Status') || !comb.has('PO Number')) return new Map();
  const fs = comb.get('Final Status');
  const po = comb.get('PO Number');
  const ch = comb.get('Channel');
  for (let i = 0; i < comb.length; i++) {
    if (pyStr(fs[i]).trim() !== QC_NO_STATUS) continue;
    const name = qcChannelOf(pyStr(ch[i]))?.name;
    if (!name) continue;
    if (!out.has(name)) out.set(name, new Set());
    out.get(name)!.add(pyStr(po[i]).trim());
  }
  return new Map([...out].map(([k, v]) => [k, v.size]));
};

/** Shipments per QC channel x Final Status (Summary_Dashboard). */
export const dashboard = (full: Frame): Frame => {
  const ch = full.get('Channel').map((c) => qcChannelOf(pyStr(c))?.name ?? pyStr(c));
  const fs = full.get('Final Status').map((c) => pyStr(c));
  const tu = full.has('Total Units') ? full.get('Total Units').map(num) : [];
  const uq = full.has('Updated Qty') ? full.get('Updated Qty').map(num) : [];
  const rows: Cell[][] = [];
  for (const c of QC_CHANNELS) {
    for (const s of STATUS_ORDER) {
      const idx = fs.flatMap((v, i) => (v === s && ch[i] === c.name ? [i] : []));
      if (!idx.length) continue;
      rows.push([c.name, s, idx.length, Math.trunc(idx.reduce((t, i) => t + (tu[i] ?? 0), 0)), Math.trunc(idx.reduce((t, i) => t + (uq[i] ?? 0), 0)),
        INTRANSIT_STOCK_STATUSES.includes(s) ? 'In transit' : '']);
    }
  }
  return Frame.fromRows(['Channel', 'Final Status', 'Shipments', 'Total Units', 'Updated Qty', 'Counted'], rows);
};

export const run = async (ctx: Context): Promise<void> => {
  const rows = channelSummary(ctx.get('df_sheet35'), manualCheckPos(ctx.get('df_combined_intransit')));
  ctx.qcSummary = rows;
  ctx.set('df_qc_dashboard', dashboard(ctx.get('df_full_shipment_v2')));
  ctx.log(`  QC summary: ${rows.map((r) => `${r.channel} ${QC_FLOW.map((s) => `${s} ${fmtInt(r.statusUnits[s])}`).join(', ')} / total in-transit ${fmtInt(r.totalIntransitUnits ?? 0)} / SOH ${fmtInt(r.sohUnits)} / manual-check POs ${fmtInt(r.manualCheckPos ?? 0)}`).join(' | ')}`);
  const unpriced = rows.reduce((t, r) => t + r.unpricedUnits, 0);
  if (unpriced) ctx.log(`  QC summary: ${fmtInt(unpriced)} units have no MRP / COGS in the Sheet35 master (counted in units only)`);
};
