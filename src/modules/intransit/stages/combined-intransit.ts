import fs from 'fs';
import {
  D2C_CHANNELS, isOwnD2cCode, D2C_TRANSFERS_FILE, D2C_TRANSFERS_SOURCE, facilityToGroup, TEST_FACILITY,
} from '../../../constants';
import { Context, fmtInt } from '../context';
import { Cell, countTrue, fillna, Frame, keyOf, mapWith, normKey, not, pyStr, pyStrip, stripped, toNum } from '../frame';
import { stripCols } from '../io';
import { fillAll } from './common';
import { EXCLUDED } from './shipments';

/* Combined_InTransit_Units: every in-transit source in one fixed layout (combined_intransit.py, legacy stageH). */

const TARGET_COLS = [
  'Entry Date', 'PO Date', 'Facility', 'Channel', 'Location', 'PO Number', 'Brand', 'Sr No', 'SKU Name', 'SKU Code', 'Channel SKU Code',
  'Quantity', 'GMV', 'PO Value', 'Updated Quantity', 'Updated GMV', 'Updated PO Value', 'Product Weight', 'Working Date', 'Dispatch Date',
  'Current Appointment Date', 'Status Planning', 'Status Warehouse', 'Status Logistics', 'Status (Planning)', 'Status (Warehouse)',
  'Status (Logistics)', 'Final Status', 'final Intransit units', 'Source', 'Final Planning Units',
];
/** The layout of the combined rows (the D2C transfer feed writes these columns first). */
export const COMBINED_TARGET_COLS: readonly string[] = TARGET_COLS;
/** Operational fields backfilled onto Export-B2B rows from Intransit_Stock. */
const LOOKUP_FIELDS = TARGET_COLS.filter(
  (c) => !['PO Number', 'SKU Code', 'Channel SKU Code', 'Final Status', 'final Intransit units', 'Source', 'Final Planning Units'].includes(c),
);
/** Attributes of the PO itself (safe to take from any line of the same PO). */
const PO_LEVEL_FIELDS = LOOKUP_FIELDS.filter(
  (c) => !['Sr No', 'SKU Name', 'Quantity', 'GMV', 'PO Value', 'Updated Quantity', 'Updated GMV', 'Updated PO Value', 'Product Weight'].includes(c),
);
const ALLOWED_CHANNELS = ['GGN_WAREHOUSE', 'Amazon', 'Myntra', 'McaffeineB2C', 'HYP_Website', 'MUM_WAREHOUSE2', 'Flipkart'];

/**
 * Which channels a report counts and whether it takes our D2C transfer feed and the open purchase orders (the QC
 * report, 2026-12-02: the same stage for its own channels, neither of the two). The D2C report: D2C_COMBINED_RULES.
 * The QC report also carries its Open PO Qty (2026-12-10): `carryCols` are number columns of df_b2b_intransit put on
 * the rows right after 'final Intransit units' (PEPIMS-only rows 0), and `backedBy` says which of them keep a
 * Working Hold / Manual Check sale-order row (any > 0). Left out = today's D2C layout and rule exactly.
 */
export interface CombinedRules {
  allowedChannels: readonly string[];
  transferFeed: boolean;
  purchaseOrders: boolean;
  carryCols?: readonly string[];
  backedBy?: readonly string[];
}
export const D2C_COMBINED_RULES: CombinedRules = { allowedChannels: ALLOWED_CHANNELS, transferFeed: true, purchaseOrders: true };
/** Ambiguous statuses: kept only when backed by a positive-quantity sale order. */
const HOLD_MANUAL = new Set(['working hold', 'manual check']);

const SRC_NOT_FOUND = 'PO_Not_Found_in_Export_B2B';
const SRC_B2B = 'Export_B2B_InTransit_Orders';
/** Source of the open purchase order rows (inventory.ts drops those of SOH-only facilities). */
export const SRC_PO = 'Purchase_Order';

/**
 * Our D2C internal transfers (phase 8; D2C_Transfers.csv, modules/d2c-transfers/intransit-feed.ts). Its rows bypass
 * ALLOWED_CHANNELS only for the 5 transfer channels (KOL_WAREHOUSE is counted for our transfers only, user 2026-11-02);
 * every PO Number in it (reference rows included) wins over PEPIMS / Export-B2B rows of the same PO Number, and its
 * inward PO codes (plus every code of our SO prefix: the tool is the only maker of them) are not counted again from
 * Purchase_Order.csv. No file / no rows = nothing changes.
 */
