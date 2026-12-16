import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working rollout item 7 (2026-12-16): manufacturer requests from the SKU short drawer. Own table only; the engine
 * counts a 'requested' one as stock coming on needed-by (the short PO moves to Hold), cancel = short again; nothing is
 * written to PO Overview / the PO tables. Field checks, editors only. Dates relative to today.
 */
covers(['GET /po-working/mfg-requests', 'POST /po-working/mfg-requests', 'POST /po-working/mfg-requests/:id/cancel']);

const V = '/api/v1/po-working';
const today = istToday();
const at = (n: number) => addDays(today, n);
let m: Masters;
let admin: TestLogin;
let viewer: TestLogin;
let mother: number;

const seedPo = async (poNumber: string, qty: number, deadline: string) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', facilityId: mother, locationId: m.locationId, poDate: at(-3), labelsLink: deadline,
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel',
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: m.pepCode, qty, poValue: qty * 100, gmv: qty * 200, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const runs = async (n: number) => {
  for (let i = 0; i < 150; i++) {
    const all = await rows('SELECT status FROM opw_engine_runs');
    if (all.length >= n && all.every((r) => r.status !== 'running')) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('engine run did not finish');
};
const lineOf = async (uid: number) => (await api().get(`${V}/engine/pos/${uid}`).set('Cookie', viewer.cookie).expect(200)).body.data.lines[0] as
  { now: number; coming: { what: string; qty: number; ref: string | null }[]; short: number };

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('manufacturer requests', () => {
  it('access, field checks, nothing written on a refusal', async () => {
    await api().get(`${V}/mfg-requests`).expect(401);
    expect((await api().get(`${V}/mfg-requests?warehouse=MUM_WAREHOUSE2&sku=${m.pepCode}`).set('Cookie', viewer.cookie).expect(200)).body.data)
      .toMatchObject({ requests: [], manufacturers: [], putawayDays: 0 });
    await api().post(`${V}/mfg-requests`).set('Cookie', viewer.cookie).send({}).expect(403);
    const res = await api().post(`${V}/mfg-requests`).set('Cookie', admin.cookie)
      .send({ warehouse: 'NOPE', sku: 'NOPE', qty: 0, neededBy: at(-1), manufacturer: '', poUids: [] }).expect(400);
    expect(res.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['manufacturer', 'neededBy', 'poUids', 'qty', 'sku', 'warehouse']);
    await api().post(`${V}/mfg-requests`).set('Cookie', admin.cookie)
      .send({ warehouse: 'MUM_WAREHOUSE2', sku: m.pepCode, qty: 5, neededBy: at(3), manufacturer: 'Acme', poUids: [999999] }).expect(400);
    expect(await count('opw_mfg_requests')).toBe(0);
  });

  it('a request counts as stock coming (short -> covered), cancel makes it short again; PO tables untouched', async () => {
    const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    await insert('opw_stock_batches', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: m.pepCode, expiry_date: null, kind: 'usable', qty: 10, blocked_qty: 0 });
    const uid = await seedPo('MF-A', 40, at(20));
    await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200);
    expect((await lineOf(uid)).short).toBe(30);
    const before = await rows('SELECT uid, statusPlanning, updatedAt FROM master_purchase_orders');

    const created = (await api().post(`${V}/mfg-requests`).set('Cookie', admin.cookie)
      .send({ warehouse: 'MUM_WAREHOUSE2', sku: m.pepCode, qty: 30, neededBy: at(5), manufacturer: 'Acme Labs', poUids: [uid], note: 'urgent' }).expect(201)).body.data.request;
    expect(created).toMatchObject({ warehouse: 'MUM_WAREHOUSE2', sku: m.pepCode, qty: 30, neededBy: at(5), manufacturer: 'Acme Labs', poUids: [uid], status: 'requested' });
    await runs(2);
    const l = await lineOf(uid);
    expect(l.short).toBe(0);
    expect(l.coming).toEqual([expect.objectContaining({ what: 'virtual', qty: 30, ref: `Manufacturer request #${created.id} · Acme Labs` })]);
    expect((await rows('SELECT trigger_source FROM opw_engine_runs ORDER BY id')).map((r) => r.trigger_source)).toEqual(['button', 'mfg_request']);
    const list = (await api().get(`${V}/mfg-requests?warehouse=MUM_WAREHOUSE2&sku=${m.pepCode}`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(list.requests).toHaveLength(1);
    expect(list.manufacturers).toEqual(['Acme Labs']);

    await api().post(`${V}/mfg-requests/${created.id}/cancel`).set('Cookie', viewer.cookie).expect(403);
    expect((await api().post(`${V}/mfg-requests/${created.id}/cancel`).set('Cookie', admin.cookie).expect(200)).body.data.request.status).toBe('cancelled');
    await api().post(`${V}/mfg-requests/${created.id}/cancel`).set('Cookie', admin.cookie).expect(409);
    await api().post(`${V}/mfg-requests/999999/cancel`).set('Cookie', admin.cookie).expect(404);
    await runs(3);
    expect((await lineOf(uid)).short).toBe(30);
    expect(await rows('SELECT uid, statusPlanning, updatedAt FROM master_purchase_orders')).toEqual(before);
  });
});
