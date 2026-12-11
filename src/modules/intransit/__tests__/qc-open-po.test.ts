import { describe, expect, it } from 'vitest';
import { Frame } from '../frame';
import { aggregateQc, stockTypeOf } from '../qc/inventory';
import { notFreshFiles, qcSummaryMail } from '../qc/qc-mail';
import { staleNotes } from '../qc/build';
import { filesUsedSheet } from '../qc/excel';
import type { QcInputUsed } from '../qc/pipeline';
import { applyOpenPo, openPoQty } from '../qc/open-po';
import type { QcChannelRow } from '../qc/summary';

/*
 * The B2B report's Open PO Qty (user, 2026-12-10): Uniware's Unallocated + Unfulfillable on Working / Working Hold /
 * Manual Check lines, capped, none for closed orders; a line with no status = Manual Check; Stock Type = Final Status;
 * the B2B mail's table.
 */

describe('openPoQty', () => {
  it('unallocated + unfulfillable on a Working / Working Hold / Manual Check line', () => {
    expect(openPoQty('Working', 'PROCESSING', 4, 6, 20, 0, 5)).toEqual({ qty: 10, trimmed: 0 });
    expect(openPoQty('Working Hold', 'CREATED', 3, 0, 3, 0, 0)).toEqual({ qty: 3, trimmed: 0 });
    expect(openPoQty(' Manual Check ', 'processing', 0, 2, 2, 0, 0)).toEqual({ qty: 2, trimmed: 0 });
  });
  it('none on RTS / Intransit lines (short-shipped) and on COMPLETE / CANCELLED orders', () => {
    expect(openPoQty('RTS', 'PROCESSING', 4, 6, 20, 0, 5).qty).toBe(0);
    expect(openPoQty('Intransit', 'PROCESSING', 4, 6, 20, 0, 5).qty).toBe(0);
    expect(openPoQty('Working', 'COMPLETE', 4, 6, 20, 0, 5).qty).toBe(0);
    expect(openPoQty('Working', 'cancelled', 4, 6, 20, 0, 5).qty).toBe(0);
  });
  it('negative counts as 0; never more than ordered - cancelled - in transit', () => {
    expect(openPoQty('Working', 'PROCESSING', -3, 2, 20, 0, 0).qty).toBe(2);
    expect(openPoQty('Working', 'PROCESSING', 10, 10, 20, 4, 10)).toEqual({ qty: 6, trimmed: 14 });
  });
});

describe('applyOpenPo', () => {
  const cols = ['Sale Order Code', 'Display Order Code', 'Sale Order Status', 'Total Quantity', 'Unallocated Quantity', 'Unfulfillable Quantity', 'Cancelled Quantity', 'final Intransit units', 'Final Planning Units', 'Final Status'];
  const b2b = Frame.fromRows(cols, [
    ['SO1', 'PO1', 'PROCESSING', '10', '4', '', '0', 6, 10, 'Working'],
    ['SO2', 'PO1', 'PROCESSING', '5', '5', '0', '0', 0, 5, 'Working'],
    ['SO3', 'PO2', 'CREATED', '8', '8', '0', '0', 0, 8, ''],
    ['SO4', 'PO3', 'PROCESSING', '9', '3', '0', '0', 6, 9, 'RTS'],
  ]);
  const r = applyOpenPo(b2b);
  it('puts Open PO Qty right after final Intransit units', () => {
    expect(r.frame.columns.indexOf('Open PO Qty')).toBe(r.frame.columns.indexOf('final Intransit units') + 1);
    expect(r.frame.get('Open PO Qty')).toEqual([4, 5, 8, 0]);
  });
  it('a line with no status is Manual Check, counted', () => {
    expect(r.frame.get('Final Status')).toEqual(['Working', 'Working', 'Manual Check', 'RTS']);
    expect(r).toMatchObject({ blankLines: 1, blankPos: 1, units: 17, lines: 3, trimmedLines: 0 });
  });
  it('flags a PO with open qty on 2+ sale orders', () => {
    expect(r.multiOrderPos).toEqual(['PO1']);
  });
});

describe('Stock Type and aggregateQc', () => {
  it('Stock Type = the Final Status (Intransit -> Dispatched); anything else -> Manual Check, counted', () => {
    expect(stockTypeOf(['Working', 'rts', 'Intransit', 'GRN Done'])).toEqual({ types: ['Working', 'RTS', 'Dispatched', 'Manual Check'], odd: 1 });
  });
  it('sums Final Units and Open PO Qty per key; no column = 0', () => {
    const KEYS = ['Channel SKU Code', 'SKU Code', 'SKU Name', 'Fulfilment Centre', 'Final Location', 'Channel Name', 'Channel type', 'Stock Type', 'Entity'];
    const row = (u: number, o?: number) => [...KEYS.map(() => 'k'), u, ...(o === undefined ? [] : [o])];
    const out = aggregateQc(Frame.fromRows([...KEYS, 'Final Units', 'Open PO Qty'], [row(2, 3), row(1, 4)]));
    expect([out.get('Final Units'), out.get('Open PO Qty')]).toEqual([[3], [7]]);
    expect(aggregateQc(Frame.fromRows([...KEYS, 'Final Units'], [row(2)])).get('Open PO Qty')).toEqual([0]);
  });
});

