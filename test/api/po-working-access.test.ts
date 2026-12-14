import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working step 10 (2026-12-07): who may do what.
 *   no access          -> nothing (403)
 *   viewer of the page -> reads only
 *   editor of the page -> final actions, Refresh, stock refresh, virtual stock, SKU remarks; NOT rules / masters / settings
 *   + "Open PO Working: rules & masters" (po-working:rules, Roles tab) -> rules, masters, settings, bulk uploads
 *   admin / developer  -> everything
 * The permission alone (no page access) does not open the page's reads.
 */

const V = '/api/v1/po-working';
const PAGE_SLUG = '/operations/po-working';
const RULES = 'po-working:rules';
const WH = 'MUM_WAREHOUSE2';
let m: Masters;

const grant = (role: string, slug: string, level: string) => insert('page_permissions', { role, page_slug: slug, access_level: level });
const dmy = (iso: string) => iso.split('-').reverse().join('-');

let nobody: TestLogin;
let viewer: TestLogin;
let editor: TestLogin;
let rulesOnly: TestLogin;
let editorRules: TestLogin;
let admin: TestLogin;

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  await insert('master_facilities', { code: WH, name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  // own test roles, so the defaults of the real roles never decide the answer
  await grant('t-opw-viewer', PAGE_SLUG, 'viewer');
  await grant('t-opw-editor', PAGE_SLUG, 'editor');
  await grant('t-opw-rules-only', RULES, 'editor');
  await grant('t-opw-editor-rules', PAGE_SLUG, 'editor');
  await grant('t-opw-editor-rules', RULES, 'editor');
  nobody = await loginAs(null);
  viewer = await loginAs('t-opw-viewer');
  editor = await loginAs('t-opw-editor');
  rulesOnly = await loginAs('t-opw-rules-only');
  editorRules = await loginAs('t-opw-editor-rules');
  admin = await loginAs('admin');
});
afterAll(closeDb);

const as = (who: TestLogin) => ({
  get: (p: string) => api().get(`${V}${p}`).set('Cookie', who.cookie),
  post: (p: string, b: object = {}) => api().post(`${V}${p}`).set('Cookie', who.cookie).send(b),
  put: (p: string, b: object) => api().put(`${V}${p}`).set('Cookie', who.cookie).send(b),
});
const rule = () => ({ channelId: m.channelId, poType: 'B2B' });
const settings = (n: number) => ({ changes: { transferDays: n } });
const virtual = () => ({ warehouse: WH, pepCode: m.pepCode, qty: 5, receivedBy: dmy(addDays(istToday(), 3)) });

describe('Open PO Working access levels', () => {
  it('no access reads nothing; a viewer reads every tab but writes nothing', async () => {
    for (const p of ['/settings', '/open-pos', '/capacity', '/sku-short', '/masters/channel-rules']) {
      await as(nobody).get(p).expect(403);
      await as(viewer).get(p).expect(200);
    }
    await as(viewer).post('/masters/channel-rules', rule()).expect(403);
    await as(viewer).put('/settings', settings(3)).expect(403);
    await as(viewer).post('/masters/virtual-stock', virtual()).expect(403);
    await as(viewer).post('/final-actions/accept', { uids: [1] }).expect(403);
    await as(viewer).post('/engine/run').expect(403);
    await as(viewer).post('/stock/refresh').expect(403);
  });

  it('an editor works the POs (virtual stock, remarks, final actions, Refresh) but cannot change rules, masters or settings', async () => {
    await as(editor).post('/masters/virtual-stock', virtual()).expect(201);
    await as(editor).post('/masters/sku-remarks', { warehouse: WH, pepCode: m.pepCode, remark: 'vendor late' }).expect(201);
    // passes the access check (409 / 404 / 400 come after it, never 403)
    expect((await as(editor).post('/engine/run')).status).not.toBe(403);
    expect((await as(editor).post('/stock/refresh')).status).not.toBe(403);
    expect((await as(editor).post('/final-actions/accept', { uids: [] })).status).not.toBe(403);

    const before = await count('opw_channel_rules');
    const refused = await as(editor).post('/masters/channel-rules', rule()).expect(403);
    expect(refused.body.error.code).toBe('OPW_RULES_NOT_ALLOWED');
    await as(editor).put('/settings', settings(3)).expect(403);
    await as(editor).post('/masters/warehouses/bulk/check', { rows: [] }).expect(403);
    await as(editor).post('/masters/nope', {}).expect(403); // an unknown type is never a planner master
    expect(await count('opw_channel_rules')).toBe(before);
  });

  it('rules & masters: with page editor = everything; the permission alone does not open the page', async () => {
    await as(editorRules).post('/masters/channel-rules', rule()).expect(201);
    await as(editorRules).put('/settings', settings(4)).expect(200);
    await as(editorRules).post('/masters/virtual-stock', virtual()).expect(201);

    await as(rulesOnly).get('/open-pos').expect(403);
    await as(rulesOnly).post('/masters/virtual-stock', virtual()).expect(403);
    expect((await as(rulesOnly).put('/settings', settings(5))).status).toBe(200); // the permission is what the write checks

    // admin / developer always
    await as(admin).put('/settings', settings(2)).expect(200);
    await as(admin).post('/masters/nope', {}).expect(400);
  });

  it('the permission is listed in the Roles tab and in /auth/me', async () => {
    const me = (await api().get('/api/v1/auth/me').set('Cookie', editorRules.cookie).expect(200)).body.data;
    expect(me.capabilities[RULES]).toBe(true);
    const me2 = (await api().get('/api/v1/auth/me').set('Cookie', editor.cookie).expect(200)).body.data;
    expect(me2.capabilities[RULES]).toBe(false);
  });
});