const TRANSFER_CHANNELS = new Set(D2C_CHANNELS.map((c) => c.toLowerCase()));
interface TransferFeed { rows: Frame; references: Set<string>; inwardCodes: Set<string> }
const transferFeed = async (ctx: Context): Promise<TransferFeed | null> => {
  if (!fs.existsSync(ctx.inputPath(D2C_TRANSFERS_FILE))) return null;
  const f = stripCols(fillAll(await ctx.readInput(D2C_TRANSFERS_FILE), ''));
  if (!f.length) return null;
  const references = new Set(normKey(f.get('PO Number')).filter((k) => k !== ''));
  const inwardCodes = new Set(f.has('PO Number (Inward)') ? normKey(f.get('PO Number (Inward)')).filter((k) => k !== '') : []);
  const src = stripped(f.get('Source'));
  const ch = stripped(f.get('Channel')).map((c) => c.toLowerCase());
  const fac = stripped(f.get('Facility')).map((c) => c.toUpperCase());
  let rows = f.filter(src.map((x, i) => x === D2C_TRANSFERS_SOURCE && TRANSFER_CHANNELS.has(ch[i]) && fac[i] !== TEST_FACILITY));
  rows = rows.assign({ 'final Intransit units': toNum(rows.get('final Intransit units')), 'Final Planning Units': toNum(rows.get('Final Planning Units')) });
  return { rows: rows.select(TARGET_COLS), references, inwardCodes };
};

/*
 * PEPIMS's word on our D2C transfers (user, 2026-12-01). The warehouses often inward a transfer through an inward PO
 * made by hand in Uniware (typed in PEPIMS's "PO Number (Inward - CWH)"), whose GRN the transfer feed cannot see; the
 * feed then kept received goods in transit (51 POs / 132k units on 1 Dec). So, per reference ID of the feed:
 *   - PEPIMS's shipment says received or not to count (Final Status GRN Done, Partial GRN Done, Don't Consider,
 *     GRN-Done(Delivered): the shipments stage's EXCLUDED, the same rule as every PEPIMS PO) -> the feed's rows of it are
 *     left out;
 *   - the inward PO codes PEPIMS has for it are inward POs of our transfers: their open Purchase_Order rows are not
 *     counted again (the feed counts dispatched - received).
 */
interface PepimsWord { done: Map<string, string>; inwardCodes: Set<string> }
const pepimsWord = (ctx: Context, references: Set<string>): PepimsWord => {
  const full = ctx.get('df_full_shipment');
  const out: PepimsWord = { done: new Map(), inwardCodes: new Set() };
  if (full.empty || !full.has('PO Number')) return out;
  const key = normKey(full.get('PO Number'));
  const status = stripped(full.get('Final Status'));
  const inward = full.has('PO Number (Inward - CWH)') ? stripped(full.get('PO Number (Inward - CWH)')) : key.map(() => '');
  key.forEach((k, i) => {
    if (!references.has(k)) return;
    if (EXCLUDED.includes(status[i]) && !out.done.has(k)) out.done.set(k, status[i]);
    for (const c of normKey(inward[i].split(','))) if (c) out.inwardCodes.add(c);
  });
  return out;
};

/** key -> the field values of the first row of each key. */
const lookup = (frame: Frame, keyCols: string[], fields: string[]): Map<string, Cell[]> => {
  const out = new Map<string, Cell[]>();
  const keys = frame.keys(keyCols);
  const data = fields.map((f) => frame.get(f));
  keys.forEach((k, i) => {
    if (!out.has(k)) out.set(k, data.map((d) => d[i]));
  });
  return out;
};

const lowerKey = (col: readonly Cell[]): string[] => col.map((c) => pyStrip(pyStr(c)).toLowerCase());

/**
 * Operational fields for each Export-B2B row: match on (PO, channel SKU), then (PO, SKU), then PO-only attributes.
 * Unmatched fields stay None.
 */
