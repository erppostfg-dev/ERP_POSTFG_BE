import { INTRANSIT_STOCK_STATUSES, QC_CHANNELS } from '../../../constants';
import { Context, fmtInt } from '../context';
import { Cell, Frame, pyStr, toNumber } from '../frame';
import { STATUS_ORDER } from '../stages/shipments';
import { qcChannelOf } from './inventory';

/*
 * The QC report's tables (2026-12-02), on the D2C WH summary's rules: from Sheet35(2) rows marked Consider? = Yes,
 * GMV = Final Units x MRP, COGS = Final Units x COGS (With TAX), COGS Split = share of the total COGS; a SKU with no
 * MRP / COGS counts in Units only. One row per QC channel, SOH and in transit apart. Summary_Dashboard: the shipments
 * per channel x Final Status, "Counted" = the statuses whose lines are in transit (INTRANSIT_STOCK_STATUSES, as D2C).
 */

export interface QcChannelRow {
  channel: string;
  sohUnits: number;
  intransitUnits: number;
  units: number;
  gmv: number;
  cogs: number;
  /** Share of the total COGS, 0..1. */
  cogsSplit: number;
  /** Units with no MRP in the Sheet35 master (counted in units only). */
  unpricedUnits: number;
}

const num = (c: Cell): number => toNumber(pyStr(c).replace(/,/g, '')) ?? 0;

export const channelSummary = (s35: Frame): QcChannelRow[] => {
  const acc = new Map(QC_CHANNELS.map((c) => [c.name, { soh: 0, it: 0, gmv: 0, cogs: 0, unpriced: 0 }]));
  const col = (c: string): readonly Cell[] => (s35.has(c) ? s35.get(c) : new Array<Cell>(s35.length).fill(''));
  const [ct, st, consider, units, mrp, cogs] = ['Channel type', 'Stock Type', 'Consider?', 'Final Units', 'MRP', 'COGS (With TAX)'].map(col);
  for (let i = 0; i < s35.length; i++) {
    if (pyStr(consider[i]).trim() !== 'Yes') continue;
    const a = acc.get(pyStr(ct[i]).trim());
    if (!a) continue;
    const u = num(units[i]);
    const price = num(mrp[i]);
    if (pyStr(st[i]).trim() === 'SOH') a.soh += u;
    else a.it += u;
    if (u && !price) a.unpriced += u;
    a.gmv += u * price;
    a.cogs += u * num(cogs[i]);
  }
  const total = [...acc.values()].reduce((t, a) => t + a.cogs, 0);
  return QC_CHANNELS.map((c) => {
    const a = acc.get(c.name)!;
    return {
      channel: c.name, sohUnits: Math.round(a.soh), intransitUnits: Math.round(a.it), units: Math.round(a.soh + a.it), gmv: Math.round(a.gmv),
      cogs: Math.round(a.cogs), cogsSplit: total ? a.cogs / total : 0, unpricedUnits: Math.round(a.unpriced),
    };
  });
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
  const rows = channelSummary(ctx.get('df_sheet35'));
  ctx.qcSummary = rows;
  ctx.set('df_qc_dashboard', dashboard(ctx.get('df_full_shipment_v2')));
  ctx.log(`  QC summary: ${rows.map((r) => `${r.channel} SOH ${fmtInt(r.sohUnits)} / in transit ${fmtInt(r.intransitUnits)}`).join(' | ')}`);
  const unpriced = rows.reduce((t, r) => t + r.unpricedUnits, 0);
  if (unpriced) ctx.log(`  QC summary: ${fmtInt(unpriced)} units have no MRP / COGS in the Sheet35 master (counted in units only)`);
};
