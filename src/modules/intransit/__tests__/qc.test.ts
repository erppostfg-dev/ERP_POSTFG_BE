import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { QC_CHANNELS, QC_CODE_SOURCE } from '../../../constants';
import { Context } from '../context';
import { Frame } from '../frame';
import { grnTableOf } from '../qc/grn';
import { dispatchedNamed } from '../qc/excel';
import { codeResolver, qcChannelOf, sohRowsOf, withUnallocatedRows } from '../qc/inventory';
import { channelSummary, flowUnits, manualCheckPos, totalIntransit } from '../qc/summary';
import { runShipments } from '../stages/shipments';

/*
 * The QC report (2026-12-02): the channels' GRN files read per PO, portal codes turned into our SKU in the agreed
 * order, the SOH files read, the per-channel table, and the D2C shipments stage run with the QC GRN tables and the
 * 10-day delivered rule.
 */

const f = (cols: string[], rows: (string | number)[][]) => Frame.fromRows(cols, rows.map((r) => r.map(String)));
const units = (t: Map<string, [string, string]>) => Object.fromEntries([...t].map(([k, v]) => [k, Number(v[1])]));
const ch = (name: string) => QC_CHANNELS.find((c) => c.name === name)!;

describe('grnTableOf: received units per PO, per channel file', () => {
  it('Zepto sums GRN Quantity per PO Code (keys normalised)', () => {
    expect(units(grnTableOf('Zepto', f(['PO Code', 'GRN Quantity'], [['P1', '10'], ['p1 ', '5'], ['P2', '1,200']])))).toEqual({ p1: 15, p2: 1200 });
  });
  it('Blinkit counts a (po_number, Item Code) row once', () => {
    const t = grnTableOf('Blinkit', f(['po_number', 'Item Code', 'Quantity - GRN'], [['B1', 'I1', 4], ['B1', 'I1', 4], ['B1', 'I2', 6]]));
    expect(units(t)).toEqual({ b1: 10 });
  });
  it('Instamart counts under POCODE and EXTERNPOCODE, once when they are the same', () => {
    const t = grnTableOf('Instamart', f(['POCODE', 'EXTERNPOCODE', 'GRNRCVDQTY'], [['I1', 'EXT1', 5], ['I2', 'I2', 7]]));
    expect(units(t)).toEqual({ i1: 5, ext1: 5, i2: 7 });
  });
  it('Nykaa leaves cancelled GRNs out (headers with spaces read)', () => {
    const t = grnTableOf('Nykaa', f(['PO Number ', 'GRN Qty', 'GRN Status'], [['N1', '1.000', 'Confirmed'], ['N1', '3', 'Cancelled'], ['N2', '2', 'confirmed']]));
    expect(units(t)).toEqual({ n1: 1, n2: 2 });
  });
  it('Purplle takes the PO-level sum; BigBasket drops "Total:" rows and repeats', () => {
    expect(units(grnTableOf('Purplle', f(['PO NUMBER', 'GRN QUANTITY (SUM)'], [['PU1', 30]])))).toEqual({ pu1: 30 });
    const bb = grnTableOf('BigBasket', f(['PO No', 'GRN No', 'Sku Code', 'Accepted Quantity'], [
      ['BB1', 'G1', 'S1', 2], ['BB1', 'G1', 'S1', 2], ['BB1', 'G2', 'S1', 3], ['BB1', '', 'Total:', 5], ['', 'G9', 'S9', 9],
    ]));
    expect(units(bb)).toEqual({ bb1: 5 });
  });
});