const backfill = (ctx: Context, b2bOut: Frame, intr: Frame): Frame => {
  const it = intr.assign({ _po: lowerKey(intr.get('PO Number')), _ch: lowerKey(intr.get('Channel SKU Code')), _sku: lowerKey(intr.get('SKU Code')) });
  const byCh = lookup(it, ['_po', '_ch'], LOOKUP_FIELDS);
  const bySku = lookup(it, ['_po', '_sku'], LOOKUP_FIELDS);
  const byPo = lookup(it, ['_po'], PO_LEVEL_FIELDS);

  const noneRow: Cell[] = LOOKUP_FIELDS.map(() => undefined);
  const poPos = PO_LEVEL_FIELDS.map((f) => LOOKUP_FIELDS.indexOf(f));
  const n = { 'channel-sku': 0, sku: 0, 'PO-level': 0 };
  const po = (b2bOut.get('PO Number') as string[]).map((s) => s.toLowerCase());
  const ch = (b2bOut.get('Channel SKU Code') as string[]).map((s) => s.toLowerCase());
  const sku = (b2bOut.get('SKU Code') as string[]).map((s) => s.toLowerCase());
  const rows = po.map((p, i): Cell[] => {
    let rec = byCh.get(keyOf([p, ch[i]]));
    if (rec) {
      n['channel-sku']++;
      return rec;
    }
    rec = bySku.get(keyOf([p, sku[i]]));
    if (rec) {
      n.sku++;
      return rec;
    }
    const poRec = byPo.get(keyOf([p]));
    if (poRec) {
      n['PO-level']++;
      const r = [...noneRow];
      poPos.forEach((pos, j) => (r[pos] = poRec[j]));
      return r;
    }
    return noneRow;
  });
  const matched = n['channel-sku'] + n.sku + n['PO-level'];
  ctx.log(`  backfilled: {'channel-sku': ${n['channel-sku']}, 'sku': ${n.sku}, 'PO-level': ${n['PO-level']}} | unmatched ${fmtInt(rows.length - matched)}`);
  return Frame.fromRows(LOOKUP_FIELDS, rows);
};

/**
 * Open purchase orders (status CREATED) as in-transit rows. Not cut by the start date: an open PO is expected stock
 * however old it is (user, 2026-10-21).
 */
const purchaseOrders = async (ctx: Context, inwardCodes: Set<string> = new Set()): Promise<Frame> => {
  let po = stripCols(fillAll(await ctx.readInput('Purchase_Order.csv'), ''));
  po = po.filter(stripped(po.get('Purchase Order Status')).map((s) => s.toUpperCase() === 'CREATED'));
  po = po.filter(stripped(po.get('Facility')).map((s) => s.toUpperCase() !== TEST_FACILITY));
  // inward POs of our D2C transfers: counted by the transfer feed (dispatched - received per invoice), never here
  const ours = normKey(po.get('PO Code')).map((c) => inwardCodes.has(c) || isOwnD2cCode(c));
  if (ours.some(Boolean)) {
    ctx.log(`  left out ${fmtInt(countTrue(ours))} open purchase order row(s) of our D2C transfers' inward POs (counted by ${D2C_TRANSFERS_FILE})`);
    po = po.filter(not(ours));
  }

  const fac = stripped(po.get('Facility'));
  const qty = toNum(po.get('Order Quantity'));
  const poValue = toNum(po.get('Total'));
  let out = Frame.from(Object.fromEntries(TARGET_COLS.map((c) => [c, ''])), po.length);
  out = out.assign({
    'Entry Date': po.get('Created'),
    'PO Date': po.get('Created'),
    Facility: fac,
    Channel: fillna(mapWith(fac.map((f) => f.toLowerCase()), facilityToGroup(ctx.facilityGroups)), fac),
    Location: fac,
    'PO Number': stripped(po.get('PO Code')),
    'SKU Name': po.get('Item Type Name'),
    'SKU Code': stripped(po.get('Item SkuCode')),
    'Channel SKU Code': stripped(po.get('Item SkuCode')),
    Quantity: qty,
    'Updated Quantity': qty,
    'PO Value': poValue,
    'Updated PO Value': poValue,
    'Current Appointment Date': po.get('Delivery Date'),
    'Final Status': 'PO Created',
    'final Intransit units': qty,
    'Final Planning Units': qty,
    Source: SRC_PO,
  });
  return out.select(TARGET_COLS);
};

export const run = (ctx: Context): Promise<void> => runCombined(ctx, D2C_COMBINED_RULES);

