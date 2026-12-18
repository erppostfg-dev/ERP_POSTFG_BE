import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { covers } from '../helpers/routes';

covers(['GET /d2c-repunch/meta', 'GET /d2c-repunch/summary', 'GET /d2c-repunch/explorer', 'GET /d2c-repunch/order/:code']);

/*
 * D2C Repunching read pages (2026-12-17): access (D2C Logistics roles, admin / developer yes; other roles no), filters
 * (whitelist, '(none)', dates), validation, summary numbers, explorer paging + search, order lookup incl. history.
 */

const ord = (soc: string, doc: string, o: Record<string, unknown> = {}) => insert('d2c_repunch_orders', {
  sale_order_code: soc, display_order_code: doc, channel: 'MCAFFEINE_D2C', created_at: '2026-11-20 10:00:00', order_date: '2026-11-20 10:00:00',
  reason: 'Intransit_delay', requested_by: 'a@mcaffeine.com', suffix: 0, origin: 'sale_orders', source: 'pipeline', rp_status: 'Delivered',
  rp_courier_group: 'Delhivery', rp_awb: `AWB-${soc}`, orig_status: 'RTO', orig_so: `O-${doc}`, value: 500, ...o,
});

beforeEach(async () => {
  await resetDb();
  await ord('1001', '1001');
  await ord('1002_1', '1002', { suffix: 1, reason: null, requested_by: null, source: 'other', rp_status: 'RTO', rp_courier_group: 'Shadowfax', created_at: '2026-11-25 09:00:00' });
  await ord('1003', '1003', { channel: 'HYPHEN_D2C', rp_status: 'In Transit', created_at: '2026-12-02 12:00:00', rp_awb: null });
  await insert('d2c_repunch_tracking', { display_order_code: '1001', sale_order_code: 'O-1001', final_status: 'RTO', is_repunch: false });
  await insert('d2c_repunch_sheet_log', { display_order_code: '1001', reason: 'Intransit_delay', outcome: 'SUCCESS', raw_date: '19.11.2026' });
  await insert('d2c_repunch_log', { run_id: 'r1', display_order_code: '1004', requested_by: 'b@mcaffeine.com', outcome: 'SKIPPED_DELIVERED', requested_at: '2026-12-01 10:00:00' });
});
afterAll(closeDb);

describe('access', () => {
  it('D2C Logistics, Rapid, admin and developer read; others are refused', async () => {
    for (const role of ['d2c-logistics', 'd2c-logistics-rapid', 'admin', 'developer']) {
      const me = await loginAs(role);
      expect((await api().get('/api/v1/d2c-repunch/meta').set('Cookie', me.cookie)).status).toBe(200);
      expect((await api().get('/api/v1/d2c-repunch/summary').set('Cookie', me.cookie)).status).toBe(200);
      expect((await api().get('/api/v1/d2c-repunch/explorer').set('Cookie', me.cookie)).status).toBe(200);
    }
    for (const role of ['operations-manager', 'viewer']) {
      const me = await loginAs(role);
      for (const path of ['meta', 'summary', 'explorer', 'order/1001']) expect((await api().get(`/api/v1/d2c-repunch/${path}`).set('Cookie', me.cookie)).status).toBe(403);
    }
    expect((await api().get('/api/v1/d2c-repunch/meta')).status).toBe(401);
  });
});