describe('codeResolver: portal code -> our SKU, first hit wins', () => {
  const csm = f(['Listing SKU Codes at Channel', 'Channel Codes', 'Consider'], [['SKU_D2C', 'C1', ''], ['SKU_OFF', 'COFF', 'No']]);
  const qcMap = f(['Channel', 'Code', 'EAN', 'SKU Code', 'Source', 'Consider'], [
    ['Zepto', 'C1', '', 'SKU_IGNORED', QC_CODE_SOURCE.INTRANSIT_MAP, ''],
    ['Instamart', 'C2', '', 'SKU_MAP', QC_CODE_SOURCE.INTRANSIT_MAP, ''],
    ['Instamart', 'C2', '', 'SKU_MASTER', QC_CODE_SOURCE.CHANNEL_MASTER, ''],
    ['Nykaa', '', '8901', 'SKU_EAN_CH', QC_CODE_SOURCE.CHANNEL_MASTER, ''],
    ['', '', '8902', 'SKU_EAN_ANY', QC_CODE_SOURCE.EAN_PRODUCT, ''],
  ]);
  const pof = f(['Channel', 'Channel SKU Code', 'SKU Code'], [
    ['Nykaa', 'NY1', 'SKU_PO'], ['Nykaa', 'NY1', 'SKU_PO'], ['Nykaa', 'NY2', 'A'], ['Nykaa', 'NY2', 'B'], ['Zepto', 'NY1', 'OTHER'],
  ]);
  const r = codeResolver(csm, qcMap, pof);

  it('the D2C Channel SKU Mapping first (its Consider = No kept as not counted)', () => {
    expect(r(ch('Zepto'), 'c1', '')).toEqual({ sku: 'SKU_D2C', source: QC_CODE_SOURCE.CHANNEL_SKU_MAPPING, consider: true });
    expect(r(ch('Zepto'), 'COFF', '').consider).toBe(false);
  });
  it('then QC Code Map by channel + code, in file order', () => {
    expect(r(ch('Instamart'), 'C2', '')).toMatchObject({ sku: 'SKU_MAP', source: QC_CODE_SOURCE.INTRANSIT_MAP });
  });
  it('then PEPIMS PO lines of that channel when they give one SKU; several = Conflict', () => {
    expect(r(ch('Nykaa'), 'NY1', '')).toMatchObject({ sku: 'SKU_PO', source: QC_CODE_SOURCE.PEPIMS_LINES });
    expect(r(ch('Nykaa'), 'NY2', '')).toEqual({ sku: null, source: QC_CODE_SOURCE.CONFLICT, consider: true });
  });
  it('then EAN: the channel master, then the product master; else not mapped', () => {
    expect(r(ch('Nykaa'), 'X', '8901')).toMatchObject({ sku: 'SKU_EAN_CH', source: QC_CODE_SOURCE.EAN_CHANNEL });
    expect(r(ch('Zepto'), 'X', '8902')).toMatchObject({ sku: 'SKU_EAN_ANY', source: QC_CODE_SOURCE.EAN_PRODUCT });
    expect(r(ch('Zepto'), 'X', '')).toEqual({ sku: null, source: QC_CODE_SOURCE.NOT_MAPPED, consider: true });
  });
  it('qcChannelOf: PEPIMS names to report channels', () => {
    expect(qcChannelOf('Scootsy Logistics')?.name).toBe('Instamart');
    expect(qcChannelOf('purplle sor')?.name).toBe('Purplle');
    expect(qcChannelOf('Amazon')).toBeNull();
  });
});

describe('sohRowsOf: the portals\' stock files', () => {
  it('Blinkit adds backend and frontend; Instamart location = city / facility', () => {
    const b = sohRowsOf('Blinkit', f(['backend_facility_name', 'item_id', 'item_name', 'backend_inv_qty', 'frontend_inv_qty'], [['Kundli', '101', 'Item', '5', '2']]));
    expect([b.get('Location')[0], b.get('Code')[0], b.get('Units')[0]]).toEqual(['Kundli', '101', 7]);
    const i = sohRowsOf('Instamart', f(['City', 'FacilityName', 'SkuCode', 'SkuDescription', 'WarehouseQtyAvailable', 'StorageType'], [['Pune', 'PUN-1', 'S1', 'D', '9', 'Ambient']]));
    expect([i.get('Location')[0], i.get('Units')[0], i.get('Detail')[0]]).toEqual(['Pune / PUN-1', 9, 'Ambient']);
  });
});

