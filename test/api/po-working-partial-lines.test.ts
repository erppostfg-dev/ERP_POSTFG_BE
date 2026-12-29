import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Partial POs board (2026-12-29): the short lines of the newest engine run, the stock on its way no PO uses yet and the
 * spare stock per mother warehouse. Read only. Dates relative to today.
 */
covers(['GET /po-working/partial-lines']);

const URL = '/api/v1/po-working/partial-lines';
const today = istToday();
const at = (n: number) => addDays(today, n);
let m: Masters;
let viewer: TestLogin;
let mum: number;

const get = async () => (await api().get(URL).set('Cookie', viewer.cookie).expect(200)).body.data;
const seedPo = async (poNumber: string, qty: number, deadline: string) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', facilityId: mum, locationId: m.locationId, poDate: at(-3), labelsLink: deadline,
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel',
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: m.pepCode, qty, poValue: qty * 100, gmv: qty * 200, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const run = async () => { await api().post('/api/v1/po-working/engine/run').set('Cookie', (await loginAs('admin')).cookie).expect(200); };

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  mum = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('partial lines', () => {
  it('access: login + page; no run yet = empty answer', async () => {
    await api().get(URL).expect(401);
    await api().get(URL).set('Cookie', (await loginAs(null)).cookie).expect(403);
    expect(await get()).toEqual({ run: null, lines: [], names: {}, inward: [], spare: [] });
  });

  it('only the lines the shelf does not cover, with the purchase that comes too late', async () => {
    const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    await insert('opw_stock_batches', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: m.pepCode, expiry_date: null, kind: 'usable', qty: 30, blocked_qty: 0 });
    await insert('opw_purchase_lines', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: m.pepCode, po_code: 'PUR-1', delivery_date: at(20), pending_qty: 50 });
    await seedPo('PL-A', 20, at(3)); // covered by the shelf
    const b = await seedPo('PL-B', 40, at(10));
    await run();
    const d = await get();
    expect(d.run).toMatchObject({ dataDay: today });
    expect(d.lines).toEqual([{ uid: b, warehouse: 'MUM_WAREHOUSE2', sku: m.pepCode, remaining: 40, now: 10, unitPrice: 100, coming: 0, transfers: [] }]);
    expect(d.inward).toEqual([{ warehouse: 'MUM_WAREHOUSE2', sku: m.pepCode, day: at(20), qty: 50, left: 50 }]);
    expect(d.spare).toEqual([]); // the shelf is less than the open POs need
    expect(d.names).toHaveProperty(m.pepCode);
  });
});