describe('meta + summary', () => {
  it('meta: dropdowns, span, copy state (none yet)', async () => {
    const me = await loginAs('d2c-logistics');
    const { body } = await api().get('/api/v1/d2c-repunch/meta').set('Cookie', me.cookie);
    expect(body.data.span).toMatchObject({ min: '2026-11-20', max: '2026-12-02', rows: 3 });
    expect(body.data.options.channel).toEqual(['HYPHEN_D2C', 'MCAFFEINE_D2C']);
    expect(body.data.options.courier).toEqual(['Delhivery', 'Shadowfax']);
    expect(body.data.copy).toEqual({ lastRunAt: null, newestOrderDate: null, error: null, health: null });
  });

  it('summary: KPIs, delivered rate over settled, breakdowns; filters narrow it', async () => {
    const me = await loginAs('admin');
    const all = (await api().get('/api/v1/d2c-repunch/summary?grain=month').set('Cookie', me.cookie)).body.data;
    expect(all.kpi).toMatchObject({ repunches: 3, orders: 3, delivered: 1, rto: 1, moving: 1, settled: 2, deliveredRate: 0.5, resuffixed: 1, noAwb: 1, fromPipeline: 2, value: 1500 });
    expect(all.period).toEqual([{ bucket: '2026-11', n: 2, delivered: 1, rto: 1 }, { bucket: '2026-12', n: 1, delivered: 0, rto: 0 }]);
    expect(all.reason.find((r: { reason: string }) => r.reason === '(none)').n).toBe(1);
    expect(all.matrix).toEqual(expect.arrayContaining([{ orig: 'RTO', rp: 'Delivered', n: 1 }]));
    const one = (await api().get('/api/v1/d2c-repunch/summary?channel=HYPHEN_D2C').set('Cookie', me.cookie)).body.data;
    expect(one.kpi.repunches).toBe(1);
    const none = (await api().get('/api/v1/d2c-repunch/summary?reason=(none)').set('Cookie', me.cookie)).body.data;
    expect(none.kpi.repunches).toBe(1);
    const dated = (await api().get('/api/v1/d2c-repunch/summary?from=2026-11-21&to=2026-11-30').set('Cookie', me.cookie)).body.data;
    expect(dated.kpi.repunches).toBe(1);
  });

  it('delivered twice: avoidable (original delivered before the repunch) vs race vs no date, by month, with value', async () => {
    await ord('1010_1', '1010', { orig_status: 'Delivered', orig_delivered: '2026-11-18 09:00:00', created_at: '2026-11-20 10:00:00', value: 300 });
    await ord('1011_1', '1011', { orig_status: 'Delivered', orig_delivered: '2026-11-22 09:00:00', created_at: '2026-11-20 10:00:00', source: 'other' });
    await ord('1012_1', '1012', { orig_status: 'Delivered', orig_delivered: null });
    await ord('1013_1', '1013', { orig_status: 'Delivered', orig_delivered: '2026-11-01 09:00:00', rp_status: 'RTO' });
    const me = await loginAs('admin');
    // Its own filter set: the summary is kept per filter set until the next night copy, so an earlier test's answer
    // (same set, rows inserted after it) must not be reused.
    const t = (await api().get('/api/v1/d2c-repunch/summary?grain=month&from=2026-11-02').set('Cookie', me.cookie)).body.data.deliveredTwice;
    const by = Object.fromEntries(t.kinds.map((k: { kind: string; n: number }) => [k.kind, k]));
    expect(by.avoidable).toMatchObject({ n: 1, value: 300, pipeline: 1 });
    expect(by.race).toMatchObject({ n: 1, pipeline: 0 });
    expect(by.no_date).toMatchObject({ n: 1 });
    expect(t.avoidableByMonth).toEqual([{ bucket: '2026-11', n: 1 }]);
  });

  it('bad values are refused together', async () => {
    const me = await loginAs('admin');
    const r = await api().get('/api/v1/d2c-repunch/summary?grain=year&from=2026-13-01&suffix=7').set('Cookie', me.cookie);
    expect(r.status).toBe(400);
    expect(r.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['from', 'grain', 'suffix']);
    const rev = await api().get('/api/v1/d2c-repunch/summary?from=2026-12-01&to=2026-11-01').set('Cookie', me.cookie);
    expect(rev.status).toBe(400);
  });
});

describe('explorer + order lookup', () => {
  it('pages, sorts, searches (display / sale order code, AWB, original)', async () => {
    const me = await loginAs('d2c-logistics');
    const first = (await api().get('/api/v1/d2c-repunch/explorer?size=2').set('Cookie', me.cookie)).body.data;
    expect(first.total).toBe(3);
    expect(first.rows.map((r: { sale_order_code: string }) => r.sale_order_code)).toEqual(['1003', '1002_1']);
    const asc = (await api().get('/api/v1/d2c-repunch/explorer?sort=value&desc=false&page=2&size=2').set('Cookie', me.cookie)).body.data;
    expect(asc.rows).toHaveLength(1);
    expect((await api().get('/api/v1/d2c-repunch/explorer?search=AWB-1001').set('Cookie', me.cookie)).body.data.total).toBe(1);
    expect((await api().get('/api/v1/d2c-repunch/explorer?search=O-1002').set('Cookie', me.cookie)).body.data.total).toBe(1);
    expect((await api().get('/api/v1/d2c-repunch/explorer?search=%25').set('Cookie', me.cookie)).body.data.total).toBe(0);
    const bad = await api().get('/api/v1/d2c-repunch/explorer?sort=password&size=9999').set('Cookie', me.cookie);
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['size', 'sort']);
  });

  it('order lookup: repunches, shipments, sheet and console history; unknown = 404', async () => {
    const me = await loginAs('d2c-logistics');
    const one = (await api().get('/api/v1/d2c-repunch/order/1001').set('Cookie', me.cookie)).body.data;
    expect(one.repunches).toHaveLength(1);
    expect(one.shipments).toHaveLength(1);
    expect(one.sheet[0]).toMatchObject({ outcome: 'SUCCESS' });
    const onlyLog = (await api().get('/api/v1/d2c-repunch/order/1004').set('Cookie', me.cookie)).body.data;
    expect(onlyLog.attempts[0]).toMatchObject({ outcome: 'SKIPPED_DELIVERED' });
    const missing = await api().get('/api/v1/d2c-repunch/order/NOPE').set('Cookie', me.cookie);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('D2C_REPUNCH_ORDER_NOT_FOUND');
  });
});
