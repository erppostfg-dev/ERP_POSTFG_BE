import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { istToday } from '../../src/modules/intransit/input-store';
import { blockerOf, outcomeOf, type OutcomeLine } from '../../src/modules/po-working/opw-outcome';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working rollout step C (2026-12-16, PRD 'rollout improvements' 5 + 6): ten outcome numbers per PO from the
 * engine's own split; every fill rate on GMV at MRP against the full PO. No new endpoint: GET /po-working/open-pos rows
 * carry engine.outcome (covered by the open-pos tests' route).
 */
const today = istToday();
const at = (n: number) => addDays(today, n);
const line = (x: Partial<OutcomeLine>): OutcomeLine => ({ ordered: 0, done: 0, remaining: 0, unitPrice: 0, mrp: 0, now: 0, coming: [], transfers: [], ...x });

describe('outcomeOf (pure)', () => {
  it('the PRD example: 200 at Rs 400 / MRP 600, 50 on the shelf, 150 new inward in 3 days', () => {
    const o = outcomeOf([line({ ordered: 200, remaining: 200, unitPrice: 400, mrp: 600, now: 50, coming: [{ day: at(3), qty: 150, what: 'purchase', ref: 'PO-M1' }] })],
      [{ option: 'hold', feasible: true, dispatchDay: at(3), from: [] }], today);
    expect(o).toMatchObject({
      poQty: 200, poValue: 80000, gmvValue: 120000, availableQty: 50, lossPo: 60000, lossGmv: 90000,
      fillNow: 25, fillIfHold: 100, holdQty: 150, holdDays: 3, cancelQty: 0, cancelLoss: 0, missingMrp: 0, fullGmv: 120000, filledGmv: 30000,
    });
    expect(o.holdSources).toEqual([{ kind: 'inward', label: 'New inward (mfg)', qty: 150, day: at(3) }]);
  });

  it('fill rate is on GMV: short on a low-MRP SKU fills more than the same units short on a high-MRP SKU', () => {
    const cheapShort = outcomeOf([line({ ordered: 10, remaining: 10, mrp: 100, now: 10 }), line({ ordered: 10, remaining: 10, mrp: 10, now: 5 })], [], today);
    const dearShort = outcomeOf([line({ ordered: 10, remaining: 10, mrp: 100, now: 5 }), line({ ordered: 10, remaining: 10, mrp: 10, now: 10 })], [], today);
    expect(cheapShort.fillNow!).toBeGreaterThan(dearShort.fillNow!);
  });

  it('already sent counts in the fill rate; a hold that misses the date = no hold, the rest is cancelled', () => {
    const o = outcomeOf([line({ ordered: 100, done: 40, remaining: 60, unitPrice: 10, mrp: 20, now: 20, coming: [{ day: at(9), qty: 40, what: 'purchase', ref: null }] })],
      [{ option: 'hold', feasible: false, dispatchDay: at(9), from: [] }], today);
    expect(o).toMatchObject({ poQty: 60, availableQty: 20, fillNow: 60, fillIfHold: null, holdQty: 0, holdDays: null, holdSources: [], cancelQty: 40, cancelLoss: 400 });
  });

  it('a feasible Recall brings transfers too and names the warehouse; unknown MRP is counted', () => {
    const o = outcomeOf([line({ ordered: 30, remaining: 30, unitPrice: 5, mrp: null, now: 10, transfers: [{ from: 'GGN_WAREHOUSE', qty: 20 }] })],
      [{ option: 'transfer', feasible: true, dispatchDay: at(2), from: ['GGN_WAREHOUSE'] }], today);
    expect(o).toMatchObject({ holdQty: 20, holdDays: 2, cancelQty: 0, gmvValue: 0, fillNow: null, missingMrp: 1 });
    expect(o.holdSources).toEqual([{ kind: 'transfer', label: 'Transfer from GGN_WAREHOUSE', qty: 20, day: at(2) }]);
  });
});

// ---- through the engine run --------------------------------------------------------------------------------------------
const V = '/api/v1/po-working';
let m: Masters;
let admin: TestLogin;
let viewer: TestLogin;

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('open POs carry the outcome of the engine run', () => {
  it('MRP from the PO line GMV; shelf covers 6 of 10 -> loss, fill on GMV, cancel', async () => {
    const mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
    const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    await insert('opw_stock_batches', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: 'SKU1', expiry_date: null, kind: 'usable', qty: 6, blocked_qty: 0 });
    const uid = await insert('master_purchase_orders', {
      poNumber: 'OUT1', channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', facilityId: mother, locationId: m.locationId, poDate: at(-3),
      statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel', labelsLink: at(10),
    });
    await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: 'SKU1', qty: 10, poValue: 1000, gmv: 2000, createdAt: new Date(), updatedAt: new Date() });
    await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200);
    const rows = (await api().get(`${V}/open-pos`).set('Cookie', viewer.cookie).expect(200)).body.data.rows as { uid: number; engine: { outcome: Record<string, unknown> } | null }[];
    expect(rows.find((r) => r.uid === uid)?.engine?.outcome).toMatchObject({
      poQty: 10, poValue: 1000, gmvValue: 2000, availableQty: 6, lossPo: 400, lossGmv: 800, fillNow: 60, holdQty: 0, cancelQty: 4, cancelLoss: 400,
    });
  });
});

