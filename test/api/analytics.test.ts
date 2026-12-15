import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ANALYTICS_NIGHT } from '../../src/constants';
import { readNightInsights, runNightIfDue, runNightInsights } from '../../src/modules/analytics/night';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, db, resetDb } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo } from '../helpers/po-flow';
import { covers } from '../helpers/routes';

/*
 * Operations Analytics (2026-12-15): POs received (channel / SKU / PO views + options), PO lists by how they reached
 * Uniware, bulk orders, Insights (3 parts) and the Deep dive (night job, stored once a night, read as stored). All read
 * only, page /operations/analytics viewer.
 */
covers([
  'GET /analytics/po-received', 'GET /analytics/po-received/options', 'GET /analytics/po-list', 'GET /analytics/bulk-orders',
  'GET /analytics/insights', 'GET /analytics/insights/night',
]);

const V = '/api/v1/analytics';
const OCT = 'from=2026-10-01&to=2026-10-31';
let m: Masters;
let viewer: TestLogin;

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

const get = (path: string) => api().get(`${V}${path}`).set('Cookie', viewer.cookie);
const twoPos = async () => {
  await runPo(bigBasketPo(m, { po_number: 'IRA90000001', po_date: '2026-10-26' }));
  await runPo(bigBasketPo(m, { po_number: 'IRA90000002', po_date: '2026-10-27' }));
};

describe('Operations Analytics', () => {
  it('401 without login, 403 without the page, 200 for a page viewer on every endpoint', async () => {
    const paths = ['/po-received', '/po-received/options', '/po-list', '/bulk-orders', '/insights?part=growth', '/insights/night'];
    const none = await loginAs(null);
    for (const p of paths) {
      expect((await api().get(`${V}${p}`)).status).toBe(401);
      expect((await api().get(`${V}${p}`).set('Cookie', none.cookie)).status).toBe(403);
      expect((await get(p)).status).toBe(200);
    }
  });

  it('bad filters = 400 naming the field', async () => {
    const field = async (q: string) => ((await get(q).expect(400)).body as { error: { details: { field: string }[] } }).error.details.map((d) => d.field);
    expect(await field('/po-received?from=2026-13-40')).toContain('from');
    expect(await field('/po-received?from=2026-10-31&to=2026-10-01')).toContain('from');
    expect(await field('/po-received?from=2024-01-01&to=2026-10-01')).toContain('from');
    expect(await field('/po-received?view=weird')).toContain('view');
    expect(await field('/po-received?view=po')).toContain('view');
    expect(await field('/po-received?poGroup=Nope')).toContain('poGroup');
    expect(await field('/po-list?how=Nope')).toContain('how');
    expect(await field('/bulk-orders?type=nope')).toContain('type');
    expect(await field('/bulk-orders?id=0')).toContain('id');
    expect(await field('/insights?part=nope')).toContain('part');
  });

  it('POs received: channel / SKU / PO views count saved POs; Inactive copies are left out; options list the channel', async () => {
    await twoPos();
    const ch = (await get(`/po-received?${OCT}`).expect(200)).body.data as { totals: { pos: number; qty: number }; rows: { channel: string; pos: number }[] };
    expect(ch.totals.pos).toBe(2);
    expect(ch.rows).toEqual([expect.objectContaining({ channel: 'BigBasket', pos: 2 })]);
    const sku = (await get(`/po-received?${OCT}&view=sku`).expect(200)).body.data as { rows: { skuCode: string }[] };
    expect(sku.rows.length).toBeGreaterThan(0);
    const po = (await get(`/po-received?${OCT}&view=po&channel=BigBasket`).expect(200)).body.data as { rows: unknown[] };
    expect(po.rows).toHaveLength(2);
    expect((await get(`/po-received?from=2026-11-01&to=2026-11-30`).expect(200)).body.data.totals.pos).toBe(0);

    await (await db()).query("UPDATE master_purchase_orders SET statusActive = 'Inactive' WHERE poNumber = 'IRA90000002'");
    // a new period (the same filters would come from the 60 s answer cache)
    expect((await get(`/po-received?from=2026-10-02&to=2026-10-31&channel=BigBasket&view=po`).expect(200)).body.data.rows).toHaveLength(1);
    expect(JSON.stringify((await get('/po-received/options').expect(200)).body.data)).toContain('BigBasket');
  });

  it('PO list counts how POs reached Uniware; bulk orders answer empty totals; insights parts answer', async () => {
    await twoPos();
    const list = (await get(`/po-list?${OCT}`).expect(200)).body.data as { rows: unknown[]; byHow: { pos: number }[] };
    expect(list.rows).toHaveLength(2);
    expect(list.byHow.reduce((s, h) => s + h.pos, 0)).toBe(2);
    expect((await get(`/bulk-orders?${OCT}`).expect(200)).body.data.orders).toEqual([]);
    const growth = (await get(`/insights?${OCT}&part=growth`).expect(200)).body.data as { monthly: { month: string; pos: number }[] };
    expect(growth.monthly.find((x) => x.month === '2026-10')?.pos).toBe(2);
    expect((await get(`/insights?${OCT}&part=risk`).expect(200)).body.data).toBeTruthy();
    expect((await get(`/insights?${OCT}&part=speed`).expect(200)).body.data).toBeTruthy();
  });

  it('Deep dive: nothing before the first night; a run saves it and the page reads the new one; runs once per IST night window', async () => {
    expect((await get('/insights/night').expect(200)).body.data).toMatchObject({ data: null });
    await twoPos();
    const saved = await runNightInsights('2026-10-31');
    expect(saved?.groups).toEqual([expect.objectContaining({ group: 'Channel', pos: 2 })]);
    expect(saved?.open.pos).toBe(2);
    const read = (await get('/insights/night').expect(200)).body.data as { data: { asOf: string; groups: unknown[] } };
    expect(read.data.asOf).toBe('2026-10-31');

    // 01:00 IST = too early; 02:30 IST = runs and marks the day; again the same night = not twice
    expect(await runNightIfDue(new Date('2026-11-01T19:30:00Z'))).toBeNull();
    expect((await runNightIfDue(new Date('2026-11-01T21:00:00Z')))?.asOf).toBe('2026-11-01');
    expect(await runNightIfDue(new Date('2026-11-01T22:00:00Z'))).toBeNull();
    expect((await readNightInsights()).lastDate).toBe('2026-11-02');
    expect(ANALYTICS_NIGHT.START_IST.HOUR).toBe(2);
  });
});