describe('channelSummary: Consider? = Yes rows of Sheet35(2), per channel', () => {
  it('SOH and in transit apart; GMV / COGS by MRP / COGS; unpriced units counted in units only', () => {
    const s35 = Frame.fromRows(['Channel type', 'Stock Type', 'Consider?', 'Final Units', 'MRP', 'COGS (With TAX)'], [
      ['Zepto', 'SOH', 'Yes', 10, 100, 20], ['Zepto', 'Intransit', 'Yes', 5, 100, 20], ['Zepto', 'SOH', 'No', 99, 100, 20],
      ['Nykaa', 'SOH', 'Yes', 3, '', ''], ['Amazon', 'SOH', 'Yes', 50, 10, 1],
    ]);
    const rows = channelSummary(s35);
    expect(rows.map((r) => r.channel)).toEqual(QC_CHANNELS.map((c) => c.name));
    expect(rows[0]).toMatchObject({ channel: 'Zepto', sohUnits: 10, intransitUnits: 5, units: 15, gmv: 1500, cogs: 300, cogsSplit: 1, unpricedUnits: 0 });
    expect(rows.find((r) => r.channel === 'Nykaa')).toMatchObject({ sohUnits: 3, gmv: 0, unpricedUnits: 3 });
  });

  it('units per Stock Type in the flow; Unallocated rows counted, the Open PO Qty memo never added (2026-12-11)', () => {
    const s35 = Frame.fromRows(['Channel type', 'Stock Type', 'Consider?', 'Final Units', 'Open PO Qty', 'MRP', 'COGS (With TAX)'], [
      ['Zepto', 'SOH', 'Yes', 10, 0, 100, 20], ['Zepto', 'Working', 'Yes', 4, 6, 100, 20], ['Zepto', 'RTS', 'Yes', 3, 0, 100, 20],
      ['Zepto', 'Working Hold', 'Yes', 0, 2, 100, 20], ['Zepto', 'Unallocated (Uniware)', 'Yes', 8, 0, 100, 20],
      ['Zepto', 'Dispatched', 'Yes', 7, 0, 100, 20], ['Zepto', 'Working', 'No', 50, 50, 100, 20], ['Zepto', 'Odd', 'Yes', 1, 0, 100, 20],
    ]);
    const z = channelSummary(s35, new Map([['Zepto', 2]]))[0];
    expect(z.statusUnits).toEqual({ 'Unallocated (Uniware)': 8, Working: 4, 'Working Hold': 0, RTS: 3, Dispatched: 7, 'Manual Check': 1 });
    expect(z).toMatchObject({
      sohUnits: 10, intransitUnits: 15, totalIntransitUnits: 14, openPoUnits: 8, manualCheckPos: 2, units: 33, gmv: 3300, cogs: 660, layout: 2,
    });
  });

  it('flowUnits reads a build of 2026-12-10 (Intransit -> Dispatched, Open PO -> Unallocated)', () => {
    const old = { channel: 'Zepto', sohUnits: 1, intransitUnits: 9, statusUnits: { Working: 4, 'Working Hold': 0, RTS: 0, Intransit: 5, 'Manual Check': 0 },
      openPoUnits: 3, units: 13, gmv: 0, cogs: 0, cogsSplit: 0, unpricedUnits: 0 };
    expect(flowUnits(old)).toEqual({ 'Unallocated (Uniware)': 3, Working: 4, 'Working Hold': 0, RTS: 0, Dispatched: 5, 'Manual Check': 0 });
    expect(totalIntransit(flowUnits(old))).toBe(9);
  });

  it('Manual Check POs: distinct POs per channel', () => {
    const comb = Frame.fromRows(['Channel', 'PO Number', 'Final Status'], [
      ['Zepto', 'P1', 'Manual Check'], ['Zepto', 'P1', 'Manual Check'], ['Zepto', 'P2', 'Manual Check'], ['Zepto', 'P3', 'Working'], ['Scootsy Logistics', 'I1', 'Manual Check'],
    ]);
    expect([...manualCheckPos(comb)]).toEqual([['Zepto', 2], ['Instamart', 1]]);
  });
});

