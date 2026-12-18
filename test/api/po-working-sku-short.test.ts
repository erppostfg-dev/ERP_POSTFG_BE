import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working step 5 (2026-12-07): SKU short = per mother warehouse x SKU from the engine's newest run (same numbers
 * as the PO level), windows by the PO's last dispatch day, impacted POs in engine order; planners' virtual stock (mother
 * warehouse + PEP code keys, a day field, counted by the engine from its received-by date while that has not passed,
 * a save runs the engine again) and SKU remarks, both on the masters engine (History, switch off, bulk). Dates relative
 * to today (no time bomb).
 */
covers(['GET /po-working/sku-short', 'GET /po-working/sku-short/pos']);

const V = '/api/v1/po-working';
const today = istToday();
const at = (n: number) => addDays(today, n);
let m: Masters;
let admin: TestLogin;
let viewer: TestLogin;
let mother: number;

const seedPo = async (poNumber: string, qty: number, value: number, deadline: string) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', facilityId: mother, locationId: m.locationId, poDate: at(-3), labelsLink: deadline,
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel',
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: m.pepCode, qty, poValue: value, gmv: qty * 200, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const seedStock = async (qty: number) => {
  const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
  await insert('opw_stock_batches', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: m.pepCode, expiry_date: null, kind: 'usable', qty, blocked_qty: 0 });
  return load;
};
const run = async () => (await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200)).body.data as { runId: number };
/** The run a virtual stock save starts in the background (never two at once). */
const waitForRun = async (trigger: string, n = 1) => {
  for (let i = 0; i < 50; i++) {
    const done = (await rows('SELECT * FROM opw_engine_runs ORDER BY id')).filter((r) => r.trigger_source === trigger);
    if (done.length >= n && done.every((r) => r.status !== 'running')) return done[done.length - 1];
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`no ${trigger} run`);
};
const lineOf = async (uid: number) => {
  const one = (await api().get(`${V}/engine/pos/${uid}`).set('Cookie', viewer.cookie).expect(200)).body.data;
  return one.lines[0] as { now: number; coming: { what: string; qty: number; day: string }[]; short: number };
};

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('SKU short', () => {
  it('access: login + page; no run yet = empty answer', async () => {
    await api().get(`${V}/sku-short`).expect(401);
    await api().get(`${V}/sku-short`).set('Cookie', (await loginAs(null)).cookie).expect(403);
    const d = (await api().get(`${V}/sku-short`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(d).toMatchObject({ window: 'all', run: null, counts: { all: 0, week: 0, next: 0 }, rows: [] });
    expect(d.weekEnd).toBe(at(6));
    expect(d.nextEnd).toBe(at(13));
    const p = (await api().get(`${V}/sku-short/pos?warehouse=MUM_WAREHOUSE2&sku=${m.pepCode}`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(p.pos).toEqual([]);
  });

  it('rows per warehouse x SKU with the engine split, windows by last dispatch, value at risk, action', async () => {
    await seedStock(30);
    const a = await seedPo('SS-A', 20, 2000, at(3)); // this week
    const b = await seedPo('SS-B', 40, 4000, at(10)); // next week
    await run();
    const all = (await api().get(`${V}/sku-short`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(all.counts).toEqual({ all: 1, week: 0, next: 1 }); // SS-A alone is covered by the shelf
    expect(all.warehouses).toEqual([{ code: 'MUM_WAREHOUSE2', count: 1 }]);
    expect(all.rows).toHaveLength(1);
    expect(all.rows[0]).toMatchObject({
      warehouse: 'MUM_WAREHOUSE2', sku: m.pepCode, pos: 2, required: 60, onShelf: 30, grossShort: 30, fromShelf: 30, netShort: 30, shortValue: 3000,
      coverage: 50, virtualEntry: null, remark: null,
      shortGmv: 6000, // rollout step D: 30 short x MRP 200 (PO line GMV / qty)
    });
    // rollout step D: shelf stock of the SKUs shown at every mother warehouse (for the warehouse-wise view)
    expect(all.shelf).toEqual([{ warehouse: 'MUM_WAREHOUSE2', sku: m.pepCode, qty: 30 }]);
    expect(all.rows[0].action).toMatch(/^Short 30 units/);

    // this week: only SS-A (covered by the shelf -> not a row); next week: SS-B gets what is left
    const week = (await api().get(`${V}/sku-short?window=week`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(week.rows).toHaveLength(0);
    const next = (await api().get(`${V}/sku-short?window=next`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(next.rows[0]).toMatchObject({ pos: 1, required: 40, fromShelf: 10, netShort: 30 });

    const p = (await api().get(`${V}/sku-short/pos?warehouse=MUM_WAREHOUSE2&sku=${m.pepCode}`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(p.pos.map((x: { uid: number }) => x.uid)).toEqual([a, b]); // engine order: earlier date first
    expect(p.pos[1]).toMatchObject({ remaining: 40, fromShelf: 10, short: 30, shortValue: 3000 });
    await api().get(`${V}/sku-short/pos?warehouse=MUM_WAREHOUSE2`).set('Cookie', viewer.cookie).expect(400);
    // an unknown window = 400 (a typo must not quietly show every row)
    await api().get(`${V}/sku-short?window=zzz`).set('Cookie', viewer.cookie).expect(400);
  });
});

describe('virtual stock + SKU remarks', () => {
  it('mother warehouse + PEP code keys, a day field, editors only, History', async () => {
    const body = { warehouse: 'MUM_WAREHOUSE2', pepCode: m.pepCode, qty: 25, receivedBy: at(2), note: 'batch 7' };
    await api().post(`${V}/masters/virtual-stock`).set('Cookie', viewer.cookie).send(body).expect(403);

    const bad = await api().post(`${V}/masters/virtual-stock`).set('Cookie', admin.cookie)
      .send({ ...body, warehouse: 'NOPE', pepCode: 'NOPE', receivedBy: '31-02-2026', qty: 0 }).expect(400);
    const fields = (bad.body.error.details as { field: string }[]).map((d) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['warehouse', 'pepCode']));

    const child = await insert('master_facilities', { code: 'mum_child', name: 'Child', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'CWH', parent_facility_id: mother });
    expect(child).toBeGreaterThan(0);
    await api().post(`${V}/masters/virtual-stock`).set('Cookie', admin.cookie).send({ ...body, warehouse: 'mum_child' }).expect(400); // mother only

    const dateBad = await api().post(`${V}/masters/virtual-stock`).set('Cookie', admin.cookie).send({ ...body, receivedBy: '31-02-2026' }).expect(400);
    expect(JSON.stringify(dateBad.body.error.details)).toContain('FIELD_NOT_DATE');

    const id = (await api().post(`${V}/masters/virtual-stock`).set('Cookie', admin.cookie).send({ ...body, receivedBy: (() => { const [y, mo, d] = at(2).split('-'); return `${d}-${mo}-${y}`; })() }).expect(201)).body.data.id;
    const [row] = await rows('SELECT * FROM opw_virtual_stock ORDER BY id');
    expect(row).toMatchObject({ id, facility_id: mother, qty: 25, note: 'batch 7', is_active: 1 });
    const list = (await api().get(`${V}/masters/virtual-stock`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(list[0]).toMatchObject({ warehouse: 'MUM_WAREHOUSE2', pepCode: m.pepCode, qty: 25, receivedBy: at(2) });
    await api().post(`${V}/masters/virtual-stock`).set('Cookie', admin.cookie).send(body).expect(400); // one per warehouse x SKU (FIELD_ALREADY_EXISTS)
    const hist = (await api().get(`${V}/masters/virtual-stock/${id}/history`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(hist.length).toBeGreaterThan(0);

    const r = (await api().post(`${V}/masters/sku-remarks`).set('Cookie', admin.cookie).send({ warehouse: 'MUM_WAREHOUSE2', pepCode: m.pepCode, remark: 'production on 12th' }).expect(201)).body.data.id;
    expect(await count('opw_sku_remarks')).toBe(1);
    await api().post(`${V}/masters/sku-remarks/${r}/active`).set('Cookie', admin.cookie).send({ active: false }).expect(200);
    expect(await count('opw_sku_remarks')).toBe(1); // switched off, never deleted
  });

  it('bulk: day as dd/mm/yyyy or an Excel day number', async () => {
    const [y, mo, d] = at(5).split('-');
    const excelDay = String(Math.round((Date.parse(`${at(5)}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000));
    const res = (await api().post(`${V}/masters/virtual-stock/bulk/check`).set('Cookie', admin.cookie)
      .send({ rows: [{ warehouse: 'MUM_WAREHOUSE2', pepCode: m.pepCode, qty: '10', receivedBy: `${d}/${mo}/${y}` }] }).expect(200)).body.data;
    expect(res.counts).toMatchObject({ new: 1, error: 0 });
    const res2 = (await api().post(`${V}/masters/virtual-stock/bulk/check`).set('Cookie', admin.cookie)
      .send({ rows: [{ warehouse: 'MUM_WAREHOUSE2', pepCode: m.pepCode, qty: '10', receivedBy: excelDay }] }).expect(200)).body.data;
    expect(res2.counts).toMatchObject({ new: 1, error: 0 });
    expect(await count('opw_virtual_stock')).toBe(0); // check writes nothing
  });

  it('a save runs the engine again and it counts the virtual stock; a passed date is not counted', async () => {
    await seedStock(10);
    const uid = await seedPo('SS-V', 40, 4000, at(12));
    await run();
    expect((await lineOf(uid)).short).toBe(30);

    await api().post(`${V}/masters/virtual-stock`).set('Cookie', admin.cookie)
      .send({ warehouse: 'MUM_WAREHOUSE2', pepCode: m.pepCode, qty: 30, receivedBy: at(2), note: 'batch 9' }).expect(201);
    const again = await waitForRun('virtual_stock');
    expect(again.status).toBe('done');
    const l = await lineOf(uid);
    expect(l.coming).toEqual(expect.arrayContaining([expect.objectContaining({ what: 'virtual', qty: 30 })]));
    const ss = (await api().get(`${V}/sku-short`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(ss.rows[0]).toMatchObject({ virtual: 30, netShort: 0, virtualEntry: { qty: 30, receivedBy: at(2), passed: false } });
    expect(ss.rows[0].action).toMatch(/virtual stock/);

    // the date has passed: kept on the list (flagged), not counted
    const [v] = await rows('SELECT * FROM opw_virtual_stock ORDER BY id');
    await api().patch(`${V}/masters/virtual-stock/${v.id}`).set('Cookie', admin.cookie)
      .send({ changes: { receivedBy: at(-1) }, original: { receivedBy: at(2) } }).expect(200);
    await waitForRun('virtual_stock', 2);
    await run();
    expect((await lineOf(uid)).coming.filter((c) => c.what === 'virtual')).toEqual([]);
    const ss2 = (await api().get(`${V}/sku-short`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(ss2.rows[0].virtualEntry).toMatchObject({ passed: true });
    expect(ss2.rows[0].action).toMatch(/date has passed/);
  });
});

describe('step 6: a rules / settings save runs the engine again', () => {
  it('settings change and a channel rule save start a run; a remark does not; an unchanged setting does not', async () => {
    await seedStock(30);
    await seedPo('RR-A', 20, 2000, at(3));
    await run();
    await api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ changes: { tieOrderB2b: 'cancel_short,hold,transfer,appointment_change' } }).expect(200);
    expect(await waitForRun('settings')).toMatchObject({ status: 'done' });
    await api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ changes: { tieOrderB2b: 'cancel_short,hold,transfer,appointment_change' } }).expect(200);
    await api().post(`${V}/masters/sku-remarks`).set('Cookie', admin.cookie).send({ warehouse: 'MUM_WAREHOUSE2', pepCode: m.pepCode, remark: 'noted' }).expect(201);
    await api().post(`${V}/masters/channel-rules`).set('Cookie', admin.cookie).send({ channelId: m.channelId, poType: 'B2B', minFillPct: 50 }).expect(201);
    expect(await waitForRun('masters')).toMatchObject({ status: 'done' });
    const triggers = (await rows('SELECT trigger_source FROM opw_engine_runs ORDER BY id')).map((r) => r.trigger_source);
    expect(triggers).toEqual(['button', 'settings', 'masters']);
  });
});
