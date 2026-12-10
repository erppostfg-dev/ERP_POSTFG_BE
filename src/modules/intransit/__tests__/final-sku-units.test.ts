import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { Context } from '../context';
import { Frame } from '../frame';
import * as finalSku from '../stages/final-sku';
import { OUT_COLS } from '../stages/inventory';

/*
 * The Final SKU / Split1 / Split2 / Sheet35 stage: the D2C report's output pinned (snapshot taken on the code before
 * the B2B Open PO change, 2026-12-10), then the B2B report's second units column (Open PO Qty) through the same steps.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsku-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const write = (name: string, rows: string[][]) => fs.writeFileSync(path.join(dir, name), rows.map((r) => r.join(',')).join('\n') + '\n');

write('Final SKU Mapping.csv', [['Listing_SKU', 'Final SKU'], ['LIST1', 'SKU1'], ['COMBO3', 'COMBO3'], ['SKU2', 'SKU2'], ['NOSHEET', 'NOSHEET']]);
write('Split1.csv', [['SKU Code', 'Split SKU'], ['COMBO3', 'SKU2'], ['COMBO3', 'SKU2'], ['COMBO3', 'SKU2']]);
write('Split2.csv', [['SKU Code', 'Split SKU'], ['ZZZ', 'ZZZ']]);
write('Sheet35(2).csv', [['SKU Code', 'SKU Name', 'Type', 'Count', 'MRP', 'COGS (With TAX)'], ['SKU1', 'One', 'T', 'Face Wash', '100', '20'], ['SKU2', 'Two', 'T', 'Scrub', '50', '10']]);
write('SKU-Not To Consider.csv', [['SKU'], ['SKIPME']]);
write('Export-Inventory Snapshot.csv', [['Item SkuCode', 'Item Type Name'], ['NOSHEET', 'No Sheet Name']]);

const settings = { inputDir: dir, templateXlsx: '', outputDir: dir, asOf: '2026-12-10' };

/** Rows of df_combined_soh: [chan code, sku, location, channel, stock type, units, open?]. */
const comb = (rows: (string | number)[][], open: boolean): Frame => {
  const cols = [...OUT_COLS, ...(open ? ['Open PO Qty'] : [])];
  return Frame.fromRows(cols, rows.map(([cc, sku, loc, chn, st, u, o]) => {
    const r: (string | number)[] = [cc, sku, 'Name', 'FC1', loc, chn, chn, st, 'PEP', u];
    if (open) r.push(o ?? 0);
    return r;
  }));
};

const ROWS: (string | number)[][] = [
  ['C1', 'LIST1', 'mumbai', 'Zepto', 'SOH', 10, 0],
  ['C2', 'COMBO3', 'mumbai', 'Zepto', 'Working', 4, 2],
  ['C3', 'SKU2', 'gurgaon', 'Blinkit', 'Working Hold', 0, 5],
  ['C4', 'NOSHEET', 'gurgaon', 'Blinkit', 'Intransit', 7, 0],
  ['C5', 'UNMAPPED', 'gurgaon', 'Blinkit', 'Manual Check', 0, 3],
  ['C6', 'SKIPME', 'gurgaon', 'Blinkit', 'SOH', 2, 0],
];

const newCtx = (open: boolean): Context => {
  const ctx = new Context(settings);
  for (const f of ['df_intransit_stock_v2', 'df_po_not_found', 'df_combined_intransit', 'df_current_inventory']) ctx.set(f, Frame.empty(['Channel SKU Code', 'SKU Code']));
  ctx.set('df_b2b_intransit', Frame.empty(['Channel Product ID', 'Item SKU Code']));
  ctx.set('df_combined_soh', comb(ROWS, open));
  ctx.set('df_missing_items', Frame.empty(['Missing Type', ...OUT_COLS.slice(0, -1), 'Row Count', 'Total Units']));
  return ctx;
};

const FRAMES = ['df_split1', 'df_split2', 'df_sheet35', 'df_final_sheet35', 'df_gap_split1', 'df_gap_split2', 'df_gap_sheet35', 'df_final_sku_not_mapped', 'df_final_sku_code_missing', 'df_missing_items'];
const dump = (ctx: Context) => Object.fromEntries(FRAMES.map((f) => {
  const df = ctx.get(f);
  return [f, { columns: df.columns, rows: Array.from({ length: df.length }, (_, i) => df.columns.map((c) => df.get(c)[i])) }];
}));

describe('final_sku stage, D2C (pinned)', () => {
  it('gives the same frames as before the Open PO change', async () => {
    const ctx = newCtx(false);
    await finalSku.run(ctx);
    expect(dump(ctx)).toMatchSnapshot();
  });
});

describe('final_sku stage, B2B Open PO Qty (2026-12-10)', () => {
  it('runFinalSku with no extra units is the D2C stage exactly', async () => {
    const a = newCtx(false);
    await finalSku.run(a);
    const b = newCtx(false);
    await finalSku.runFinalSku(b, finalSku.D2C_FINAL_SKU_RULES);
    expect(dump(b)).toEqual(dump(a));
  });

  it('carries Open PO Qty: combos split, open-only rows kept, Final Sheet35 Total counts it', async () => {
    const ctx = newCtx(true);
    await finalSku.runFinalSku(ctx, { extraUnits: ['Open PO Qty'] });
    const rowsOf = (f: string) => {
      const df = ctx.get(f);
      return Array.from({ length: df.length }, (_, i) => Object.fromEntries(df.columns.map((c) => [c, df.get(c)[i]])));
    };
    // the combo of 3: 4 units and 2 open -> 12 and 6 of SKU2
    const s1 = rowsOf('df_split1').find((r) => r['Split1 SKU'] === 'SKU2' && r['Stock Type'] === 'Working');
    expect(s1).toMatchObject({ 'Final Units': 12, 'Open PO Qty': 6 });
    // a Working Hold line with 0 units and 5 open survives to Sheet35(2)
    const s35 = rowsOf('df_sheet35');
    expect(s35.find((r) => r['Split2 SKU'] === 'SKU2' && r['Stock Type'] === 'Working Hold')).toMatchObject({ 'Final Units': 0, 'Open PO Qty': 5 });
    // not in Final SKU Mapping / Sheet35, 0 units, 3 open: still on the gap and not-mapped sheets
    expect(rowsOf('df_final_sku_not_mapped').find((r) => r['SKU Code'] === 'UNMAPPED')).toMatchObject({ 'Final Units': 0, 'Open PO Qty': 3 });
    expect(rowsOf('df_gap_sheet35').find((r) => r['Split2 SKU'] === 'UNMAPPED')).toMatchObject({ 'Open PO Qty': 3 });
    const f35 = ctx.get('df_final_sheet35');
    const cols = f35.columns;
    expect(cols.indexOf('Open PO Qty')).toBe(cols.indexOf('Total Final Units') - 1);
    for (const r of rowsOf('df_final_sheet35')) {
      const chans = cols.slice(cols.indexOf('Found in Sheet35 Master') + 1, cols.indexOf('Open PO Qty')).reduce((t, c) => t + Number(r[c]), 0);
      expect(r['Total Final Units']).toBe(chans + Number(r['Open PO Qty']));
    }
    expect(s35.reduce((t, r) => t + Number(r['Open PO Qty']), 0)).toBe(6 + 5 + 3);
    expect(ctx.get('df_split1').columns.slice(-2)).toEqual(['Final Units', 'Open PO Qty']);
  });
});
