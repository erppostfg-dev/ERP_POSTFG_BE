import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { dateOf, isUnclearDate } from '../../src/modules/manual-po/manual-po.rules';
import { todayIst } from '../../src/modules/po-validation/validate-po';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';

/*
 * PO upload in the PEPIMS format (2026-12-30): check saves nothing, apply saves every PO of the file or none, straight
 * into PO Overview with no sale order code; our own channels, POs already in POST FG and wrong totals are refused.
 */
covers(['GET /manual-pos/format', 'POST /manual-pos/check', 'POST /manual-pos', 'PUT /manual-pos/settings']);

const V = '/api/v1/manual-pos';
const today = todayIst(new Date());
const PO = 'Chinmay Thakur|29-12-2026';
let m: Masters;
let admin: TestLogin;

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  // the FK row the migration keeps for names that are not our channels
  if (!(await rows('SELECT id FROM master_channels WHERE id = 9103')).length) {
    await insert('master_channels', { id: 9103, slug: 'others', display_name: 'Others', db_aliases: ['Others'], has_processor: 0, is_active: 0 });
  }
  admin = await loginAs('admin');
});
afterAll(closeDb);

const row = (over: Record<string, string> = {}) => ({
  platform: 'Chinmay Thakur', location: 'Mumbai HO', poDate: today, poNumber: PO, srNo: '1', productName: 'Strawberry Body Lotion 80ml',
  skuCode: m.pepCode, labelCode: '8906129576711', qty: '80', gmv: '1', poValue: '1', ...over,
});
const total = (over: Record<string, string> = {}) => row({ srNo: 'Total', productName: '', skuCode: '', labelCode: '', ...over });
const keyOf = (platform: string, po: string) => `${platform}|${po}`.toLowerCase();
const body = (list: Record<string, string>[], facilities: Record<string, string> = { [keyOf('Chinmay Thakur', PO)]: m.facilityCode }) => ({ fileName: 'PO format.xlsx', rows: list, facilities });
const check = async (list: Record<string, string>[], facilities?: Record<string, string>) =>
  (await api().post(`${V}/check`).set('Cookie', admin.cookie).send(body(list, facilities)).expect(200)).body.data;
const apply = (b: object, who = admin) => api().post(V).set('Cookie', who.cookie).send(b);

describe('who may use it', () => {
  it('format for viewers of PO Overview; check + save need edit on it; the switch is admin only', async () => {
    await api().get(`${V}/format`).expect(401);
    const viewer = await loginAs('viewer');
    const f = (await api().get(`${V}/format`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(f).toMatchObject({ enabled: true, facilities: [m.facilityCode] });
    expect(f.columns.map((c: { label: string }) => c.label)).toEqual(['Channel', 'Location', 'PO Date (YYYY-MM-DD)', 'PO Number', 'Sr/ No', 'SKU Name', 'SKU Code', 'Channel SKU Code', 'Qty', 'GMV', 'PO Value']);
    await api().post(`${V}/check`).set('Cookie', viewer.cookie).send(body([row()])).expect(403);
    await apply(body([row()]), viewer).expect(403);
    await api().put(`${V}/settings`).set('Cookie', viewer.cookie).send({ enabled: false }).expect(403);
    expect(await count('master_purchase_orders')).toBe(0);
  });

  it('switched off: check and save are refused until it is on again', async () => {
    await api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ enabled: 'no' }).expect(400);
    await api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ enabled: false }).expect(200);
    expect((await api().get(`${V}/format`).set('Cookie', admin.cookie)).body.data.enabled).toBe(false);
    expect((await apply(body([row()])).expect(409)).body.error.code).toBe('MANUAL_PO_OFF');
    await api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ enabled: true }).expect(200);
    await apply(body([row()])).expect(201);
  });
});

