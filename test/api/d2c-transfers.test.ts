import type { AddressInfo } from 'net';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../../src/app';
import { CACHE_NS } from '../../src/constants';
import { forgetCache } from '../../src/modules/cache/cache.service';
import { refDateToken, todayIst } from '../../src/modules/d2c-transfers/reference';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { clearS3, s3Objects } from '../helpers/fake-s3';
import { seedMasters, seedTransferChannel, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';

/*
 * D2C internal transfers, phase 3 (2026-11-03; no Uniware calls): upload (template / preview / import), the form,
 * the reads (list per tab, counts, detail, timeline, export, options, SKU picker, next reference), draft edit with the
 * edit token, cancel, expiry change and the live feed (transfer changes only). Transfers are master_purchase_orders
 * rows with transferCode set; on PO Overview only once their sale order is in Uniware (2026-11-30, was never).
 */
covers([
  'GET /d2c-transfers', 'GET /d2c-transfers/counts', 'GET /d2c-transfers/export', 'GET /d2c-transfers/options', 'GET /d2c-transfers/skus', 'POST /d2c-transfers/skus/lookup',
  'GET /d2c-transfers/next-reference', 'GET /d2c-transfers/template', 'GET /d2c-transfers/events', 'GET /d2c-transfers/changes',
  'POST /d2c-transfers/uploads/preview', 'POST /d2c-transfers/uploads/import', 'POST /d2c-transfers', 'GET /d2c-transfers/:id',
  'GET /d2c-transfers/:id/events', 'PATCH /d2c-transfers/:id', 'POST /d2c-transfers/:id/cancel', 'POST /d2c-transfers/:id/expiry',
]);

const V = '/api/v1';
const P = `${V}/d2c-transfers`;
const HEAD = 'Channel,Location,PO Date,PO Number,Sr No,SKU Name,SKU Code,Channel SKU Code,Qty,GMV,PO Value,Dispatch Location,Priority,Group,Type,PO Expiry Date';
let m: Masters;
let admin: TestLogin;
let senderId: number;
let receivingId: number;
let locationId: number;
let today: string;

const csv = (...lines: string[]) => Buffer.from(`${HEAD}\r\n${lines.join('\r\n')}\r\n`);
const line = (o: { sku?: string; qty?: number; group?: string; type?: string; priority?: string; sender?: string; location?: string } = {}) =>
  `McaffeineB2C,${o.location ?? 'TestLoc'},${today},,,,${o.sku ?? 'MCAFF_TEST_001'},,${o.qty ?? 10},,,${o.sender ?? 'TEST_SEND'},${o.priority ?? 'P1'},${o.group ?? ''},${o.type ?? ''},`;
const upload = (path: string, body: Buffer, who = admin, name = 'transfers.csv') => api().post(`${P}${path}`).set('Cookie', who.cookie).attach('file', body, name);

beforeEach(async () => {
  await resetDb();
  clearS3();
  m = await seedMasters();
  admin = await loginAs('admin');
  today = todayIst();
  senderId = await insert('master_facilities', { code: 'TEST_SEND', name: 'Sender', is_active: 1, source: 'manual', uniware_export: 0, allow_internal_transfer: 1 });
  receivingId = await insert('master_facilities', { code: 'TEST_RECV', name: 'Receiver', is_active: 1, source: 'manual', uniware_export: 0, allow_internal_transfer: 1 });
  const ch = { id: await seedTransferChannel() };
  locationId = await insert('details_channels', {
    channel_id: ch.id, channel_name: 'McaffeineB2C', channel_location_code: 'TestLoc', transfer_facility_id: receivingId, transfer_po_prefix: 'TEST_PFX',
    channel_category: 'D2C', is_active: 1, created_at: new Date(), updated_at: new Date(),
  });
  await insert('d2c_transfer_routes', {
    dispatch_facility_id: senderId, location_id: locationId, uniware_channel_code: 'D2C_TRANSFER_TEST', customer_code: 'CUST_T', customer_name: 'Test', vendor_code: 'VEND_T', is_active: 1,
  });
  await insert('master_skus', { pep_code: 'MCAFF_TEST_002', product_name: 'Test Face Wash', brand_name: 'HYPHEN', product_type: 'Main Unit', mrp: 200, is_active: 1, created_at: new Date(), updated_at: new Date() });
  await insert('master_skus', { pep_code: 'COMBO_TEST', product_name: 'Test Kit', brand_name: 'mCaffeine', product_type: 'Combo', mrp: 999, is_active: 1, created_at: new Date(), updated_at: new Date() });
});
afterAll(closeDb);

const ref = (serial: number, tag = '') => `TEST_PFX|${refDateToken(today)}|${tag}${serial}`;
/** An uploaded transfer's reference (2026-12-10): <prefix>|<date>|<NN>|<first 2 letters / digits of Priority>. */
const refT = (serial: number, tag = 'P1') => `TEST_PFX|${refDateToken(today)}|${String(serial).padStart(2, '0')}|${tag}`;
/** The new upload format (2026-12-10): Date, To, From, SKU, Qty, Priority, Remark, Separate (channel McaffeineB2C, PO number generated). */
const NEW_HEAD = 'Date,To,From,SKU,Qty,Priority,Remark,Separate';  // Channel optional (2026-12-16): left out = McaffeineB2C
const csvNew = (...lines: string[]) => Buffer.from(`${NEW_HEAD}\r\n${lines.join('\r\n')}\r\n`);
const lineNew = (o: { sku?: string; qty?: number; priority?: string; remark?: string; separate?: string } = {}) =>
  `${today.split('-').reverse().join('-')},TestLoc,TEST_SEND,${o.sku ?? 'MCAFF_TEST_001'},${o.qty ?? 10},${o.priority ?? 'P1'},${o.remark ?? ''},${o.separate ?? ''}`;

const newDraft = async (body: Record<string, unknown> = {}) =>
  (await api().post(P).set('Cookie', admin.cookie).send({
    senderId, channel: 'McaffeineB2C', locationId: String(locationId), priority: 'P2', lines: [{ skuCode: m.pepCode, qty: 10 }], ...body,
  }).expect(201)).body.data;

describe('upload', () => {
  it('template: the new columns + 6 sample rows dated today, as CSV', async () => {
    const res = await api().get(`${P}/template`).set('Cookie', admin.cookie).expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const lines = res.text.split('\r\n');
    expect(lines[0]).toBe('Date,To,From,SKU,Qty,Priority,Remark,Separate,Channel');
    expect(lines).toHaveLength(8);
    expect(lines[1].startsWith(`${today.split('-').reverse().join('-')},Mumbai2,MUM_WAREHOUSE2,SAMPLE_SKU_1,`)).toBe(true);
  });

  it('new format: one order per To + From + Priority + Remark, each Separate SKU its own; numbers To|Date|NN|Priority', async () => {
    const file = csvNew(lineNew(), lineNew({ sku: 'MCAFF_TEST_002', separate: 'Yes', qty: 4 }), lineNew({ sku: 'MCAFF_TEST_002', priority: 'P0', remark: 'Rush' }));
    const pre = (await upload('/uploads/preview', file).expect(200)).body.data;
    expect(pre).toMatchObject({ canImport: true, errorCount: 0 });
    expect(pre.transfers.map((t: { rows: number[]; separate: boolean; referencePreview: string }) => [t.rows, t.separate, t.referencePreview]))
      .toEqual([[[2], false, refT(1)], [[4], false, refT(2, 'P0')], [[3], true, refT(3)]]);
    const d = (await upload('/uploads/import', file).expect(201)).body.data;
    expect(d.transfers.map((t: { reference: string; group: string | null }) => [t.reference, t.group]))
      .toEqual([[refT(1), null], [refT(2, 'P0'), null], [refT(3), 'Separate · MCAFF_TEST_002']]);
    const [h] = await rows<Record<string, unknown>>('SELECT channel, specialRemarksCOPT, transferPriority FROM master_purchase_orders WHERE uid = ?', [d.transfers[1].uid]);
    expect(h).toEqual({ channel: 'McaffeineB2C', specialRemarksCOPT: 'Rush', transferPriority: 'P0' });
    const logs = await rows<{ remark: string }>("SELECT remark FROM shipment_logs WHERE action = 'created' ORDER BY id");
    expect(logs.map((l) => l.remark)).toEqual([
      `${d.transfers[0].transferCode} | ref by priority`, `${d.transfers[1].transferCode} | ref by priority`,
      `${d.transfers[2].transferCode} | ref by priority | group Separate · MCAFF_TEST_002`,
    ]);
  });

  it('new format: a PO Number column is ignored (always generated) and a generated number skips one already used', async () => {
    await insert('master_purchase_orders', { poNumber: refT(1), channel: 'BigBasket', facility: m.facilityCode });
    const file = Buffer.from(`${NEW_HEAD},PO Number\r\n${lineNew()},MY-OWN-1\r\n`);
    const d = (await upload('/uploads/import', file).expect(201)).body.data;
    expect(d.transfers.map((t: { reference: string }) => t.reference)).toEqual([refT(2)]);
  });

  it('new format: a Priority change on a draft re-makes its number; a number typed on the form is kept', async () => {
    const d = (await upload('/uploads/import', csvNew(lineNew(), lineNew({ sku: 'MCAFF_TEST_002', priority: 'P2' }))).expect(201)).body.data;
    const [gen, typed] = d.transfers as { uid: string; editToken?: string }[];
    const t0 = (await api().get(`${P}/${typed.uid}`).set('Cookie', admin.cookie).expect(200)).body.data;
    await api().patch(`${P}/${typed.uid}`).set('Cookie', admin.cookie).send({ token: t0.editToken, header: { poNumber: 'MY-OWN-1' } }).expect(200);
    const edit = async (uid: string, priority: string) => {
      const cur = (await api().get(`${P}/${uid}`).set('Cookie', admin.cookie).expect(200)).body.data;
      return (await api().patch(`${P}/${uid}`).set('Cookie', admin.cookie).send({ token: cur.editToken, header: { priority } }).expect(200)).body.data;
    };
    expect((await edit(gen.uid, 'P0')).reference).toBe(refT(3, 'P0'));
    const [log] = await rows<{ old_value: string; new_value: string; remark: string }>("SELECT old_value, new_value, remark FROM shipment_logs WHERE field_name = 'poNumber' ORDER BY id DESC LIMIT 1");
    expect(log).toEqual({ old_value: refT(1), new_value: refT(3, 'P0'), remark: 'reference re-made (priority changed); the old one is not reused' });
    expect((await edit(typed.uid, 'P0')).reference).toBe('MY-OWN-1');
  });

  it('preview: checks every row, groups, shows the reference it would take; writes nothing', async () => {
    const res = await upload('/uploads/preview', csv(line(), line({ sku: 'MCAFF_TEST_002', qty: 4 }), line({ group: 'G', type: 'Internal' }))).expect(200);
    const d = res.body.data;
    expect(d).toMatchObject({ rowCount: 3, canImport: true, errorCount: 0 });
    // an old-format file still reads; its generated numbers are in the new shape (2026-12-10)
    expect(d.transfers.map((t: { rows: number[]; referencePreview: string }) => [t.rows, t.referencePreview])).toEqual([[[2, 3], refT(1)], [[4], refT(2)]]);
    expect(d.transfers[0].lines[0]).toMatchObject({ skuCode: m.pepCode, qty: 10, gmv: 4990, poValue: 748.5 });
    expect(await count('master_purchase_orders', 'transferCode IS NOT NULL')).toBe(0);
  });

  it('preview: per-row errors and warnings, canImport false', async () => {
    const res = await upload('/uploads/preview', csv(line({ sku: 'COMBO_TEST' }), line({ sender: 'TEST_RECV' }), line({ priority: 'P'.repeat(501) }), line({ qty: 0 }))).expect(200);
    const d = res.body.data;
    expect(d.canImport).toBe(false);
    expect(d.rows.map((r: { errors: { message: string }[] }) => r.errors.map((e) => e.message).join(' | '))).toEqual([
      'SKU COMBO_TEST is a combo with no active COMBO_TEST_S code: the masters team adds it, or transfer its components',
      expect.stringContaining('Dispatch and receiving facility are the same'),
      'Priority must be at most 500 characters',
      'Qty 0 must be a whole number above 0',
    ]);
  });

  it('refuses a non-CSV, missing columns; editor only', async () => {
    expect((await upload('/uploads/preview', csv(line()), admin, 'x.xlsx')).body.error.code).toBe('D2C_UPLOAD_FILE');
    expect((await upload('/uploads/preview', Buffer.from('Channel,Qty\nA,1\n'))).body.error.message).toContain('missing column(s)');
    const viewer = await loginAs('viewer');
    expect((await upload('/uploads/preview', csv(line()), viewer)).status).toBe(403);
  });

  it('import: all or nothing; drafts with codes, lines, a created log (bulk_csv), the file on S3', async () => {
    const res = await upload('/uploads/import', csv(line(), line({ sku: 'MCAFF_TEST_002', qty: 4 }), line({ group: 'G', type: 'Internal' }))).expect(201);
    const d = res.body.data;
    expect(d.transfers.map((t: { reference: string }) => t.reference)).toEqual([refT(1), refT(2)]);
    expect(d.transfers[0].transferCode).toMatch(/^IT-\d{4}-\d{2}-001$/);
    expect(d.fileUrl).toMatch(/^s3:\/\/.+\/d2c-transfers\/uploads\/\d{4}\/\d{2}\/.+-transfers\.csv$/);
    expect(s3Objects('d2c-transfers/uploads/').size).toBe(1);

    const [h] = await rows<Record<string, unknown>>('SELECT * FROM master_purchase_orders WHERE uid = ?', [d.transfers[0].uid]);
    expect(h).toMatchObject({
      poNumber: refT(1), channel: 'McaffeineB2C', facility: 'TEST_SEND', facilityId: senderId, location: 'TestLoc', locationId: String(locationId),
      customerCode: 'CUST_T', channelType: 'D2C', labelsLink: expect.any(String), totalUnits: 14, brandName: 'MCaffeine', statusActive: 'Active',
      statusPlanning: 'Confirmed', statusWarehouse: null, transferType: 'Regular', transferPriority: 'P1', transferStage: 'draft', transferFileUrl: d.fileUrl,
      transferBatchId: d.batchId, orderNo1: null, soState: null,
    });
    const lines = await rows<Record<string, unknown>>('SELECT srNo, skuCode, channelSkuCode, qty, updatedQty, gmv, poValue, brandName, poNumber FROM details_purchase_orders WHERE shipmentOrderId = ? ORDER BY id', [d.transfers[0].uid]);
    expect(lines).toEqual([
      { srNo: '1', skuCode: m.pepCode, channelSkuCode: m.pepCode, qty: 10, updatedQty: 10, gmv: '4990.00', poValue: '748.50', brandName: 'MCaffeine', poNumber: refT(1) },
      { srNo: '2', skuCode: 'MCAFF_TEST_002', channelSkuCode: 'MCAFF_TEST_002', qty: 4, updatedQty: 4, gmv: '800.00', poValue: '120.00', brandName: 'Hyphen', poNumber: refT(1) },
    ]);
    const logs = await rows<{ action: string; source: string; batch_id: string; remark: string }>("SELECT action, source, batch_id, remark FROM shipment_logs WHERE action = 'created' ORDER BY id");
    expect(logs.map((l) => [l.source, l.batch_id, l.remark])).toEqual([
      ['bulk_csv', d.batchId, `${d.transfers[0].transferCode} | ref by priority`], ['bulk_csv', d.batchId, `${d.transfers[1].transferCode} | ref by priority | group G`],
    ]);
    const [state] = await rows<{ value: unknown }>("SELECT value FROM app_state WHERE state_key = 'd2c:ref-serial'");
    expect(JSON.stringify(state.value)).toContain(`"${today}":2`);

    // PO Overview (2026-11-30): a draft is not shown; once its sale order is in Uniware it is, also under the receiving
    // warehouse's filter, and edited there like any PO (History too)
    const po = await api().get(`${V}/po-overview/shipments`).set('Cookie', admin.cookie).expect(200);
    expect(po.body.meta.total).toBe(0);
    const uid = String(d.transfers[0].uid);
    await api().get(`${V}/po-overview/shipments/${uid}`).set('Cookie', admin.cookie).expect(404);
    await rows("UPDATE master_purchase_orders SET soState = 'created', orderNo1 = 'erp_it_TEST001', transferStage = 'sale_order', statusWarehouse = 'Confirmed' WHERE uid = ?", [uid]);
    // the sync writes a History row here, which makes the live watcher drop the cached list totals; raw SQL does not
    await forgetCache(CACHE_NS.PO_OVERVIEW_COUNTS);
    const shown = (await api().get(`${V}/po-overview/shipments`).set('Cookie', admin.cookie).expect(200)).body;
    expect(shown.meta.total).toBe(1);
    expect(shown.data[0]).toMatchObject({ uid, poNumber: refT(1), channel: 'McaffeineB2C' });
    for (const f of ['TEST_SEND', 'TEST_RECV']) {
      expect((await api().get(`${V}/po-overview/shipments`).query({ facility: f }).set('Cookie', admin.cookie).expect(200)).body.meta.total).toBe(1);
    }
    expect((await api().get(`${V}/po-overview/shipments`).query({ facility: 'TEST_WH1' }).set('Cookie', admin.cookie).expect(200)).body.meta.total).toBe(0);
    await api().patch(`${V}/po-overview/shipments/${uid}`).set('Cookie', admin.cookie).send({ changes: { remarksWarehouse: { from: null, to: 'call before sending' } } }).expect(200);
    const hist = (await api().get(`${V}/po-overview/shipments/${uid}/history`).set('Cookie', admin.cookie).expect(200)).body.data as { field: string }[];
    expect(hist.map((h) => h.field)).toContain('remarksWarehouse');
  });

  it('import with one bad row: 422, nothing written, no file kept', async () => {
    const res = await upload('/uploads/import', csv(line(), line({ sku: 'NOPE' })));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('D2C_INVALID');
    expect(res.body.error.details).toEqual([{ row: 3, field: 'skuCode', label: 'SKU', message: 'SKU NOPE is not in the SKU master' }]);
    expect(await count('master_purchase_orders', 'transferCode IS NOT NULL')).toBe(0);
    expect(s3Objects('d2c-transfers/').size).toBe(0);
  });
});

describe('form + reads', () => {
  it('options, SKU picker and the next reference', async () => {
    const o = (await api().get(`${P}/options`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(o.senders.map((s: { code: string }) => s.code)).toEqual(['TEST_RECV', 'TEST_SEND']);
    const mc = o.locations.find((l: { channel: string }) => l.channel === 'McaffeineB2C');
    expect(mc.locations[0]).toMatchObject({ id: String(locationId), location: 'TestLoc', poPrefix: 'TEST_PFX', receivingCode: 'TEST_RECV', routes: [{ senderId, missingVendor: false }] });
    expect(o.defaults).toMatchObject({ priority: 'P2', type: 'Regular', expiryDays: 15 });
    const skus = (await api().get(`${P}/skus?q=MCAFF_TEST`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(skus.map((s: { code: string }) => s.code)).toEqual(['MCAFF_TEST_001', 'MCAFF_TEST_002']);
    expect(skus[0]).toMatchObject({ mrp: 499, soUnitPrice: 74.85 });
    const next = (await api().get(`${P}/next-reference?locationId=${locationId}&type=Freebee`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(next.reference).toBe(ref(1, 'Freebee'));
    expect((await api().get(`${P}/next-reference`).set('Cookie', admin.cookie)).status).toBe(400);
  });

  it('SKU lookup of the form CSV upload: exact codes (any case), found in the picker shape, the rest with why', async () => {
    await insert('master_skus', { pep_code: 'OLD_TEST', product_name: 'Old', brand_name: 'mCaffeine', product_type: 'Main Unit', mrp: 100, is_active: 0, created_at: new Date(), updated_at: new Date() });
    await insert('master_skus', { pep_code: 'NOMRP_TEST', product_name: 'No MRP', brand_name: 'mCaffeine', product_type: 'Main Unit', mrp: null, is_active: 1, created_at: new Date(), updated_at: new Date() });
    const res = (await api().post(`${P}/skus/lookup`).set('Cookie', admin.cookie)
      .send({ codes: ['mcaff_test_001', 'MCAFF_TEST_001', ' MCAFF_TEST_002 ', 'COMBO_TEST', 'OLD_TEST', 'NOMRP_TEST', 'NOPE', ''] }).expect(200)).body.data;
    expect(res.found.map((s: { code: string }) => s.code)).toEqual(['MCAFF_TEST_001', 'MCAFF_TEST_002']);
    expect(res.found[0]).toMatchObject({ mrp: 499, soUnitPrice: 74.85 });
    expect(res.missing).toEqual([
      { code: 'COMBO_TEST', why: 'SKU COMBO_TEST is a combo with no active COMBO_TEST_S code: the masters team adds it, or transfer its components' },
      { code: 'OLD_TEST', why: 'SKU OLD_TEST is inactive' },
      { code: 'NOMRP_TEST', why: 'SKU NOMRP_TEST has no MRP in the SKU master (GMV and PO value need it)' },
      { code: 'NOPE', why: 'SKU NOPE is not in the SKU master' },
    ]);
    expect((await api().post(`${P}/skus/lookup`).set('Cookie', admin.cookie).send({ codes: 'X' })).status).toBe(400);
    expect((await api().post(`${P}/skus/lookup`).set('Cookie', (await loginAs('viewer')).cookie).send({ codes: ['X'] })).status).toBe(403);
  });

  it('form: a draft (source screen) with defaults; errors as 422 with details', async () => {
    const d = await newDraft({ remarks: 'BOGO' });
    expect(d).toMatchObject({ reference: ref(1), priority: 'P2', type: 'Regular', stage: 'draft', source: 'screen', remarks: 'BOGO', poDate: today });
    expect(d.expiryDate > today).toBe(true);
    expect(d.lines).toHaveLength(1);
    // TEST_SEND / TEST_RECV are not test facilities and the gate is closed: Uniware writes off, Create SO still offered
    expect(d.can).toEqual({ edit: true, cancel: true, changeExpiry: true, createSo: true, closeShort: false, uniwareWrite: false, repunchSo: false });
    expect(d.route).toMatchObject({ customerCode: 'CUST_T', vendorCode: 'VEND_T' });
    expect(d.timeline.map((t: { action: string; tag: string }) => [t.action, t.tag])).toEqual([['created', 'TOOL']]);
    const bad = await api().post(P).set('Cookie', admin.cookie).send({ senderId, channel: 'McaffeineB2C', locationId: String(locationId), lines: [{ skuCode: 'COMBO_TEST', qty: 1 }] });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0].message).toContain('combo');
    expect((await api().post(P).set('Cookie', admin.cookie).send({ senderId, lines: [] })).status).toBe(400);
  });

  it('list per tab, filters, search, counts, detail, timeline; viewer may read', async () => {
    const a = await newDraft();
    const b = await newDraft({ priority: 'P1', lines: [{ skuCode: 'MCAFF_TEST_002', qty: 3 }] });
    const viewer = await loginAs('viewer');
    const list = async (q: string) => (await api().get(`${P}?${q}`).set('Cookie', viewer.cookie).expect(200)).body;
    const all = await list('tab=draft');
    expect(all.meta.total).toBe(2);
    expect(all.data.map((t: { uid: string }) => t.uid)).toEqual([b.uid, a.uid]); // P1 first
    expect(all.data[0].totals).toMatchObject({ skus: 1, qty: 3, openBalance: 3, dispatched: 0 });
    expect((await list('tab=sale_orders')).meta.total).toBe(0);
    expect((await list('q=MCAFF_TEST_002')).data.map((t: { uid: string }) => t.uid)).toEqual([b.uid]);
    expect((await list(`q=${encodeURIComponent(a.transferCode)}`)).meta.total).toBe(1);
    expect((await list('priority=P2&sender=TEST_SEND&receiving=TEST_RECV&source=screen&channel=McaffeineB2C&type=Regular')).meta.total).toBe(1);
    expect((await list(`dateFrom=${today}&dateTo=${today}&stage=draft&expired=false`)).meta.total).toBe(2);
    expect((await list('expired=true')).meta.total).toBe(0);
    expect((await api().get(`${P}?tab=nope`).set('Cookie', viewer.cookie)).status).toBe(400);
    const counts = (await api().get(`${P}/counts`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(counts).toEqual({ draft: 2, sale_orders: 0, create_inward_po: 0, inward_pos: 0, overview: 2 });
    const one = (await api().get(`${P}/${a.uid}`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(one.editToken).toMatch(/^[0-9a-f]{64}$/);
    const ev = (await api().get(`${P}/${a.uid}/events`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(ev).toHaveLength(1);
    expect((await api().get(`${P}/999999`).set('Cookie', viewer.cookie)).status).toBe(404);
    expect((await api().post(P).set('Cookie', viewer.cookie).send({})).status).toBe(403);
    expect((await api().get(P)).status).toBe(401);
  });

  it('export at PO and SKU level, formula cells escaped', async () => {
    await newDraft({ remarks: '=HYPERLINK("x")', lines: [{ skuCode: m.pepCode, qty: 10 }, { skuCode: 'MCAFF_TEST_002', qty: 2 }] });
    const po = await api().get(`${P}/export?level=po`).set('Cookie', admin.cookie).expect(200);
    expect(po.headers['content-type']).toContain('text/csv');
    const poLines = po.text.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '').trim().split('\r\n');
    expect(poLines).toHaveLength(2);
    expect(poLines[1]).toContain(`"'=HYPERLINK(""x"")"`);
    const sku = await api().get(`${P}/export?level=sku`).set('Cookie', admin.cookie).expect(200);
    expect(sku.text.trim().split('\r\n')).toHaveLength(3);
    expect((await api().get(`${P}/export?level=line`).set('Cookie', admin.cookie)).status).toBe(400);
  });
});

describe('edit, cancel, expiry', () => {
  it('reference ID typed on the form (2026-12-01): kept on create, refused when another transfer has it, changed on a draft (logged)', async () => {
    const a = await newDraft({ poNumber: '  MY-REF-001 ' });
    expect(a.reference).toBe('MY-REF-001');
    const dup = await api().post(P).set('Cookie', admin.cookie).send({ senderId, channel: 'McaffeineB2C', locationId: String(locationId), poNumber: 'my-ref-001', lines: [{ skuCode: m.pepCode, qty: 1 }] });
    expect(dup.status).toBe(422);
    expect(dup.body.error.details[0].message).toContain(`is already used by transfer ${a.transferCode}`);
    // blank = generated
    const b = await newDraft({ poNumber: '' });
    expect(b.reference).toBe(ref(1));
    const e = (await api().patch(`${P}/${b.uid}`).set('Cookie', admin.cookie).send({ token: b.editToken, header: { poNumber: 'MY-REF-002' } }).expect(200)).body.data;
    expect(e.reference).toBe('MY-REF-002');
    const [lineRef] = await rows<{ poNumber: string }>('SELECT poNumber FROM details_purchase_orders WHERE shipmentOrderId = ?', [b.uid]);
    expect(lineRef.poNumber).toBe('MY-REF-002');
    const [log] = await rows<{ old_value: string; new_value: string; remark: string }>(
      "SELECT old_value, new_value, remark FROM shipment_logs WHERE shipment_uid = ? AND field_name = 'poNumber'", [b.uid]);
    expect(log).toMatchObject({ old_value: ref(1), new_value: 'MY-REF-002', remark: 'reference ID typed on the form' });
    // another transfer's reference is refused; the old token is stale (the reference is part of it)
    const taken = await api().patch(`${P}/${b.uid}`).set('Cookie', admin.cookie).send({ token: e.editToken, header: { poNumber: 'MY-REF-001' } });
    expect(taken.status).toBe(422);
    expect((await api().patch(`${P}/${b.uid}`).set('Cookie', admin.cookie).send({ token: b.editToken, header: { priority: 'P1' } })).status).toBe(409);
    // a type change keeps a typed reference (only generated ones are re-taken)
    const f = (await api().patch(`${P}/${b.uid}`).set('Cookie', admin.cookie).send({ token: e.editToken, header: { type: 'Internal' } }).expect(200)).body.data;
    expect(f.reference).toBe('MY-REF-002');
  });

  it('edit a draft: qty change, new line, type change re-takes the reference; every change logged', async () => {
    const d = await newDraft();
    const res = await api().patch(`${P}/${d.uid}`).set('Cookie', admin.cookie).send({
      token: d.editToken, header: { type: 'Internal', priority: 'P1' }, lines: [{ skuCode: m.pepCode, qty: 12 }, { skuCode: 'MCAFF_TEST_002', qty: 1 }],
    }).expect(200);
    const e = res.body.data;
    expect(e.reference).toBe(ref(2, 'Int'));
    expect(e).toMatchObject({ type: 'Internal', priority: 'P1' });
    expect(e.lines.map((l: { skuCode: string; qty: number }) => [l.skuCode, l.qty])).toEqual([[m.pepCode, 12], ['MCAFF_TEST_002', 1]]);
    const logs = await rows<{ action: string; field_name: string; old_value: string; new_value: string }>(
      "SELECT action, field_name, old_value, new_value FROM shipment_logs WHERE shipment_uid = ? AND action <> 'created' ORDER BY id", [d.uid]);
    expect(logs.map((l) => [l.action, l.field_name])).toEqual([
      ['field_changed', 'transferPriority'], ['field_changed', 'transferType'], ['field_changed', 'poNumber'], ['field_changed', 'qty'], ['line_added', 'qty'],
    ]);
    expect(logs[2]).toMatchObject({ old_value: ref(1), new_value: ref(2, 'Int') });

    // the old token is stale now
    const stale = await api().patch(`${P}/${d.uid}`).set('Cookie', admin.cookie).send({ token: d.editToken, header: { priority: 'P3' } });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('D2C_STALE');

    // removing a line keeps it with updatedQty 0
    await api().patch(`${P}/${d.uid}`).set('Cookie', admin.cookie).send({ token: e.editToken, lines: [{ skuCode: m.pepCode, qty: 12 }] }).expect(200);
    const [removed] = await rows<{ qty: number; updatedQty: number }>("SELECT qty, updatedQty FROM details_purchase_orders WHERE shipmentOrderId = ? AND skuCode = 'MCAFF_TEST_002'", [d.uid]);
    expect(removed).toEqual({ qty: 1, updatedQty: 0 });
    expect(await count('shipment_logs', "action = 'line_removed' AND shipment_uid = ?", [d.uid])).toBe(1);
  });

  it('expiry change is logged; cancel makes the draft read-only', async () => {
    const d = await newDraft();
    const exp = await api().post(`${P}/${d.uid}/expiry`).set('Cookie', admin.cookie).send({ date: '2099-01-31', remark: 'extended' }).expect(200);
    expect(exp.body.data).toMatchObject({ expiryDate: '2099-01-31', changed: true });
    expect((await api().post(`${P}/${d.uid}/expiry`).set('Cookie', admin.cookie).send({ date: '2000-01-01' })).status).toBe(400);
    expect(await count('shipment_logs', "action = 'expiry_changed' AND field_name = 'labelsLink'")).toBe(1);

    expect((await api().post(`${P}/${d.uid}/cancel`).set('Cookie', admin.cookie).send({})).status).toBe(400);
    const c = (await api().post(`${P}/${d.uid}/cancel`).set('Cookie', admin.cookie).send({ reason: 'raised twice' }).expect(200)).body.data;
    expect(c).toMatchObject({ stage: 'cancelled', can: { edit: false, cancel: false, changeExpiry: false } });
    expect(c.totals).toMatchObject({ qty: 10, updatedQty: 0, cancelled: 10 });
    const [h] = await rows<{ statusPlanning: string }>('SELECT statusPlanning FROM master_purchase_orders WHERE uid = ?', [d.uid]);
    expect(h.statusPlanning).toBe('Cancelled');
    const again = await api().patch(`${P}/${d.uid}`).set('Cookie', admin.cookie).send({ token: c.editToken, header: { priority: 'P1' } });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('D2C_NOT_EDITABLE');
    expect((await api().post(`${P}/${d.uid}/expiry`).set('Cookie', admin.cookie).send({ date: '2099-02-01' })).status).toBe(409);
  });

  it('a channel PO is not a transfer (404)', async () => {
    const uid = await insert('master_purchase_orders', { poNumber: 'PO-1', channel: 'BigBasket', facility: m.facilityCode });
    expect((await api().get(`${P}/${uid}`).set('Cookie', admin.cookie)).status).toBe(404);
    expect((await api().post(`${P}/${uid}/cancel`).set('Cookie', admin.cookie).send({ reason: 'x' })).status).toBe(404);
  });
});

describe('live', () => {
  it('changes: only transfer changes, the cursor moves past channel-PO rows too', async () => {
    const uid = await insert('master_purchase_orders', { poNumber: 'PO-1', channel: 'BigBasket', facility: m.facilityCode });
    await insert('shipment_logs', { shipment_uid: uid, action: 'created', source: 'pipeline' });
    const d = await newDraft();
    const res = (await api().get(`${P}/changes?after=0`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(res.changes.map((c: { uid: string }) => c.uid)).toEqual([d.uid]);
    expect(res.changes[0].isTransfer).toBeUndefined();
    const po = (await api().get(`${V}/po-overview/changes?after=0`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(po.changes.map((c: { uid: string }) => c.uid)).toEqual([String(uid)]);
  });

  it('events: an SSE stream for page viewers', async () => {
    const server = app.listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      const ctl = new AbortController();
      const res = await fetch(`http://127.0.0.1:${port}${P}/events`, { headers: { Cookie: admin.cookie }, signal: ctl.signal });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      ctl.abort();
      expect((await fetch(`http://127.0.0.1:${port}${P}/events`)).status).toBe(401);
    } finally {
      server.close();
    }
  });
});