describe('Unallocated (Uniware) rows and the Dispatched name (2026-12-11)', () => {
  it('a line with Open PO Qty gets a row of its own; the status row keeps the memo', () => {
    const it0 = Frame.fromRows(['SKU Code', 'Stock Type', 'Final Units', 'Open PO Qty'], [['A', 'Working', 4, 6], ['B', 'Dispatched', 5, 0]]);
    const out = withUnallocatedRows(it0);
    expect(out.length).toBe(3);
    expect([out.get('Stock Type')[2], out.get('Final Units')[2], out.get('Open PO Qty')[2]]).toEqual(['Unallocated (Uniware)', 6, 0]);
    expect(out.get('Open PO Qty')[0]).toBe(6);
  });
  it('a Manual Check line counts its open qty in its own units, with no Unallocated row', () => {
    const out = withUnallocatedRows(Frame.fromRows(['SKU Code', 'Stock Type', 'Final Units', 'Open PO Qty'], [['A', 'Manual Check', 1, 9], ['B', 'Working Hold', 0, 2]]));
    expect(out.get('Stock Type')).toEqual(['Manual Check', 'Working Hold', 'Unallocated (Uniware)']);
    expect(out.get('Final Units')).toEqual([10, 0, 2]);
    expect(out.get('Open PO Qty')).toEqual([9, 2, 0]);
  });
  it('the workbook names the Final Status Intransit Dispatched', () => {
    const df = dispatchedNamed(Frame.fromRows(['Final Status'], [['Intransit'], ['GRN Done'], ['Working']]));
    expect(df.get('Final Status')).toEqual(['Dispatched', 'GRN Done', 'Working']);
  });
});

describe('the D2C shipments stage with the QC rules (10 days, QC GRN tables)', () => {
  const SS = ['UID', 'Entry Date', 'PO Date', 'Facility', 'Channel', 'Location', 'PO Number', 'Total Units', 'Updated Qty', 'Status (Planning)', 'Status (Warehouse)',
    'Status (Logistics)', 'Dispatch Date', 'Delivery Date', 'PO Number (Inward - CWH)', 'Pick List No'];
  it('GRN found = GRN Done; delivered 12 days ago with no GRN = received; 8 days ago = still in transit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-ship-'));
    try {
      const csv = (rows: string[][]) => rows.map((r) => r.join(',')).join('\n') + '\n';
      fs.writeFileSync(path.join(dir, 'Shipment_Status.csv'), csv([SS,
        ['1', '2026-11-01', '2026-11-01', 'MUM_WAREHOUSE2', 'Zepto', 'Bhiwandi', 'ZP1', '10', '10', 'Confirmed', 'Dispatched', '', '2026-11-05', '', '', 'PKV1'],
        ['2', '2026-11-01', '2026-11-01', 'MUM_WAREHOUSE2', 'Blinkit', 'Kundli', 'BL1', '10', '10', 'Confirmed', 'Dispatched', 'Delivered', '2026-11-05', '2026-11-19', '', 'PKV2'],
        ['3', '2026-11-01', '2026-11-01', 'MUM_WAREHOUSE2', 'Blinkit', 'Kundli', 'BL2', '10', '10', 'Confirmed', 'Dispatched', 'Delivered', '2026-11-05', '2026-11-23', '', 'PKV3'],
      ]));
      fs.writeFileSync(path.join(dir, 'PO_Format.csv'), csv([['PO Number', 'SKU Code', 'Quantity', 'Entry Date'], ['ZP1', 'A', '10', '2026-11-01']]));
      const ctx = new Context({ inputDir: dir, templateXlsx: '', outputDir: dir, asOf: '2026-12-01' }, () => undefined);
      await runShipments(ctx, {
        marketplaceGrn: false, extraGrn: [{ name: 'Zepto GRN', table: grnTableOf('Zepto', f(['PO Code', 'GRN Quantity'], [['ZP1', 10]])) }],
        deliveredChannels: new Set(['zepto', 'blinkit']), deliveredDays: 10,
      });
      const full = ctx.get('df_full_shipment');
      expect(Object.fromEntries((full.get('PO Number') as string[]).map((p, i) => [p, full.get('Final Status')[i]]))).toEqual({
        ZP1: 'GRN Done', BL1: 'GRN-Done(Delivered)', BL2: 'Intransit',
      });
      expect(full.get('GRN Lookup Source')[0]).toBe('Zepto GRN');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