describe('check', () => {
  it("the team's file: one PO, the Total row is not a line, nothing saved", async () => {
    const c = await check([row(), total()]);
    expect(c).toMatchObject({ ready: true, counts: { pos: 1, lines: 1, withErrors: 0 } });
    expect(c.pos[0]).toMatchObject({ platform: 'Chinmay Thakur', group: 'Others', poDate: today, totals: { qty: 80, gmv: 1, poValue: 1 }, errors: [], warnings: [] });
    expect(await count('master_purchase_orders')).toBe(0);
  });

  it('no warehouse picked yet = clean but not ready; an unknown warehouse is an error', async () => {
    expect(await check([row()], {})).toMatchObject({ ready: false, counts: { withErrors: 0 } });
    expect((await check([row()], { [keyOf('Chinmay Thakur', PO)]: 'NOPE' })).pos[0].errors.join()).toMatch(/"NOPE" is not an active warehouse/);
  });

  it('dates: Excel serial, day first and ISO are the same day; an impossible or far date is refused', async () => {
    const [y, mo, d] = today.split('-');
    const serial = String(Date.parse(today) / 86_400_000 + 25_569);
    for (const poDate of [serial, `${d}-${mo}-${y}`, `${y}/${mo}/${d}`]) expect((await check([row({ poDate })])).pos[0]).toMatchObject({ poDate: today, errors: [] });
    expect((await check([row({ poDate: `31-02-${y}` })])).pos[0].errors.join()).toMatch(/is not a date/);
    expect((await check([row({ poDate: '2020-01-01' })])).pos[0].errors.join()).toMatch(/more than a year/);
  });

  it('slash dates: read when only one order is possible, refused when day and month could be swapped', async () => {
    expect([dateOf('1/15/2026'), dateOf('15/1/2026'), dateOf('5/5/2026')]).toEqual(['2026-01-15', '2026-01-15', '2026-05-05']);
    expect([isUnclearDate('5/12/2026'), dateOf('5/12/2026'), dateOf('05-12-2026')]).toEqual([true, '', '2026-12-05']);
    expect((await check([row({ poDate: '5/12/2026' })])).pos[0].errors.join()).toMatch(/can be read two ways/);
  });

  it('errors by row: empty cells, bad numbers, wrong totals, rows of one PO that disagree', async () => {
    const c = await check([row({ skuCode: '' }), row({ srNo: '2', qty: '1.5', location: 'Pune' }), total({ qty: '99' })]);
    const e = c.pos[0].errors.join('\n');
    expect(e).toMatch(/Row 2: SKU Code is empty/);
    expect(e).toMatch(/Row 3: Qty "1.5" must be a whole number/);
    expect(e).toMatch(/Row 3: Location "Pune" differs/);
    expect(e).toMatch(/Row 4: Total Qty is 99 but the lines add up to/);
  });

  it('our own channels are refused in any spelling, and "Others" is not a name', async () => {
    for (const platform of ['BigBasket', 'bigbasket', 'big basket']) expect((await check([row({ platform })])).pos[0].errors.join()).toMatch(/is our channel BigBasket/);
    expect((await check([row({ platform: 'Others' })])).pos[0].errors.join()).toMatch(/write the vendor/);
  });

  it('a SKU not in our master and an empty label code are warnings only', async () => {
    const p = (await check([row({ skuCode: 'RMRAW_NEW', labelCode: '' })])).pos[0];
    expect(p.errors).toEqual([]);
    expect(p.warnings.join('\n')).toMatch(/Channel SKU Code is empty[\s\S]*RMRAW_NEW is not in our SKU master/);
  });

  it('empty file and too many rows', async () => {
    expect((await api().post(`${V}/check`).set('Cookie', admin.cookie).send({ rows: [] }).expect(400)).body.error.code).toBe('MANUAL_PO_EMPTY');
    expect((await api().post(`${V}/check`).set('Cookie', admin.cookie).send({ rows: Array.from({ length: 2001 }, () => row()) }).expect(400)).body.error.code).toBe('MANUAL_PO_TOO_MANY');
  });
});

