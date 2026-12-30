import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { BB, seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';

/*
 * Open PO Working step 1 (2026-12-02): masters (channel rules, warehouses, rate cities, lanes, pincode / city -> rate city,
 * SKU case pack) + settings.
 * Own new tables only; readers = viewers of /operations/po-working; writers = admin / developer always, else editor of
 * the page. Keys locked, every problem at once, conflict check, history per field, never deleted, bulk all or nothing.
 */
covers([
  'GET /po-working/settings', 'PUT /po-working/settings', 'GET /po-working/settings/history', 'GET /po-working/options',
  'GET /po-working/masters/:type', 'POST /po-working/masters/:type', 'PATCH /po-working/masters/:type/:id',
  'POST /po-working/masters/:type/:id/active', 'GET /po-working/masters/:type/:id/history',
  'POST /po-working/masters/:type/bulk/check', 'POST /po-working/masters/:type/bulk/apply',
]);

const V = '/api/v1/po-working';
let m: Masters;
let admin: TestLogin;
let manager: TestLogin;
let viewer: TestLogin;

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  admin = await loginAs('admin');
  // step 10: rules / masters / settings need the special permission po-working:rules (Roles tab)
  await insert('page_permissions', { role: 'operations-manager', page_slug: 'po-working:rules', access_level: 'editor' });
  manager = await loginAs('operations-manager');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

const get = (who: TestLogin, path: string) => api().get(`${V}${path}`).set('Cookie', who.cookie);
const send = (who: TestLogin, method: 'post' | 'put' | 'patch', path: string, body: unknown) => api()[method](`${V}${path}`).set('Cookie', who.cookie).send(body as object);

describe('access', () => {
  it('needs a login; viewers read but never write; a person with no access reads nothing', async () => {
    await api().get(`${V}/settings`).expect(401);
    await get(viewer, '/masters/channel-rules').expect(200);
    await send(viewer, 'post', '/masters/channel-rules', { channelId: BB.id }).expect(403);
    await send(viewer, 'put', '/settings', { changes: { transferDays: 3 } }).expect(403);
    const nobody = await loginAs(null);
    await get(nobody, '/settings').expect(403);
  });

  it('editor of the page (Operations Manager) and admin may write', async () => {
    await send(manager, 'post', '/masters/channel-rules', { channelId: BB.id, poType: 'B2B' }).expect(201);
    await send(admin, 'put', '/settings', { changes: { transferDays: 3 } }).expect(200);
  });
});

describe('channel rules', () => {
  it('lists every channel, with no rule = id null; add fills it, logged', async () => {
    let list = (await get(viewer, '/masters/channel-rules').expect(200)).body.data as { id: number | null; channelId: number; channel: string; masterChannelType: string }[];
    expect(list.find((r) => r.channelId === BB.id)).toMatchObject({ id: null, channel: BB.name, masterChannelType: 'B2B' });
    const id = (await send(admin, 'post', '/masters/channel-rules', { channelId: BB.id, poType: 'b2c', priority: 2, closingTatDays: '5', channelGroup: 'Quick-commerce', remark: 'from Excel' }).expect(201)).body.data.id as number;
    list = (await get(viewer, '/masters/channel-rules').expect(200)).body.data;
    expect(list.find((r) => r.channelId === BB.id)).toMatchObject({ id, poType: 'B2C', priority: 2, closingTatDays: 5, channelGroup: 'Quick-commerce', isActive: true });
    const [log] = await rows<{ action: string; remark: string; master: string }>('SELECT action, remark, master FROM opw_change_logs');
    expect(log).toMatchObject({ action: 'created', remark: 'from Excel', master: 'channel-rules' });
    // the masters team's channel_type is never touched
    expect((await rows<{ channel_type: string }>('SELECT channel_type FROM master_channels WHERE id = ?', [BB.id]))[0].channel_type).toBe('B2B');
  });

  it('every problem at once; a channel twice -> refused; unknown channel -> not found', async () => {
    const res = await send(admin, 'post', '/masters/channel-rules', { channelId: BB.id, poType: 'B2X', priority: 12, closingTatDays: -1 }).expect(400);
    expect((res.body.error.details as { field: string }[]).map((d) => d.field).sort()).toEqual(['closingTatDays', 'poType', 'priority']);
    await send(admin, 'post', '/masters/channel-rules', { channelId: BB.id }).expect(201);
    expect((await send(admin, 'post', '/masters/channel-rules', { channelId: BB.id }).expect(400)).body.error.details[0].code).toBe('FIELD_ALREADY_EXISTS');
    expect((await send(admin, 'post', '/masters/channel-rules', { channelId: 999999 }).expect(400)).body.error.details[0].code).toBe('FIELD_NOT_FOUND');
    await get(admin, '/masters/nope').expect(400);
  });

  it('edit: keys locked, conflict 409, one log row per changed field, history newest first', async () => {
    const id = (await send(admin, 'post', '/masters/channel-rules', { channelId: BB.id, poType: 'B2B', priority: 1 }).expect(201)).body.data.id as number;
    expect((await send(admin, 'patch', `/masters/channel-rules/${id}`, { changes: { channelId: 5 } }).expect(400)).body.error.details[0].code).toBe('FIELD_LOCKED');
    // someone else changed priority meanwhile
    await send(manager, 'patch', `/masters/channel-rules/${id}`, { changes: { priority: 3 } }).expect(200);
    const c = await send(admin, 'patch', `/masters/channel-rules/${id}`, { changes: { priority: 2 }, original: { priority: 1 } }).expect(409);
    expect(c.body.error.details[0]).toMatchObject({ field: 'priority', now: 3 });
    const ok = await send(admin, 'patch', `/masters/channel-rules/${id}`, { changes: { priority: 2, poType: 'B2B', closingTatDays: 6 }, original: { priority: 3 }, remark: 'planner call' }).expect(200);
    expect(ok.body.data.changed.sort()).toEqual(['closingTatDays', 'priority']);
    const hist = (await get(viewer, `/masters/channel-rules/${id}/history`).expect(200)).body.data as { action: string; field: string | null; oldValue: string | null; newValue: string | null }[];
    expect(hist.slice(0, 2).map((h) => h.field).sort()).toEqual(['Closing TAT (days)', 'Priority']);
    expect(hist.find((h) => h.field === 'Priority' && h.newValue === '2')).toMatchObject({ oldValue: '3' });
    expect(hist[hist.length - 1].action).toBe('created');
  });

  it('switch off / on: never deleted, logged; same state again = no change', async () => {
    const id = (await send(admin, 'post', '/masters/channel-rules', { channelId: BB.id }).expect(201)).body.data.id as number;
    expect((await send(admin, 'post', `/masters/channel-rules/${id}/active`, { active: false }).expect(200)).body.data.changed).toBe(true);
    expect((await send(admin, 'post', `/masters/channel-rules/${id}/active`, { active: false }).expect(200)).body.data.changed).toBe(false);
    expect(await count('opw_channel_rules')).toBe(1);
    await send(admin, 'post', `/masters/channel-rules/${id}/active`, { active: 'no' }).expect(400);
    await send(admin, 'post', '/masters/channel-rules/99999/active', { active: true }).expect(404);
  });
});

describe('warehouses, rate cities, lanes, pincodes, cities, SKU packs', () => {
  it('transfer days: from a MOTHER warehouse (code, exact case) to any warehouse, days 0-30 required, pair unique', async () => {
    await insert('master_facilities', { code: 'GGN_WAREHOUSE', name: 'Gurgaon', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
    await send(admin, 'post', '/masters/transfer-days', { fromWarehouse: 'GGN_WAREHOUSE', toWarehouse: m.facilityCode, days: 4 }).expect(201);
    expect((await get(viewer, '/masters/transfer-days').expect(200)).body.data[0]).toMatchObject({ fromWarehouse: 'GGN_WAREHOUSE', toWarehouse: m.facilityCode, days: 4 });
    await send(admin, 'post', '/masters/transfer-days', { fromWarehouse: 'GGN_WAREHOUSE', toWarehouse: m.facilityCode, days: 5 }).expect(400); // pair twice
    await send(admin, 'post', '/masters/transfer-days', { fromWarehouse: 'ggn_warehouse', toWarehouse: m.facilityCode, days: 2 }).expect(400); // not a mother (case)
    const res = await send(admin, 'post', '/masters/transfer-days', { fromWarehouse: 'GGN_WAREHOUSE', toWarehouse: 'GGN_WAREHOUSE', days: 31 }).expect(400);
    expect((res.body.error.details as { field: string }[]).map((d) => d.field)).toContain('days');
    await send(viewer, 'post', '/masters/transfer-days', { fromWarehouse: 'GGN_WAREHOUSE', toWarehouse: m.facilityCode, days: 1 }).expect(403);
  });

  it('warehouse by the facility id: packing capacity, buffer + putaway days (empty = not set)', async () => {
    await send(admin, 'post', '/masters/warehouses', { facilityId: m.facilityId, packingTables: 4, unitsPerTableDay: 450, bufferDays: 1 }).expect(201);
    expect((await get(viewer, '/masters/warehouses').expect(200)).body.data[0]).toMatchObject({ warehouse: m.facilityCode, packingTables: 4, unitsPerTableDay: 450, bufferDays: 1, putawayDays: null });
    const res = await send(admin, 'post', '/masters/warehouses', { facilityId: m.facilityId, bufferDays: 31, putawayDays: -1 }).expect(400);
    expect((res.body.error.details as { field: string }[]).map((d) => d.field)).toEqual(expect.arrayContaining(['bufferDays', 'putawayDays']));
  });

  it('channel rules step 4: minimum fill % 1-100, partial dispatch Yes / No (empty = not set)', async () => {
    const bad = await send(admin, 'post', '/masters/channel-rules', { channelId: BB.id, minFillPct: 0, partialAllowed: 'maybe' }).expect(400);
    expect((bad.body.error.details as { field: string }[]).map((d) => d.field).sort()).toEqual(['minFillPct', 'partialAllowed']);
    const id = (await send(admin, 'post', '/masters/channel-rules', { channelId: BB.id, minFillPct: 80, partialAllowed: 'No' }).expect(201)).body.data.id as number;
    const row = () => get(viewer, '/masters/channel-rules').expect(200).then((r) => (r.body.data as { id: number | null }[]).find((x) => x.id === id));
    expect(await row()).toMatchObject({ minFillPct: 80, partialAllowed: false });
    await send(admin, 'patch', `/masters/channel-rules/${id}`, { changes: { partialAllowed: 1 }, original: { partialAllowed: 0 } }).expect(200);
    expect(await row()).toMatchObject({ partialAllowed: true });
  });

  it('lane = warehouse + an existing rate city (any case, saved as spelt there), unique; empty mode = not used', async () => {
    expect((await send(admin, 'post', '/masters/lanes', { facilityId: m.facilityId, rateCity: 'Mumbai', ptlDays: 5 }).expect(400)).body.error.details[0])
      .toMatchObject({ field: 'rateCity', code: 'FIELD_NOT_FOUND' });
    await send(admin, 'post', '/masters/rate-cities', { rateCity: 'Mumbai' }).expect(201);
    await send(admin, 'post', '/masters/rate-cities', { rateCity: 'mumbai' }).expect(400);
    await send(admin, 'post', '/masters/lanes', { facilityId: m.facilityId, rateCity: 'MUMBAI', ptlDays: 5, ftlDays: 4, airDays: 2 }).expect(201);
    await send(admin, 'post', '/masters/lanes', { facilityId: m.facilityId, rateCity: 'mumbai' }).expect(400);
    const lanes = (await get(viewer, '/masters/lanes').expect(200)).body.data;
    expect(lanes).toEqual([expect.objectContaining({ warehouse: m.facilityCode, rateCity: 'Mumbai', ptlDays: 5, trainDays: null })]);
    expect((await get(viewer, '/masters/rate-cities').expect(200)).body.data[0]).toMatchObject({ rateCity: 'Mumbai', lanes: 1, pincodes: 0, cities: 0 });
    // a switched-off rate city cannot be picked any more
    const id = (await get(viewer, '/masters/rate-cities').expect(200)).body.data[0].id as number;
    await send(admin, 'post', `/masters/rate-cities/${id}/active`, { active: false }).expect(200);
    await send(admin, 'post', '/masters/pincodes', { pincode: '400002', rateCity: 'Mumbai' }).expect(400);
  });

  it('a location finds its rate city by pincode first, else by city; options count both and list the cities left', async () => {
    await send(admin, 'post', '/masters/rate-cities', { rateCity: 'Mumbai' }).expect(201);
    await send(admin, 'post', '/masters/rate-cities', { rateCity: 'Rest of West' }).expect(201);
    let opts = (await get(viewer, '/options').expect(200)).body.data as { citiesWithoutRateCity: { city: string; locations: number }[]; rateCities: string[]; coverage: Record<string, number> };
    expect(opts.rateCities).toEqual(['Mumbai', 'Rest of West']);
    expect(opts.citiesWithoutRateCity).toEqual([{ city: 'Mumbai', locations: 1 }]);
    expect(opts.coverage).toEqual({ byPincode: 0, byCity: 0, none: 1 });
    await send(admin, 'post', '/masters/cities', { city: 'Mumbai' }).expect(400);
    await send(admin, 'post', '/masters/cities', { city: 'Mumbai', rateCity: 'rest of west' }).expect(201);
    opts = (await get(viewer, '/options').expect(200)).body.data;
    expect(opts.coverage).toEqual({ byPincode: 0, byCity: 1, none: 0 });
    expect(opts.citiesWithoutRateCity).toEqual([]);
    await send(admin, 'post', '/masters/pincodes', { pincode: '40001', rateCity: 'Mumbai' }).expect(400);
    await send(admin, 'post', '/masters/pincodes', { pincode: '400001', rateCity: 'Mumbai' }).expect(201);
    opts = (await get(viewer, '/options').expect(200)).body.data;
    expect(opts.coverage).toEqual({ byPincode: 1, byCity: 0, none: 0 });
    expect((await get(viewer, '/masters/pincodes').expect(200)).body.data[0]).toMatchObject({ pincode: '400001', rateCity: 'Mumbai', locations: 1 });
    expect((await get(viewer, '/masters/cities').expect(200)).body.data[0]).toMatchObject({ city: 'Mumbai', rateCity: 'Rest of West', locations: 1 });
  });

  it('edit a pincode: rate city checked against the master', async () => {
    await send(admin, 'post', '/masters/rate-cities', { rateCity: 'Mumbai' }).expect(201);
    const id = (await send(admin, 'post', '/masters/pincodes', { pincode: '400001', rateCity: 'Mumbai' }).expect(201)).body.data.id as number;
    expect((await send(admin, 'patch', `/masters/pincodes/${id}`, { changes: { rateCity: 'Pune' } }).expect(400)).body.error.details[0].code).toBe('FIELD_NOT_FOUND');
  });

  it('SKU pack by the SKU id; master_skus untouched', async () => {
    await send(admin, 'post', '/masters/sku-packs', { skuId: String(m.pepSkuId), casePack: 48 }).expect(201);
    expect((await get(viewer, '/masters/sku-packs').expect(200)).body.data[0]).toMatchObject({ pepCode: m.pepCode, casePack: 48 });
    await send(admin, 'post', '/masters/sku-packs', { skuId: String(m.pepSkuId), casePack: 0 }).expect(400);
  });
});

describe('bulk upload', () => {
  it('check saves nothing; apply adds new keys and fills only non-empty cells; any bad row = nothing saved', async () => {
    await insert('master_channels', { id: 1, slug: 'blinkit', display_name: 'Blinkit', db_aliases: ['Blinkit'], has_processor: 1, is_active: 1, channel_type: 'B2B' });
    await send(admin, 'post', '/masters/channel-rules', { channelId: BB.id, poType: 'B2B', priority: 1, closingTatDays: 2 }).expect(201);
    const rowsIn = [
      { channel: 'bigbasket', priority: '', closingTatDays: '3' },
      { channel: 'Blinkit', poType: 'B2B', closingTatDays: '2', channelGroup: 'Quick-commerce' },
    ];
    const check = (await send(manager, 'post', '/masters/channel-rules/bulk/check', { rows: rowsIn }).expect(200)).body.data;
    expect(check.counts).toEqual({ new: 1, update: 1, unchanged: 0, error: 0 });
    expect(await count('opw_channel_rules')).toBe(1);

    const bad = [...rowsIn, { channel: 'Nowhere', poType: 'B2B' }, { channel: 'Blinkit', poType: 'B2C' }];
    const r = await send(manager, 'post', '/masters/channel-rules/bulk/apply', { rows: bad }).expect(422);
    expect((r.body.error.details as { row: number }[]).map((d) => d.row)).toEqual([4, 5]);
    expect(await count('opw_channel_rules')).toBe(1);

    const ok = (await send(manager, 'post', '/masters/channel-rules/bulk/apply', { rows: rowsIn, remark: 'Excel load' }).expect(200)).body.data;
    expect(ok.counts).toMatchObject({ new: 1, update: 1 });
    const saved = await rows<{ channel_id: number; priority: number | null; closing_tat_days: number }>('SELECT channel_id, priority, closing_tat_days FROM opw_channel_rules ORDER BY channel_id');
    expect(saved).toEqual([{ channel_id: 1, priority: null, closing_tat_days: 2 }, { channel_id: BB.id, priority: 1, closing_tat_days: 3 }]);
    expect(await count('opw_change_logs', "source = 'bulk_upload' AND remark = 'Excel load'")).toBe(2);
  });

  it('lanes by warehouse CODE (exact case) + rate city name (any case)', async () => {
    await send(admin, 'post', '/masters/rate-cities', { rateCity: 'Mumbai' }).expect(201);
    const res = (await send(admin, 'post', '/masters/lanes/bulk/check', { rows: [
      { warehouse: m.facilityCode.toLowerCase(), rateCity: 'Mumbai' }, { warehouse: m.facilityCode, rateCity: 'Mars' }, { warehouse: m.facilityCode, rateCity: 'mumbai', ptlDays: '4' },
    ] }).expect(200)).body.data;
    expect(res.rows.slice(0, 2).map((x: { problems: { field: string }[] }) => x.problems[0].field)).toEqual(['warehouse', 'rateCity']);
    expect(res.rows[2].status).toBe('new');
  });

  it('pincodes: unknown rate city / bad pincode = problems', async () => {
    const res = (await send(admin, 'post', '/masters/pincodes/bulk/check', { rows: [{ pincode: '400001', rateCity: 'Pune' }, { pincode: '4000', rateCity: 'Pune' }] }).expect(200)).body.data;
    expect(res.counts.error).toBe(2);
  });

  it('refuses no rows / too many rows', async () => {
    await send(admin, 'post', '/masters/cities/bulk/check', { rows: [] }).expect(400);
    await send(admin, 'post', '/masters/cities/bulk/check', { rows: Array.from({ length: 5001 }, () => ({ city: 'x', rateCity: 'Mumbai' })) }).expect(400);
  });
});

describe('settings', () => {
  it('defaults with nothing stored; save checks every value; history', async () => {
    const s = (await get(viewer, '/settings').expect(200)).body.data;
    expect(s.settings).toEqual({
      b2bMinShelfMonths: 18, b2cReplenishDays: 15, replenishDaysMwhToCwh: 35, replenishDaysMarketplace: 45, recallCostPerUnit: 6, transferDays: 2, ftlMinKg: 400, dailyRunTime: '08:00',
      holdMinSavePct: 5, holdMinSaveValue: 20_000, deliveryTargetDays: 10,
      tieOrderB2b: 'hold,transfer,appointment_change,cancel_short', tieOrderB2c: 'cancel_short,hold,transfer,appointment_change',
      overrideReasons: 'Stock expected sooner;Channel relationship;Data incorrect;Other',
    });
    const bad = await send(admin, 'put', '/settings', { changes: { b2bMinShelfMonths: 18.5, dailyRunTime: '25:00', nope: 1, tieOrderB2b: 'hold,hold,transfer,cancel_short' } }).expect(400);
    expect((bad.body.error.details as { field: string }[]).map((d) => d.field).sort()).toEqual(['b2bMinShelfMonths', 'dailyRunTime', 'nope', 'tieOrderB2b']);
    const ok = (await send(admin, 'put', '/settings', { changes: { b2bMinShelfMonths: 12, dailyRunTime: '07:30', transferDays: 2, tieOrderB2c: ' Hold, cancel_short,transfer ,appointment_change' }, remark: 'planning' }).expect(200)).body.data;
    expect(ok.changed.sort()).toEqual(['b2bMinShelfMonths', 'dailyRunTime', 'tieOrderB2c']);
    expect(ok.settings.tieOrderB2c).toBe('hold,cancel_short,transfer,appointment_change');
    expect((await get(viewer, '/settings').expect(200)).body.data.settings).toMatchObject({ b2bMinShelfMonths: 12, dailyRunTime: '07:30', b2cReplenishDays: 15 });
    const hist = (await get(viewer, '/settings/history').expect(200)).body.data as { field: string; oldValue: string; newValue: string; remark: string }[];
    expect(hist).toHaveLength(3); // B2B shelf life, run time, B2C tie order
    expect(hist.find((h) => h.field.startsWith('B2B'))).toMatchObject({ oldValue: '18', newValue: '12', remark: 'planning' });
  });
});
