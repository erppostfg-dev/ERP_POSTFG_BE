import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';
import { planningTick, renderPlanningEmail } from '../../src/modules/po-working/opw-planning';

/*
 * Open PO Working rollout item 7, planning team (2026-12-17): requests go to the planning team by email (settings in
 * Users & Roles > Settings > Open PO Working: To / CC, subject + body, each request or a summary at set IST times, roles
 * told in the bell), and they answer in POST_FG (planned date + qty = what the engine counts; cannot = short again).
 * Gmail is a recorder. Dates relative to today.
 */
covers(['GET /po-working/planning/settings', 'PUT /po-working/planning/settings', 'POST /po-working/planning/send', 'POST /po-working/mfg-requests/:id/reply']);

const mailbox = vi.hoisted(() => ({ sent: [] as { to: string[]; cc?: string[]; subject: string; text: string; html: string }[] }));
vi.mock('../../src/modules/mail/mailer.service', async (orig) => ({
  ...(await orig<object>()),
  sendMail: vi.fn(async (m: { to: string[]; cc?: string[]; subject: string; text: string; html: string }) => { mailbox.sent.push(m); }),
}));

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
  { coming: { what: string; qty: number; day: string; ref: string | null }[]; short: number };
const ask = (uid: number, qty: number, neededBy = at(5)) => api().post(`${V}/mfg-requests`).set('Cookie', admin.cookie)
  .send({ warehouse: 'MUM_WAREHOUSE2', sku: m.pepCode, qty, neededBy, poUids: [uid] }).expect(201).then((r) => r.body.data.request as { id: number });
const settings = (body: Record<string, unknown>) => api().put(`${V}/planning/settings`).set('Cookie', admin.cookie).send(body);
const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));