describe('save', () => {
  it('saves the PO as PEPIMS does, shows it in PO Overview, with no sale order code and a History row', async () => {
    const saved = (await apply(body([row({ skuCode: m.pepCode.toLowerCase() }), row({ srNo: '2', skuCode: 'HYPNEW1', qty: '5' }), total({ qty: '85', gmv: '2', poValue: '2' })])).expect(201)).body.data.pos;
    expect(saved).toHaveLength(1);
    const [po] = await rows<Record<string, unknown>>("SELECT *, DATE_FORMAT(poDate, '%Y-%m-%d') AS day FROM master_purchase_orders");
    expect(po).toMatchObject({
      channel: 'Others', poGroup: 'Others', partyName: 'Chinmay Thakur', poNumber: PO, location: 'Mumbai HO', facility: m.facilityCode, facilityId: m.facilityId,
      day: today, totalUnits: 85, brandName: 'MCaffeine', statusActive: 'Active', statusPlanning: 'Confirmed', importedFrom: 'manual', orderNo1: null,
    });
    const lines = await rows<Record<string, unknown>>('SELECT * FROM details_purchase_orders ORDER BY id');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ srNo: '1', skuCode: m.pepCode, channelSkuCode: '8906129576711', qty: 80, updatedQty: 80, brandName: 'MCaffeine', poNumber: PO });
    expect(lines[1]).toMatchObject({ skuCode: 'HYPNEW1', brandName: 'Hyphen', qty: 5 });
    expect(await rows('SELECT action, source, user_id, remark FROM shipment_logs')).toEqual([{ action: 'created', source: 'bulk_csv', user_id: admin.userId, remark: 'Added by hand (PO format): PO format.xlsx' }]);
    expect(await count('po_uploads')).toBe(0);
    const list = (await api().get('/api/v1/po-overview/shipments').set('Cookie', admin.cookie).expect(200)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ poNumber: PO, importedFrom: 'manual' });
  });

  it('the same PO again is refused, also with other capitals', async () => {
    await apply(body([row()])).expect(201);
    const again = await apply(body([row()])).expect(422);
    expect(again.body.error.code).toBe('MANUAL_PO_HAS_ERRORS');
    expect(again.body.error.details.pos[0].errors.join()).toMatch(/already in POST FG \(Chinmay Thakur, UID/);
    const upper = PO.toUpperCase();
    await apply(body([row({ poNumber: upper })], { [keyOf('Chinmay Thakur', upper)]: m.facilityCode })).expect(422);
    expect(await count('master_purchase_orders')).toBe(1);
  });

  it('a PO number already in POST FG under another channel is refused too', async () => {
    await insert('master_purchase_orders', { channel: 'BigBasket', poNumber: PO, poGroup: 'Channel', createdAt: new Date(), updatedAt: new Date() });
    expect((await check([row()])).pos[0].errors.join()).toMatch(/already in POST FG \(BigBasket, UID/);
    await apply(body([row()])).expect(422);
    expect(await count('master_purchase_orders')).toBe(1);
  });

  it('two saves at the same moment: one PO only', async () => {
    const both = await Promise.all([apply(body([row()])), apply(body([row()]))]);
    expect(both.filter((r) => r.status === 201)).toHaveLength(1);
    expect([409, 422]).toContain(both.find((r) => r.status !== 201)!.status);
    expect(await count('master_purchase_orders')).toBe(1);
    expect(await count('details_purchase_orders')).toBe(1);
  });

  it('all or nothing: one bad PO, or one without a warehouse, saves none of the file', async () => {
    const other = { platform: 'VEEGLOW', poNumber: 'VI6529' };
    const facilities = { [keyOf('Chinmay Thakur', PO)]: m.facilityCode, [keyOf('VEEGLOW', 'VI6529')]: m.facilityCode };
    await apply(body([row(), row({ ...other, qty: '0' })], facilities)).expect(422);
    expect((await apply(body([row(), row(other)])).expect(422)).body.error.code).toBe('MANUAL_PO_NO_WAREHOUSE');
    expect(await count('master_purchase_orders')).toBe(0);
    await apply(body([row(), row(other)], facilities)).expect(201);
    expect(await count('master_purchase_orders')).toBe(2);
  });

  it('two names with one PO number in a file: refused (a PO number is saved once)', async () => {
    const c = await check([row(), row({ platform: 'Omkar Joshi' })]);
    expect(c.pos[1].errors.join()).toMatch(/also used by "Chinmay Thakur" in this file/);
  });
});
