import fs from 'fs';
import path from 'path';
import { QC_CHANNELS, QC_DELIVERED_DAYS, QC_OPEN_PO, QC_REPORT_NAME } from '../../../constants';
import { Context, fmtInt, IntransitSettings } from '../context';
import { Frame } from '../frame';
import * as b2bOrders from '../stages/b2b-orders';
import { runCombined } from '../stages/combined-intransit';
import * as entity from '../stages/entity';
import * as finalSku from '../stages/final-sku';
import * as lookups from '../stages/lookups';
import * as quantities from '../stages/quantities';
import { runShipments } from '../stages/shipments';
import { writeQcReport } from './excel';
import { readQcGrns } from './grn';
import * as inventory from './inventory';
import * as openPo from './open-po';
import * as summary from './summary';
import type { QcChannelRow } from './summary';

/*
 * The QC in-transit + SOH report (2026-12-02, user: "the same logic as the in-transit one"). The D2C report's stages
 * run on the QC channels' data:
 *   qc_inputs           Shipment_Status / PO_Format cut to the QC channels (PEPIMS names, QC_CHANNELS)
 *   lookups             Export-B2B quantities (D2C stage, unchanged)
 *   shipments           D2C stage with the QC GRN tables (qc/grn.ts) and the delivered rule on every QC channel
 *                       after QC_DELIVERED_DAYS (10); no marketplace GRN files
 *   quantities          D2C stage, unchanged
 *   b2b_orders          D2C stage, unchanged (in-transit units = Export-B2B where the PO is found, else PEPIMS)
 *   open_po             qc/open-po.ts (2026-12-10): a sale-order line with no shipment status = Manual Check; Open PO
 *                       Qty (Unallocated + Unfulfillable) on Working / Working Hold / Manual Check lines
 *   combined_intransit  D2C stage for the QC channels; no D2C transfer feed, no open purchase orders; carries Open PO
 *                       Qty, and keeps a Working Hold / Manual Check sale-order line backed by units OR open qty
 *   inventory           qc/inventory.ts: the portals' SOH, same frames / location / entity rules as the D2C stage;
 *                       Stock Type of an in-transit line = its Final Status (Intransit -> Dispatched), and its Open PO
 *                       Qty again as an 'Unallocated (Uniware)' row (2026-12-11)
 *   final_sku           D2C stage (Final SKU, Split1, Split2, Sheet35(2), Final Sheet35(2), gaps) with Open PO Qty as
 *                       a second units column (split like the stock; a memo, not in Total Final Units: the Unallocated
 *                       rows count those units)
 *   entity              D2C stage, unchanged
 *   summary             qc/summary.ts: per channel SOH / units per status / open PO / GMV / COGS, shipments per Final
 *                       Status
 */

/** Which copy of an input a QC build used (result.inputsUsed; the workbook's Files_Used sheet). */
export interface QcInputUsed {
  name: string;
  /**
   * date = the day's own copy, earlier = an earlier day's, history = GRN history, pepims = read from PEPIMS now,
   * uniware = exported from Uniware now (2026-12-10), missing
   */
  from: 'date' | 'earlier' | 'history' | 'pepims' | 'uniware' | 'missing';
  day: string | null;
  at: string | null;
}

export interface QcSettings extends IntransitSettings {
  /** Delivered more than this many days ago with no GRN = received (default QC_DELIVERED_DAYS). */
  deliveredDays?: number;
  /** The copies the build's files are (qc/build.ts): the workbook's Files_Used sheet. */
  filesUsed?: QcInputUsed[];
  /** Files a build for today could not have fresh (qc/build.ts staleNotes): on the Summary. */
  staleNotes?: string[];
}

/** Inputs a QC build cannot do without. */
export const QC_REQUIRED_INPUTS = [
  'Shipment_Status.csv', 'PO_Format.csv', 'Export-B2B Sale Orders.csv', 'Export-Inventory Snapshot.csv', 'Final SKU Mapping.csv', 'Split1.csv',
  'Split2.csv', 'Sheet35(2).csv', 'SKU-Not To Consider.csv', 'Location Master.csv',
];

