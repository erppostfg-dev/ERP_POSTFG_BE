import { describe, expect, it } from 'vitest';
import { Context } from '../context';
import { Frame } from '../frame';
import { COMBINED_TARGET_COLS, runCombined } from '../stages/combined-intransit';

/*
 * Combined_InTransit_Units: the D2C rules pinned (snapshot taken before the B2B Open PO change, 2026-12-10), then the
 * B2B report's carried Open PO Qty and its Working Hold / Manual Check lines backed only by open units.
 */

const settings = { inputDir: '.', templateXlsx: '', outputDir: '.', asOf: '2026-12-10' };
const NF_COLS = COMBINED_TARGET_COLS.filter((c) => c !== 'Source');

const row = (cols: readonly string[], v: Record<string, string | number>) => cols.map((c) => v[c] ?? '');

const newCtx = (): Context => {
  const ctx = new Context(settings);
  ctx.set('df_po_not_found', Frame.fromRows(NF_COLS, [
    row(NF_COLS, { Channel: 'Zepto', 'PO Number': 'PN1', 'SKU Code': 'S1', 'Channel SKU Code': 'Z1', 'Final Status': 'Working', 'final Intransit units': 5, 'Final Planning Units': 5 }),
    row(NF_COLS, { Channel: 'Zepto', 'PO Number': 'PN2', 'SKU Code': 'S1', 'Channel SKU Code': 'Z1', 'Final Status': 'Working Hold', 'final Intransit units': 3, 'Final Planning Units': 3 }),
  ]));
  const B2B = ['Display Order Code', 'Item SKU Code', 'Channel Product ID', 'Final Status', 'final Intransit units', 'Final Planning Units', 'Open PO Qty'];
  ctx.set('df_b2b_intransit', Frame.fromRows(B2B, [
    ['PB1', 'S2', 'B2', 'RTS', 8, 8, 0],
    ['PB2', 'S2', 'B2', 'Working Hold', 0, 6, 6],
    ['PB3', 'S3', 'B3', 'Manual Check', 0, 0, 0],
    ['PB4', 'S3', 'B3', 'Working', 2, 5, 3],
  ]));
  const IT = COMBINED_TARGET_COLS.filter((c) => c !== 'Source');
  ctx.set('df_intransit_stock_v2', Frame.fromRows(IT, ['PB1', 'PB2', 'PB3', 'PB4'].map((p) => row(IT, { Channel: 'Blinkit', Location: 'GGN', 'PO Number': p, 'SKU Code': p === 'PB1' || p === 'PB2' ? 'S2' : 'S3', 'Channel SKU Code': p === 'PB1' || p === 'PB2' ? 'B2' : 'B3', 'Final Status': 'Working' }))));
  ctx.set('df_full_shipment', Frame.empty(['PO Number', 'Final Status']));
  return ctx;
};

const dump = (df: Frame) => ({ columns: df.columns, rows: Array.from({ length: df.length }, (_, i) => df.columns.map((c) => df.get(c)[i])) });
const RULES = { allowedChannels: ['Zepto', 'Blinkit'], transferFeed: false, purchaseOrders: false };

describe('runCombined, D2C rules (pinned)', () => {
  it('gives the same rows and columns as before the Open PO change', async () => {
    const ctx = newCtx();
    await runCombined(ctx, RULES);
    const out = ctx.get('df_combined_intransit');
    // the PEPIMS rows come first and add Source last, so the frame ends ... Final Planning Units, Source
    expect(out.columns).toEqual([...NF_COLS, 'Source']);
    expect(dump(out)).toMatchSnapshot();
  });
});

describe('runCombined, B2B rules (2026-12-10)', () => {
  it('carries Open PO Qty after final Intransit units; a Working Hold line backed only by open qty is kept', async () => {
    const ctx = newCtx();
    await runCombined(ctx, { ...RULES, carryCols: ['Open PO Qty'], backedBy: ['final Intransit units', 'Open PO Qty'] });
    const out = ctx.get('df_combined_intransit');
    expect(out.columns.indexOf('Open PO Qty')).toBe(out.columns.indexOf('final Intransit units') + 1);
    const byPo = Object.fromEntries((out.get('PO Number') as string[]).map((p, i) => [p, out.get('Open PO Qty')[i]]));
    expect(byPo).toEqual({ PN1: 0, PB1: 0, PB2: 6, PB4: 3 }); // PN2 PEPIMS Hold dropped as before; PB3 nothing backs it
    // without the carry the rows are the D2C ones
    const d = newCtx();
    await runCombined(d, RULES);
    expect((d.get('df_combined_intransit').get('PO Number') as string[])).toEqual(['PN1', 'PB1', 'PB4']);
  });
});