describe('factsOf (pure, PM 2026-12-22)', () => {
  it('a PO the engine does not plan keeps its PO qty / value / GMV, no planning numbers', async () => {
    const { factsOf } = await import('../../src/modules/po-working/opw-outcome');
    const o = factsOf([{ ordered: 10, remaining: 8, unitPrice: 50, mrp: 100 }, { ordered: 4, remaining: 4, unitPrice: 25, mrp: null }]);
    expect(o).toMatchObject({ notWorked: true, poQty: 12, poValue: 500, gmvValue: 800, availableQty: 0, missingMrp: 1, fillNow: null, lossPo: 0, fullGmv: 0, filledGmv: 0 });
    // 2026-12-24: shelf stock of its SKUs, up to the PO qty per line
    const shelf = { A: 20, B: 1 } as Record<string, number>;
    const s = factsOf([{ sku: 'A', ordered: 10, remaining: 8, unitPrice: 50, mrp: 100 }, { sku: 'B', ordered: 4, remaining: 4, unitPrice: 25, mrp: 10 }, { sku: 'C', ordered: 2, remaining: 2, unitPrice: 5, mrp: 5 }], (k) => shelf[k] ?? 0);
    expect(s.availableQty).toBe(9);
  });
});

describe('what blocks a PO (POSTFG-64)', () => {
  const l = (remaining: number, now: number, coming = 0, moved = 0) => ({
    remaining, now, coming: coming ? [{ day: '2026-12-30', qty: coming, what: 'purchase', ref: null }] : [], transfers: moved ? [{ from: 'GGN_WAREHOUSE', qty: moved }] : [],
  });
  const of = (lines: ReturnType<typeof l>[], x: Partial<{ late: boolean; laterUnits: number; capacityShort: boolean }> = {}) => blockerOf(lines, { late: false, laterUnits: 0, capacityShort: false, ...x });
  it('the cause of most of the short units; late = appointment; full = none, or capacity', () => {
    expect(of([l(10, 10)])).toBeNull();
    expect(of([l(10, 10)], { capacityShort: true })).toBe('capacity');
    expect(of([l(10, 2)])).toBe('no_inward');
    expect(of([l(10, 2)], { laterUnits: 6 })).toBe('inward_late');
    expect(of([l(10, 2, 5), l(10, 8)])).toBe('inward_in_time');
    expect(of([l(10, 0, 2, 7)])).toBe('other_warehouse');
    expect(of([l(10, 5, 5)], { late: true })).toBe('appointment');
  });
});
