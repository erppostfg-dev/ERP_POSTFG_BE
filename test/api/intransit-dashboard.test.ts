import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { istToday } from '../../src/modules/intransit/input-store';
import { forgetBrands } from '../../src/modules/intransit/dashboard/brands';
import { api, loginAs } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { covers } from '../helpers/routes';

/*
 * The in-transit Dashboard (2026-12-13, plan v2): GET /intransit/dashboard/trend, /day and /brands for a viewer of
 * In-transit Stock. Nothing new is stored on a build: the totals are the builds' stored WH table / channel table; the
 * final build of a day = the highest succeeded, not deleted id (this test machine keeps the disk store: prod builds).
 */
covers(['GET /intransit/dashboard/trend', 'GET /intransit/dashboard/day', 'GET /intransit/dashboard/brands']);

const P = '/api/v1/intransit/dashboard';
const DAY_MS = 86_400_000;
const daysAgo = (n: number): string => new Date(Date.parse(`${istToday()}T00:00:00Z`) - n * DAY_MS).toISOString().slice(0, 10);
const wh = (units: number) => [{ wh: 'DarkStore', units, gmv: units * 10, cogs: units * 2, cogsSplit: 1 }];
const channel = { channel: 'Zepto', sohUnits: 10, intransitUnits: 16, statusUnits: { 'Unallocated (Uniware)': 5, Working: 2, 'Working Hold': 1, RTS: 3, Dispatched: 4, 'Manual Check': 6 },
  totalIntransitUnits: 9, manualCheckPos: 1, openPoUnits: 5, units: 31, gmv: 3100, cogs: 620, cogsSplit: 1, unpricedUnits: 0, layout: 2 };

const run = (kind: string, asOf: string, more: Record<string, unknown> = {}) => insert('intransit_runs', {
  kind, status: 'succeeded', as_of: asOf, options: { folder: `f-${asOf}` }, created_at: new Date(), finished_at: new Date(), ...more,
});

beforeEach(async () => {
  await resetDb();
  forgetBrands();
});
afterAll(closeDb);

describe('in-transit dashboard', () => {
  it('viewers of In-transit Stock only', async () => {
    for (const path of ['/trend', '/day', '/brands']) await api().get(`${P}${path}`).expect(401);
    const none = await loginAs(null);
    expect((await api().get(`${P}/trend`).set('Cookie', none.cookie)).status).toBe(403);
  });

  it('trend: ?days= 1..90, else 400 on days', async () => {
    const admin = await loginAs('admin');
    for (const bad of ['0', '91', 'x', '2.5']) {
      const r = await api().get(`${P}/trend?days=${bad}`).set('Cookie', admin.cookie).expect(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
      expect(r.body.error.details[0].field).toBe('days');
    }
    const r = await api().get(`${P}/trend?days=3`).set('Cookie', admin.cookie).expect(200);
    expect(r.headers['cache-control']).toBe('private, no-store');
    expect(r.body.data.days.map((d: { day: string }) => d.day)).toEqual([daysAgo(2), daysAgo(1), daysAgo(0)]);
  });

  it('trend: the final build per day (deleted / failed never), gaps null, B2B flow', async () => {
    const admin = await loginAs('admin');
    await run('report', daysAgo(1), { result: { whSummary: wh(5) }, sheet_rows: { Missing_Items_Report: 2 } });
    const final = await run('report', daysAgo(1), { result: { whSummary: wh(7), whSummaryUnsynced: wh(1) }, sheet_rows: {} });
    await run('report', daysAgo(1), { options: { folder: 'x', deletedAt: new Date().toISOString() }, result: { whSummary: wh(99) } });
    await run('report', daysAgo(1), { status: 'failed', result: { whSummary: wh(98) } });
    const qc = await run('qc_report', daysAgo(0), { summary: [channel], sheet_rows: { PO_Not_Found_in_Export_B2B: 3 } });
    const d = (await api().get(`${P}/trend?days=3`).set('Cookie', admin.cookie).expect(200)).body.data;
    const [two, one, today] = d.days;
    expect(two).toEqual({ day: daysAgo(2), b2c: null, b2b: null });
    expect(one.b2c).toMatchObject({ runId: String(final), units: 7, gmv: 70, cogs: 14, unsyncedUnits: 1, issues: {} });
    expect(today.b2b).toMatchObject({ runId: String(qc), units: 31, soh: 10, totalIntransit: 9, issues: { PO_Not_Found_in_Export_B2B: 3 } });
    expect(today.b2b.flow).toMatchObject({ Dispatched: 4, 'Unallocated (Uniware)': 5 });
  });

  it('day: the newest final build on or before the day, said when it is not the day', async () => {
    const admin = await loginAs('admin');
    const b2c = await run('report', daysAgo(2), {
      summary: [{ 'Final Status': 'Intransit', 'Total Units': 5 }], result: { whSummary: wh(4), warnings: ['w'], inputsUsed: { earlier: [{ name: 'FK_SOH.csv', date: daysAgo(3) }] }, fetched: [{ source: 'amazon', error: 'down' }] },
    });
    const d = (await api().get(`${P}/day?date=${daysAgo(0)}`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(d.requested).toBe(daysAgo(0));
    expect(d.b2c).toMatchObject({ shown: { day: daysAgo(2), runId: String(b2c) }, latestMissing: true, whSummary: wh(4), warnings: ['w'], fetchedErrors: [{ source: 'amazon', error: 'down' }] });
    expect(d.b2b).toMatchObject({ shown: null, latestMissing: true, channels: [], files: [] });
    await api().get(`${P}/day?date=2026-13-01`).set('Cookie', admin.cookie).expect(400);
  });

  it('brands: CSV with ETag; If-None-Match -> 304', async () => {
    const admin = await loginAs('admin');
    await insert('master_skus', { pep_code: 'HYP_DASH1', product_name: 'x', brand_name: 'HYPHEN', product_type: 'Main Unit', mrp: 1, gst_tax_type: '18', is_active: 1, created_at: new Date(), updated_at: new Date() });
    await insert('master_skus', { pep_code: 'MCAF_DASH2', product_name: 'y', brand_name: '0', product_type: 'Main Unit', mrp: 1, gst_tax_type: '18', is_active: 1, created_at: new Date(), updated_at: new Date() });
    const r = await api().get(`${P}/brands`).set('Cookie', admin.cookie).expect(200);
    expect(r.text).toContain('SKU Code,Brand,Brand from\n');
    expect(r.text).toContain('hyp_dash1,Hyphen,master\n');
    expect(r.text).toContain('mcaf_dash2,mCaffeine,code\n');
    const etag = String(r.headers.etag);
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    await api().get(`${P}/brands`).set('Cookie', admin.cookie).set('If-None-Match', etag).expect(304);
  });
});