export const runCombined = async (ctx: Context, rules: CombinedRules): Promise<void> => {
  const carry = rules.carryCols ?? [];
  // the carried columns sit right after 'final Intransit units' (PEPIMS rows first, so their order is the frame's)
  const withCarry = (cols: readonly string[]): string[] => {
    if (!carry.length) return [...cols];
    const at = cols.indexOf('final Intransit units') + 1;
    return [...cols.slice(0, at), ...carry, ...cols.slice(at)];
  };
  let nf = ctx.get('df_po_not_found').select(TARGET_COLS.filter((c) => c !== 'Source')).set('Source', SRC_NOT_FOUND);
  if (carry.length) nf = nf.assign(Object.fromEntries(carry.map((c) => [c, 0]))).select(withCarry(nf.columns));

  const b2b = ctx.get('df_b2b_intransit');
  let b2bOut = Frame.from({
    'PO Number': stripped(b2b.get('Display Order Code')),
    'SKU Code': stripped(b2b.get('Item SKU Code')),
    'Channel SKU Code': stripped(b2b.get('Channel Product ID')),
    'Final Status': b2b.get('Final Status'),
    'final Intransit units': b2b.get('final Intransit units'),
    'Final Planning Units': b2b.get('Final Planning Units'),
    Source: SRC_B2B,
    ...Object.fromEntries(carry.map((c) => [c, b2b.has(c) ? toNum(b2b.get(c)) : 0])),
  }, b2b.length);
  const filled = backfill(ctx, b2bOut, ctx.get('df_intransit_stock_v2'));
  b2bOut = b2bOut.assign(Object.fromEntries(filled.columns.map((c) => [c, filled.get(c)]))).select(withCarry(TARGET_COLS));

  let combined = Frame.concat([nf, b2bOut]);
  const feed = rules.transferFeed ? await transferFeed(ctx) : null;
  if (feed?.references.size) {
    const dup = normKey(combined.get('PO Number')).map((k) => feed.references.has(k));
    if (dup.some(Boolean)) {
      ctx.log(`  left out ${fmtInt(countTrue(dup))} PEPIMS / Export-B2B row(s) of reference IDs our D2C transfers hold (the tool's rows count)`);
      combined = combined.filter(not(dup));
    }
  }
  const status = stripped(combined.get('Final Status')).map((s) => s.toLowerCase());
  const source = combined.get('Source');
  const backed = (rules.backedBy ?? ['final Intransit units']).map((c) => toNum(combined.get(c)));
  const keep = status.map((s, i) => !HOLD_MANUAL.has(s) || (source[i] === SRC_B2B && backed.some((b) => b[i] > 0)));
  combined = combined.filter(keep);
  const allowed = new Set(rules.allowedChannels.map((c) => c.toLowerCase()));
  combined = combined.filter(stripped(combined.get('Channel')).map((c) => allowed.has(c.toLowerCase())));
  ctx.log(`  dropped ${fmtInt(countTrue(not(keep)))} unbacked hold/manual rows; ${fmtInt(combined.length)} rows after channel filter`);
  if (feed?.rows.length) {
    // PEPIMS says received / not to count: the feed's rows of that reference are left out (pepimsWord)
    const word = pepimsWord(ctx, feed.references);
    for (const c of word.inwardCodes) feed.inwardCodes.add(c);
    const refKey = normKey(feed.rows.get('PO Number'));
    const gone = refKey.map((k) => word.done.has(k));
    if (gone.some(Boolean)) {
      const units = toNum(feed.rows.get('final Intransit units'));
      const pos = [...new Set(refKey.filter((_, i) => gone[i]))];
      ctx.log(`  left out ${fmtInt(countTrue(gone))} D2C transfer row(s), ${fmtInt(units.reduce((s, u, i) => s + (gone[i] ? u : 0), 0))} unit(s), of ${fmtInt(pos.length)} reference(s) PEPIMS shows as received / not counted (inward PO made by hand)`);
      feed.rows = feed.rows.filter(not(gone));
    }
  }
  if (feed?.rows.length) {
    combined = Frame.concat([combined, feed.rows]);
    ctx.log(`  D2C transfers: ${fmtInt(feed.rows.length)} rows, ${fmtInt(toNum(feed.rows.get('final Intransit units')).reduce((a, b) => a + b, 0))} in-transit units (${D2C_TRANSFERS_FILE})`);
  }

  // the D2C transfer feed and open purchase orders are off for the QC report, so they never need the carried columns
  const poRows = rules.purchaseOrders ? await purchaseOrders(ctx, feed?.inwardCodes) : Frame.empty(withCarry(TARGET_COLS));
  ctx.set('df_combined_intransit', Frame.concat([combined, poRows]));
  ctx.log(`combined in-transit: ${fmtInt(combined.length + poRows.length)} rows (${fmtInt(poRows.length)} open purchase orders)`);
};
