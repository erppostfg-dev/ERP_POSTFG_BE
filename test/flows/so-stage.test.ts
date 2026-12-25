import { describe, expect, it } from 'vitest';
import { soReasonsFor } from '../../src/constants';
import type { SoDetail } from '../../src/modules/po-uniware-sync/sale-order';
import { mayDecidePart, stageFromSync, stageOf } from '../../src/modules/so-actions/so-stage';
import { describeBulkChange } from '../../src/modules/bulk-orders/bulk-process.service';

/*
 * Re-punch v2 step 1 (2026-12-23, constants/so-actions.ts SO_STAGE): the order's stage in Uniware decides whether a
 * cancel / re-punch may be asked and who approves. Pure rules, no DB.
 */
const so = (status: string, packages: string[]): SoDetail => ({
  code: 'erp_b2b_1', status, items: [],
  packages: packages.map((p, i) => ({
    code: `P${i + 1}`, status: p, dispatchedAt: null, awb: null, courier: null, courierStatus: null, trackingLink: null,
    deliveredAt: null, invoiceCode: null, invoiceDisplayCode: null, invoiceDate: null, value: null,
  })),
});
const state = (over: Partial<{ seen: boolean; status: string | null; cancelled: boolean; dispatched: boolean }> = {}) =>
  ({ seen: true, status: 'CREATED', cancelled: false, dispatched: false, ...over });

describe('stage of a sale order', () => {
  it('not in Uniware / CREATED -> Operations Manager', () => {
    expect(stageOf(null, 'MUM').info).toMatchObject({ source: 'not_in_uniware', parts: ['ops'] });
    expect(stageOf(so('CREATED', []), 'MUM')).toMatchObject({ blocked: null, info: { parts: ['ops'], source: 'live' } });
    expect(stageOf(so('PROCESSING', ['CREATED']), 'MUM').info.parts).toEqual(['ops']);
  });

  it('floor working on it -> Warehouse Manager; both stages -> both', () => {
    for (const p of ['PICKING', 'PICKED', 'PACKED', 'READY_TO_SHIP']) expect(stageOf(so('PROCESSING', [p]), 'MUM').info.parts).toEqual(['warehouse']);
    expect(stageOf(so('PROCESSING', []), 'MUM').info.parts).toEqual(['warehouse']);
    expect(stageOf(so('PROCESSING', ['CREATED', 'PICKING']), 'MUM').info.parts).toEqual(['ops', 'warehouse']);
    expect(stageOf(so('PROCESSING', ['CANCELLED', 'PACKED']), 'MUM').info.parts).toEqual(['warehouse']);
  });

  it('dispatched / later package or COMPLETE -> blocked; CANCELLED order -> Operations (nothing to stop)', () => {
    for (const p of ['DISPATCHED', 'MANIFESTED', 'SHIPPED', 'DELIVERED', 'RETURNED']) {
      expect(stageOf(so('PROCESSING', ['CREATED', p]), 'MUM').blocked).toContain(p);
    }
    expect(stageOf(so('COMPLETE', []), 'MUM').blocked).toContain('COMPLETE');
    expect(stageOf(so('CANCELLED', ['DISPATCHED']), 'MUM')).toMatchObject({ blocked: null, info: { parts: ['ops'] } });
  });

  it('Uniware not readable -> the last sync decides', () => {
    expect(stageFromSync(state({ seen: false, status: null }), 'MUM').info).toMatchObject({ source: 'sync', parts: ['ops'] });
    expect(stageFromSync(state({ status: 'PROCESSING' }), 'MUM').info.parts).toEqual(['warehouse']);
    expect(stageFromSync(state({ status: 'PROCESSING', dispatched: true }), 'MUM').blocked).toContain('dispatched');
  });
});

describe('who may decide a part', () => {
  it('role per part, warehouse by own warehouses (none set = all), admin / developer = all', () => {
    expect(mayDecidePart('ops', ['operations-manager'], [], 'MUM')).toBe(true);
    expect(mayDecidePart('warehouse', ['operations-manager'], [], 'MUM')).toBe(false);
    expect(mayDecidePart('warehouse', ['warehouse-manager'], [], 'MUM')).toBe(true);
    expect(mayDecidePart('warehouse', ['warehouse-manager'], ['GGN'], 'MUM')).toBe(false);
    expect(mayDecidePart('warehouse', ['warehouse-manager'], ['MUM'], 'MUM')).toBe(true);
    expect(mayDecidePart('ops', ['warehouse-manager'], [], 'MUM')).toBe(false);
    expect(mayDecidePart('warehouse', ['admin'], ['GGN'], 'MUM')).toBe(true);
    expect(mayDecidePart('ops', ['viewer'], [], 'MUM')).toBe(false);
  });

  it('reasons follow the PRD table', () => {
    expect(soReasonsFor('cancel').map((r) => r.value)).toEqual(['price_issue', 'wrong_sku_or_quantity', 'order_changed', 'duplicate_order', 'channel_cancelled_po', 'other']);
    expect(soReasonsFor('repunch').map((r) => r.value)).toEqual(['price_issue', 'wrong_facility', 'wrong_sku_or_quantity', 'order_changed', 'address_or_receiver_change', 'other']);
  });
});

describe('bulk change (step 2)', () => {
  const lines = [{ lineNo: 1, pepCode: 'A', qty: 10 }, { lineNo: 2, pepCode: 'B', qty: 3 }];
  it('lower only, remove, one line stays', () => {
    expect(describeBulkChange(lines, [{ lineNo: 1, qty: 4 }, { lineNo: 2, qty: null }])).toEqual({ problem: null, lines: [{ lineNo: 1, pepCode: 'A', from: 10, to: 4 }, { lineNo: 2, pepCode: 'B', from: 3, to: null }] });
    expect(describeBulkChange(lines, [{ lineNo: 1, qty: 10 }]).problem).toContain('lower');
    expect(describeBulkChange(lines, [{ lineNo: 9, qty: 1 }]).problem).toContain('not on this sale order');
    expect(describeBulkChange(lines, [{ lineNo: 1, qty: null }, { lineNo: 2, qty: null }]).problem).toContain('cancel');
    expect(describeBulkChange(lines, []).problem).toContain('nothing');
  });
});