describe('qcSummaryMail', () => {
  const row = (channel: string, soh: number, w: number, open: number): QcChannelRow => ({
    channel, sohUnits: soh, intransitUnits: w, statusUnits: { Working: w, 'Working Hold': 0, RTS: 0, Intransit: 0, 'Manual Check': 0 },
    openPoUnits: open, units: soh + w + open, gmv: 1000, cogs: 200, cogsSplit: 0.5, unpricedUnits: 0,
  });
  const m = qcSummaryMail([row('Zepto', 10, 5, 2), row('Nykaa', 1, 0, 0)], '2026-12-10', '42', 'https://erp.example/planning/intransit-stock?report=b2b');
  it('channel table with a Total line and the page link', () => {
    expect(m.subject).toBe('B2B stock - 2026-12-10');
    const heads = [...m.html.matchAll(/>([^<]+)<\/th>/g)].map((x) => x[1]);
    expect(heads).toEqual(['Channel', 'Unallocated (Uniware)', 'Working', 'Working Hold', 'RTS', 'Dispatched', 'Total In-transit', 'Manual Check', 'SOH', 'Total Units', 'GMV', 'COGS (With Tax)']);
    expect(m.html).toContain('?report=b2b');
    // a build of 2026-12-10 read the new way: Open PO 2 -> Unallocated, Working 5
    expect(m.text).toMatch(/^Total\s+2\s+5\s+0\s+0\s+0\s+5\s+0\s+11\s+18\s+2,000\s+400$/m);
  });
});

describe('files used (user, 2026-12-10: always the latest copy; say when not)', () => {
  const used: QcInputUsed[] = [
    { name: 'Shipment_Status.csv', from: 'pepims', day: '2026-12-10', at: '2026-12-10T06:00:00Z' },
    { name: 'Export-B2B Sale Orders.csv', from: 'earlier', day: '2026-11-27', at: null },
    { name: 'Export-Inventory Snapshot.csv', from: 'uniware', day: '2026-12-10', at: '2026-12-10T06:01:00Z' },
    { name: 'Nykaa_SOH.csv', from: 'earlier', day: '2026-12-01', at: null },
    { name: 'Purplle_GRN.csv', from: 'history', day: null, at: null },
    { name: 'BigBasket_SOH.csv', from: 'missing', day: null, at: null },
  ];
  it('staleNotes names each older copy', () => {
    expect(staleNotes(used)).toEqual([
      "Export-B2B Sale Orders.csv: today's copy not available - the copy of 2026-11-27 was used",
      "Nykaa_SOH.csv: today's copy not available - the copy of 2026-12-01 was used",
    ]);
  });
  it('Files_Used sheet lists every file and its copy', () => {
    const s = filesUsedSheet(used);
    expect(s.name).toBe('Files_Used');
    expect(s.rows.map((r) => [r[0], r[1]])).toEqual([
      ['Shipment_Status.csv', 'read from PEPIMS now'], ['Export-B2B Sale Orders.csv', "an EARLIER copy (today's not available)"],
      ['Export-Inventory Snapshot.csv', 'exported from Uniware now'], ['Nykaa_SOH.csv', "an EARLIER copy (today's not available)"],
      ['Purplle_GRN.csv', 'GRN history (mails + uploads + robots)'], ['BigBasket_SOH.csv', 'NONE - left out'],
    ]);
  });
  it('the mail says which files were not fresh', () => {
    expect(notFreshFiles(used)).toEqual(['Export-B2B Sale Orders.csv (copy of 2026-11-27)', 'Nykaa_SOH.csv (copy of 2026-12-01)', 'BigBasket_SOH.csv (none)']);
    const row: QcChannelRow = { channel: 'Zepto', sohUnits: 1, intransitUnits: 0, statusUnits: { Working: 0, 'Working Hold': 0, RTS: 0, Intransit: 0, 'Manual Check': 0 }, openPoUnits: 0, units: 1, gmv: 0, cogs: 0, cogsSplit: 0, unpricedUnits: 0 };
    expect(qcSummaryMail([row], '2026-12-10', '1', 'x', notFreshFiles(used)).text).toContain("Not the day's fresh copy: Export-B2B Sale Orders.csv (copy of 2026-11-27)");
  });
});