export interface QcResult {
  reportPath: string | null;
  timings: Record<string, number>;
  channels: QcChannelRow[];
  sheetRows: Record<string, number>;
  warnings: string[];
}

const pepimsNames = (): string[] => QC_CHANNELS.flatMap((c) => c.pepims);

/** A PEPIMS file cut to the QC channels. */
const qcRows = (df: Frame): Frame => {
  const keep = new Set(pepimsNames().map((n) => n.toLowerCase()));
  return df.has('Channel') ? df.filter(df.get('Channel').map((c) => keep.has(String(c ?? '').trim().toLowerCase()))) : df;
};

export const runQcPipeline = async (settings: QcSettings, onLog?: (line: string) => void, opts: { writeReport?: boolean } = {}): Promise<{ ctx: Context; result: QcResult }> => {
  const has = (name: string): boolean => fs.existsSync(path.join(settings.inputDir, name));
  const missing = QC_REQUIRED_INPUTS.filter((n) => !has(n));
  if (missing.length) throw new Error(`missing inputs in ${settings.inputDir}: ${missing.join(', ')}`);
  const days = settings.deliveredDays ?? QC_DELIVERED_DAYS;
  const ctx = new Context(settings, onLog);
  ctx.log(`QC report | as-of ${settings.asOf}${settings.fromDate ? ` | from ${settings.fromDate}` : ''} | delivered + ${days} days, no GRN = received | inputs ${settings.inputDir}`);

  const stages: [string, () => Promise<void>][] = [
    ['qc_inputs', async () => {
      for (const name of ['Shipment_Status.csv', 'PO_Format.csv']) {
        const all = await ctx.readInput(name);
        const cut = qcRows(all);
        ctx.seedInput(name, cut);
        ctx.log(`  ${name}: ${fmtInt(cut.length)} of ${fmtInt(all.length)} rows are the QC channels'`);
      }
    }],
    ['lookups', () => lookups.run(ctx)],
    ['shipments', async () => runShipments(ctx, {
      marketplaceGrn: false, extraGrn: await readQcGrns(ctx, has),
      deliveredChannels: new Set(pepimsNames().map((n) => n.toLowerCase())), deliveredDays: days,
    })],
    ['quantities', () => quantities.run(ctx)],
    ['b2b_orders', () => b2bOrders.run(ctx)],
    ['open_po', () => openPo.run(ctx)],
    ['combined_intransit', () => runCombined(ctx, {
      allowedChannels: pepimsNames(), transferFeed: false, purchaseOrders: false,
      carryCols: [QC_OPEN_PO.COLUMN], backedBy: ['final Intransit units', QC_OPEN_PO.COLUMN],
    })],
    ['inventory', () => inventory.run(ctx, has)],
    ['final_sku', () => finalSku.runFinalSku(ctx, { extraUnits: [QC_OPEN_PO.COLUMN], extraInTotal: false })],
    ['entity', () => entity.run(ctx)],
    ['summary', () => summary.run(ctx)],
  ];
  for (const [name, stage] of stages) {
    const t = Date.now();
    ctx.log(`=== ${name} ===`);
    await stage();
    ctx.timings[name] = Math.round((Date.now() - t) / 10) / 100;
  }

  let reportPath: string | null = null;
  let sheetRows: Record<string, number> = {};
  if (opts.writeReport !== false) {
    const t = Date.now();
    reportPath = path.join(settings.outputDir, QC_REPORT_NAME);
    sheetRows = await writeQcReport(ctx, reportPath, days);
    ctx.timings.excel = Math.round((Date.now() - t) / 10) / 100;
  }
  return { ctx, result: { reportPath, timings: ctx.timings, channels: ctx.qcSummary ?? [], sheetRows, warnings: ctx.warnings } };
};