beforeEach(async () => {
  await resetDb();
  mailbox.sent.length = 0;
  m = await seedMasters();
  mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('planning email settings', () => {
  it('admin / developer only; prefilled defaults; field checks; nothing saved on a refusal', async () => {
    await api().get(`${V}/planning/settings`).expect(401);
    await api().get(`${V}/planning/settings`).set('Cookie', viewer.cookie).expect(403);
    await api().put(`${V}/planning/settings`).set('Cookie', viewer.cookie).send({ emails: true }).expect(403);
    const d = (await api().get(`${V}/planning/settings`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(d.settings).toMatchObject({ emails: false, to: [], cc: [], mode: 'summary', times: ['10:00', '16:00'] });
    expect(d.settings.body).toContain('{list}');
    expect(d.placeholders).toContain('{link}');

    const res = await settings({ emails: true, to: ['not-an-email'], times: ['25:00'], mode: 'weekly', body: 'no list here', planningRoles: ['nope'] }).expect(400);
    expect(res.body.error.details.map((x: { field: string }) => x.field).sort()).toEqual(['body', 'mode', 'planningRoles', 'times', 'to']);
    await settings({ emails: true }).expect(400); // no To yet
    expect((await api().get(`${V}/planning/settings`).set('Cookie', admin.cookie).expect(200)).body.data.settings.emails).toBe(false);

    const saved = (await settings({ emails: true, to: ['Vivek@McAffeine.com', 'vivek@mcaffeine.com'], cc: ['lead@mcaffeine.com'], subject: 'Need {count}', planningRoles: ['admin'] }).expect(200)).body.data.settings;
    expect(saved).toMatchObject({ emails: true, to: ['vivek@mcaffeine.com'], cc: ['lead@mcaffeine.com'], subject: 'Need {count}', planningRoles: ['admin'] });
  });

  it('the email: SKU, qty, needed by; placeholders filled; the link to the planning page', () => {
    const mail = renderPlanningEmail({ subject: '{count} SKUs · {units} units · {date}', body: 'Hi\n{list}\nOpen {link}\n{sender}' },
      [{ id: 1, sku: 'SKU-A', qty: 1200, neededBy: '2026-12-20' }, { id: 2, sku: 'SKU-<B>', qty: 5, neededBy: '2026-12-22' }], 'me@mcaffeine.com', '2026-12-17');
    expect(mail.subject).toBe('2 SKUs · 1,205 units · 17 Dec 2026');
    expect(mail.text).toContain('SKU-A | 1,200 | 20 Dec 2026');
    expect(mail.text).toContain('/operations/po-working?tab=planning');
    expect(mail.html).toContain('SKU-&lt;B&gt;');
    expect(mail.html).toContain('<a href=');
    expect(mail.text).toContain('me@mcaffeine.com');
  });
});

describe('sending to planning', () => {
  it('each: one email per request at once (To + CC), marked mailed; the planning roles hear it in the bell', async () => {
    const uid = await seedPo('PL-1', 40, at(20));
    const other = await loginAs('operations-manager');
    await settings({ emails: true, mode: 'each', to: ['planning@mcaffeine.com'], cc: ['lead@mcaffeine.com'], planningRoles: ['operations-manager'] }).expect(200);
    const r = await ask(uid, 30);
    await pause(300);
    expect(mailbox.sent).toHaveLength(1);
    expect(mailbox.sent[0]).toMatchObject({ to: ['planning@mcaffeine.com'], cc: ['lead@mcaffeine.com'] });
    expect(mailbox.sent[0].text).toContain(m.pepCode);
    expect((await rows('SELECT mailed_at FROM opw_mfg_requests WHERE id = ?', [r.id]))[0].mailed_at).not.toBeNull();
    expect((await rows('SELECT to_user_id, link FROM notices'))).toEqual([{ to_user_id: other.userId, link: '/operations/po-working?tab=planning' }]);
  });

  it('summary: waits for the time (once per slot) or Send now; emails off = 409 and the bell at once', async () => {
    const uid = await seedPo('PL-2', 40, at(20));
    await settings({ emails: false, planningRoles: ['viewer'] }).expect(200);
    await ask(uid, 10);
    expect(mailbox.sent).toHaveLength(0);
    expect((await rows('SELECT to_user_id FROM notices')).map((x) => x.to_user_id)).toEqual([viewer.userId]);
    await api().post(`${V}/planning/send`).set('Cookie', admin.cookie).expect(409);

    await settings({ emails: true, mode: 'summary', to: ['planning@mcaffeine.com'], times: ['09:00'] }).expect(200);
    await ask(uid, 5);
    expect(mailbox.sent).toHaveLength(0);
    const nine = Date.parse(`${today}T09:00:30+05:30`);
    expect(await planningTick(Date.parse(`${today}T08:59:00+05:30`))).toBe(0);
    expect(await planningTick(nine)).toBe(2);
    expect(await planningTick(nine + 60_000)).toBe(0); // same slot
    expect(mailbox.sent).toHaveLength(1);
    expect(mailbox.sent[0].subject).toContain('2 SKU');

    await ask(uid, 3);
    await api().post(`${V}/planning/send`).set('Cookie', viewer.cookie).expect(403);
    expect((await api().post(`${V}/planning/send`).set('Cookie', admin.cookie).expect(200)).body.data).toEqual({ sent: 1, units: 3 });
    expect((await api().post(`${V}/planning/send`).set('Cookie', admin.cookie).expect(200)).body.data).toEqual({ sent: 0, units: 0 });
  });
});

describe('planning answers in POST_FG', () => {
  it('planned date + qty replace needed-by + qty in the engine; cannot = short again; requester told; checks', async () => {
    const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    await insert('opw_stock_batches', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: m.pepCode, expiry_date: null, kind: 'usable', qty: 10, blocked_qty: 0 });
    const uid = await seedPo('PL-3', 40, at(20));
    await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200);
    const r = await ask(uid, 30);
    await runs(2);
    expect((await lineOf(uid)).short).toBe(0);

    const planner = await loginAs('operations-manager');
    const reply = (who: TestLogin, body: Record<string, unknown>) => api().post(`${V}/mfg-requests/${r.id}/reply`).set('Cookie', who.cookie).send(body);
    await reply(viewer, { status: 'cannot' }).expect(403);
    const bad = await reply(admin, { status: 'planned', plannedDate: at(-1), plannedQty: 0 }).expect(400);
    expect(bad.body.error.details.map((x: { field: string }) => x.field).sort()).toEqual(['plannedDate', 'plannedQty']);
    await reply(admin, { status: 'maybe' }).expect(400);
    await api().post(`${V}/mfg-requests/999999/reply`).set('Cookie', admin.cookie).send({ status: 'cannot' }).expect(404);

    await reply(planner, { status: 'planned', plannedDate: at(7), plannedQty: 20, note: 'line 2' }).expect(200);
    await runs(3);
    const l = await lineOf(uid);
    expect(l.short).toBe(10);
    expect(l.coming).toEqual([expect.objectContaining({ qty: 20, ref: `Planning request #${r.id} · planned` })]);
    expect((await rows('SELECT to_user_id, text FROM notices WHERE to_user_id = ?', [admin.userId]))[0].text).toContain('20 units by');
    const list = (await api().get(`${V}/mfg-requests?status=requested`).set('Cookie', viewer.cookie).expect(200)).body.data.requests;
    expect(list[0]).toMatchObject({ planningStatus: 'planned', plannedDate: at(7), plannedQty: 20, planningNote: 'line 2', repliedByEmail: planner.email });

    await reply(planner, { status: 'cannot' }).expect(200);
    await runs(4);
    expect((await lineOf(uid)).short).toBe(30);
    await api().post(`${V}/mfg-requests/${r.id}/cancel`).set('Cookie', admin.cookie).expect(200);
    await reply(planner, { status: 'cannot' }).expect(409);
  });
});
