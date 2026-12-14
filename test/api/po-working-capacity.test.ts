import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working step 8 (2026-12-07): table capacity = units to pack per channel group per day from the engine's newest
 * run (pack day; overdue -> today; full tables move a PO later), status rows, open PO count, capacity + utilisation from
 * Masters & settings > Warehouses (not set = listed, no utilisation), Allocated in Uniware + putaway pending columns, the
 * POs behind a cell. Read only. Dates relative to today (no time bomb).
 */
covers(['GET /po-working/capacity', 'GET /po-working/capacity/pos']);

const V = '/api/v1/po-working';
const WH = 'MUM_WAREHOUSE2';
const today = istToday();
const at = (n: number) => addDays(today, n);
let m: Masters;
let admin: TestLogin;
let viewer: TestLogin;
let mother: number;

const seedPo = async (poNumber: string, qty: number, deadline: string, sku = m.pepCode) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: WH, facilityId: mother, locationId: m.locationId, poDate: at(-3), labelsLink: deadline,
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel',
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: sku, qty, poValue: qty * 100, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const run = async () => (await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200)).body.data as { runId: number };
const grid = async (q = '') => (await api().get(`${V}/capacity${q}`).set('Cookie', viewer.cookie).expect(200)).body.data;
const cell = async (q: string) => (await api().get(`${V}/capacity/pos?${q}`).set('Cookie', viewer.cookie).expect(200)).body.data;

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  mother = await insert('master_facilities', { code: WH, name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('table capacity', () => {
  it('access; no run yet = empty grid; capacity not set; bad warehouse / column = 400', async () => {
    await api().get(`${V}/capacity`).expect(401);
    await api().get(`${V}/capacity`).set('Cookie', (await loginAs(null)).cookie).expect(403);
    const d = await grid();
    expect(d).toMatchObject({ today, warehouse: 'all', run: null, groups: [], warnPct: 80, fullPct: 100 });
    expect(d.days).toEqual([0, 1, 2, 3, 4, 5, 6].map(at));
    expect(d.columns.slice(7)).toEqual(['later', 'no_clarity', 'allocated', 'packed', 'putaway']);
    expect(d.capacity).toEqual({ units: null, tables: null, unitsPerTable: null, notSet: [WH] });
    expect(d.warehouses).toEqual([{ code: WH, tables: null, unitsPerTable: null, capacity: null }]);
    await api().get(`${V}/capacity?warehouse=NOPE`).set('Cookie', viewer.cookie).expect(400);
    await api().get(`${V}/capacity/pos?col=zzz`).set('Cookie', viewer.cookie).expect(400);
    expect((await cell(`col=${today}`)).pos).toEqual([]);
  });

  it('pack days by the engine (full tables move POs later), groups, status rows, utilisation, extra columns, cell POs, nothing written', async () => {
    await insert('opw_warehouses', { facility_id: mother, packing_tables: 1, units_per_table_day: 25, buffer_days: 0, putaway_days: 0 });
    await insert('opw_channel_rules', { channel_id: m.channelId, po_type: 'B2B', priority: 1, closing_tat_days: 7, min_fill_pct: 0, partial_allowed: 1, channel_group: 'Quick-commerce' });
    const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    await insert('opw_stock_batches', { load_id: load, facility_code: WH, sku_code: m.pepCode, expiry_date: null, kind: 'usable', qty: 60, blocked_qty: 0 });
    // putaway pending of another SKU (stays out of these POs' plans): its own column
    await insert('opw_stock_skus', { load_id: load, facility_code: WH, sku_code: 'PUT-ONLY', putaway_pending: 12 });
    const a = await seedPo('CAP-A', 20, at(3)); // today (20 of 25)
    const b = await seedPo('CAP-B', 20, at(5)); // today full -> tomorrow
    const c = await seedPo('CAP-C', 10, at(9)); // today + tomorrow full -> day 2
    const d = await seedPo('CAP-D', 30, at(12)); // gets the last 10 of the shelf -> partial, 20 unsolved
    const f = await seedPo('CAP-F', 7, at(4), 'NO-STOCK-SKU'); // nothing anywhere -> no clarity
    // a PO Uniware has fully allocated (done for the engine): allocated column only
    const g = await seedPo('CAP-G', 8, at(6));
    await insert('opw_so_lines', { load_id: load, sale_order_code: 'SO-G', po_number: 'CAP-G', sku_code: m.pepCode, facility_code: WH, status: 'PROCESSING', total_qty: 8, allocated_qty: 8 });
    await run();
    const before = { runs: await count('opw_engine_runs'), pos: await count('opw_engine_pos'), finals: await count('opw_final_actions'), lines: await count('details_purchase_orders') };

    const x = await grid();
    expect(x.capacity).toEqual({ units: 25, tables: 1, unitsPerTable: 25, notSet: [] });
    expect(x.totals).toMatchObject({ [at(0)]: 20, [at(1)]: 20, [at(2)]: 20, no_clarity: 7, allocated: 8, putaway: 12 });
    expect(x.openPos).toEqual({ [at(0)]: 1, [at(1)]: 1, [at(2)]: 2, no_clarity: 1 });
    expect(x.status.planned).toEqual({ [at(0)]: 20, [at(1)]: 20, [at(2)]: 10 });
    expect(x.status.partial).toEqual({ [at(2)]: 10 });
    expect(x.status.unsolved).toEqual({ [at(2)]: 20, no_clarity: 7 });
    expect(x.groups.map((r: { name: string }) => r.name)).toEqual(['Quick-commerce', 'Stock putaway']);
    expect(x.groups[0].cells).toMatchObject({ [at(0)]: 20, allocated: 8, no_clarity: 7 });
    expect(x.perDay.slice(0, 3).map((p: { utilisationPct: number }) => p.utilisationPct)).toEqual([80, 80, 80]);
    expect(x.perDay[3]).toMatchObject({ day: at(3), units: 0, capacity: 25, utilisationPct: 0 });
    expect(await grid(`?warehouse=${WH}`)).toMatchObject({ warehouse: WH, totals: x.totals });

    // the POs behind a cell, in the engine's order; group filter
    expect((await cell(`col=${at(2)}`)).pos.map((p: { uid: number }) => p.uid)).toEqual([c, d]);
    const dd = (await cell(`col=${at(2)}&group=Quick-commerce&warehouse=${WH}`)).pos[1];
    expect(dd).toMatchObject({ uid: d, poNumber: 'CAP-D', packDay: at(2), units: 10, status: 'partial', short: 20 });
    expect((await cell(`col=${today}`)).pos.map((p: { uid: number }) => p.uid)).toEqual([a]);
    expect((await cell(`col=${at(1)}`)).pos.map((p: { uid: number }) => p.uid)).toEqual([b]);
    expect((await cell('col=no_clarity')).pos).toMatchObject([{ uid: f, units: 7, status: null, short: 7 }]);
    expect((await cell('col=allocated')).pos).toMatchObject([{ uid: g, units: 8 }]);
    expect((await cell(`col=${at(2)}&group=Others`)).pos).toEqual([]);

    // read only
    expect({ runs: await count('opw_engine_runs'), pos: await count('opw_engine_pos'), finals: await count('opw_final_actions'), lines: await count('details_purchase_orders') }).toEqual(before);
  });

  it('a channel with no group = Others; capacity of the warehouses set only', async () => {
    await insert('opw_channel_rules', { channel_id: m.channelId, po_type: 'B2B', priority: 1, closing_tat_days: 7 });
    const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    await insert('opw_stock_batches', { load_id: load, facility_code: WH, sku_code: m.pepCode, expiry_date: null, kind: 'usable', qty: 50, blocked_qty: 0 });
    await seedPo('CAP-O', 15, at(4));
    await run();
    const x = await grid();
    expect(x.groups).toEqual([{ name: 'Others', cells: { [today]: 15 }, total: 15 }]);
    expect(x.capacity.notSet).toEqual([WH]);
    expect(x.perDay[0]).toMatchObject({ units: 15, capacity: null, utilisationPct: null });
  });
});
