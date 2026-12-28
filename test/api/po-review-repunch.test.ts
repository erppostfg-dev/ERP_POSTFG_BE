import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, db, resetDb, rows, grantCapability, insert } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo, type Upload } from '../helpers/po-flow';
import { covers } from '../helpers/routes';

/*
 * Re-punch a processed PO's sale order (2026-11-03, user): the same code + _1 .. _5 (never typed), optional edits
 * (location, SKU / qty / price / MRP per line, remove a line; no new lines), the same checks as review, then Approvals
 * (kind repunch). Approve = the same saved PO gets the new code + lines, a new CSV, back to Pending download; reject =
 * nothing changes.
 */
covers(['GET /po-review/:uploadId/repunch', 'POST /po-review/:uploadId/repunch/check', 'POST /po-review/:uploadId/repunch']);

const V = '/api/v1';
let m: Masters;
let admin: TestLogin;
let reviewer: TestLogin;

/** A processed PO with two lines (10 + 5 units). */
const processedPo = async (poNumber: string): Promise<Upload> => {
  const po = bigBasketPo(m, { po_number: poNumber, total_qty: 15, net_amount: 5239.5 });
  po.line_items.push({ ...po.line_items[0], line_no: 2, qty: 5, line_total: 1746.5 });
  const u = await runPo(po);
  expect(u.status).toBe('completed');
  return u;
};
const view = (u: Upload, who = reviewer) => api().get(`${V}/po-review/${u.id}/repunch`).set('Cookie', who.cookie);
const ask = (u: Upload, body: Record<string, unknown>, who = reviewer) => api().post(`${V}/po-review/${u.id}/repunch`).set('Cookie', who.cookie).send(body);
const check = (u: Upload, body: Record<string, unknown>) => api().post(`${V}/po-review/${u.id}/repunch/check`).set('Cookie', reviewer.cookie).send(body);
const approve = (id: string) => api().post(`${V}/approvals/po-reviews/${id}/approve`).set('Cookie', admin.cookie).send({});
const upload = async (u: Upload) =>
  (await rows<{ status: string; po_uid: string; uniware_csv_url: string; csv_downloaded_at: Date | null }>('SELECT status, po_uid, uniware_csv_url, csv_downloaded_at FROM po_uploads WHERE id = ?', [u.id]))[0];
const order = async (uid: string) => (await rows<{ orderNo1: string; statusActive: string }>('SELECT orderNo1, statusActive FROM master_purchase_orders WHERE uid = ?', [uid]))[0];

beforeEach(async () => {
  await resetDb();
  await grantCapability(['operations-executive', 'operations-manager'], 'po-verify:verify');
  m = await seedMasters();
  admin = await loginAs('admin');
  reviewer = await loginAs('operations-executive');
});
afterAll(closeDb);

describe('access and checks', () => {
  it('viewer reads, only an editor asks; reason required (re-punch v2 list), remark always; unknown -> 404', async () => {
    const u = await processedPo('IRA95000001');
    const viewer = await loginAs('viewer');
    const d = (await view(u, viewer).expect(200)).body.data;
    expect(d).toMatchObject({ attempt: 1, max: 5, blocked: null, cancelBlocked: null, bulk: false, pendingSubmissionId: null });
    expect(d.nextCode).toBe(`${d.currentCode}_1`);
    expect(d.lines).toHaveLength(2);
    expect(d.reasons).toHaveLength(6);
    expect(d.cancelReasons.map((r: { value: string }) => r.value)).toContain('channel_cancelled_po');
    expect(d.stage).toMatchObject({ blocked: null, info: { parts: ['ops'] } });
    expect((await ask(u, { reason: 'wrong_sku_or_quantity', note: 'qty' }, viewer)).status).toBe(403);
    expect((await ask(u, {})).status).toBe(400);
    expect((await ask(u, { reason: 'nope' })).status).toBe(400);
    expect((await ask(u, { reason: 'other' })).body.error.details.map((p: { field: string }) => p.field)).toContain('note');
    expect((await ask(u, { reason: 'wrong_sku_or_quantity', note: 'qty', lines: [{ lineNo: 9, qty: 2 }] })).status).toBe(400);
    expect((await api().get(`${V}/po-review/999999/repunch`).set('Cookie', reviewer.cookie)).status).toBe(404);
  });

  it('only a processed PO, marked in Uniware is fine (2026-12-16: its old code gets cancelled), at most _5', async () => {
    const review = await runPo(bigBasketPo(m, { po_number: 'IRA95000002', delivery_facility_code: 'WMS-UNKNOWN', delivery_pincode: '999999' }));
    expect((await view(review)).body.error.code).toBe('REPUNCH_NOT_READY');
    const u = await processedPo('IRA95000003');
    const { po_uid } = await upload(u);
    // 2026-12-16: marked uploaded no longer blocks (the approval records the Uniware cancel); dispatched does (so-cancel.test)
    await (await db()).query('UPDATE po_uploads SET uniware_uploaded_at = NOW() WHERE id = ?', [u.id]);
    expect((await view(u).expect(200)).body.data.blocked).toBeNull();
    const code = (await order(po_uid)).orderNo1;
    await (await db()).query('UPDATE master_purchase_orders SET orderNo1 = ? WHERE uid = ?', [`${code}_5`, po_uid]);
    expect((await view(u)).body.data.blocked.code).toBe('REPUNCH_LIMIT');
  });
});

describe('code only', () => {
  it('pending: tagged in Processed, CSV locked, one at a time; approve -> _1 on the same PO, new CSV, verified kept', async () => {
    const u = await processedPo('IRA95000011');
    const before = await upload(u);
    await api().post(`${V}/po-verify/verify`).set('Cookie', reviewer.cookie).send({ uploadIds: [u.id] }).expect(200);
    const code = (await order(before.po_uid)).orderNo1;

    const asked = (await ask(u, { reason: 'price_issue', note: 'Uniware: code exists' }).expect(200)).body.data;
    expect(asked).toMatchObject({ status: 'pending', nextCode: `${code}_1` });
    expect((await ask(u, { reason: 'price_issue', note: 'again' })).body.error.code).toBe('REPUNCH_PENDING');
    const list = (await api().get(`${V}/po-review?status=completed`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(list.find((i: { uploadId: string }) => i.uploadId === u.id).repunchPending).toBe(asked.submissionId);
    expect((await api().get(`${V}/po-review/${u.id}/uniware-csv`).set('Cookie', reviewer.cookie)).body.error.code).toBe('REPUNCH_PENDING');

    const a = (await api().get(`${V}/approvals/po-reviews?status=pending&kind=repunch`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ kind: 'repunch', repunch: { fromCode: code, toCode: `${code}_1`, codeOnly: true, reason: 'Price issue' } });
    expect((await api().get(`${V}/approvals/po-reviews?status=pending&kind=review`).set('Cookie', admin.cookie)).body.data).toHaveLength(0);

    const done = (await approve(asked.submissionId).expect(200)).body.data;
    expect(done.saleOrderCode).toBe(`${code}_1`);
    const after = await upload(u);
    expect(after).toMatchObject({ status: 'completed', csv_downloaded_at: null });
    expect(after.po_uid).toBe(before.po_uid);
    expect(after.uniware_csv_url).not.toBe(before.uniware_csv_url);
    expect(await order(after.po_uid)).toMatchObject({ orderNo1: `${code}_1`, statusActive: 'Active' });
    const log = await rows<{ oldValue: string; newValue: string }>('SELECT old_value oldValue, new_value newValue FROM shipment_logs WHERE shipment_uid = ? AND field_name = ?', [after.po_uid, 'orderNo1']);
    expect(log).toEqual([{ oldValue: code, newValue: `${code}_1` }]);
    const csv = await api().get(`${V}/po-review/${u.id}/uniware-csv`).set('Cookie', reviewer.cookie).expect(200);
    expect(csv.text).toContain(`${code}_1`);
    const states = (await api().get(`${V}/po-review?status=completed`).set('Cookie', reviewer.cookie)).body.data;
    expect(states.find((i: { uploadId: string }) => i.uploadId === u.id).verify.state).toBe('verified');
    expect((await view(u)).body.data).toMatchObject({ currentCode: `${code}_1`, nextCode: `${code}_2`, attempt: 2 });
    expect((await view(u)).body.data.history[0]).toMatchObject({ status: 'approved', toCode: `${code}_1` });
  });
});

describe('with edits', () => {
  it('check shows the result; approve saves the edited lines (qty, removed line) and needs a new verification', async () => {
    const u = await processedPo('IRA95000021');
    await api().post(`${V}/po-verify/verify`).set('Cookie', reviewer.cookie).send({ uploadIds: [u.id] }).expect(200);
    const body = { reason: 'wrong_sku_or_quantity', note: 'qty', lines: [{ lineNo: '1', qty: 3 }], removeLines: ['2'] };
    const c = (await check(u, body).expect(200)).body.data;
    expect(c.lines.map((l: { qty: number; removed: boolean }) => [l.qty, l.removed])).toEqual([[3, false], [5, true]]);
    expect(c.changes.lines[0].changes).toEqual([{ field: 'qty', from: 10, to: 3 }]);
    expect(c.changes.removed).toHaveLength(1);
    expect(c.issues).toEqual([]);
    expect((await check(u, { reason: 'wrong_sku_or_quantity', note: 'qty', removeLines: ['1', '2'] })).body.error.code).toBe('REPUNCH_NO_LINES');

    const { submissionId } = (await ask(u, body).expect(200)).body.data;
    await approve(submissionId).expect(200);
    const after = await upload(u);
    const lines = await rows<{ qty: number }>('SELECT qty FROM details_purchase_orders WHERE shipmentOrderId = ?', [after.po_uid]);
    expect(lines.map((l) => Number(l.qty))).toEqual([3]);
    const states = (await api().get(`${V}/po-review?status=completed`).set('Cookie', reviewer.cookie)).body.data;
    expect(states.find((i: { uploadId: string }) => i.uploadId === u.id).verify.state).toBe('to_verify');
    await api().post(`${V}/po-verify/verify`).set('Cookie', reviewer.cookie).send({ uploadIds: [u.id] }).expect(200);
    // the next re-punch starts from the edited sale order
    expect((await view(u)).body.data.lines.map((l: { qty: number; removed: boolean }) => [l.qty, l.removed])).toEqual([[3, false], [5, true]]);
  });
});

describe('ship from another warehouse (2026-12-28)', () => {
  const OTHER = 'GGN_TEST_2';
  const facilityOf = async (uid: string) => (await rows<{ facility: string }>('SELECT facility FROM master_purchase_orders WHERE uid = ?', [uid]))[0].facility;
  beforeEach(() => insert('master_facilities', { code: OTHER, name: 'Second warehouse', entity: 'PEP', state: 'Haryana', is_active: 1, source: 'manual', uniware_export: 0 }));

  it('same location, other warehouse: PO + CSV take it, the approver sees it, History + exception row; the next re-punch keeps it', async () => {
    const u = await processedPo('IRA95000041');
    const { po_uid } = await upload(u);
    const v = (await view(u).expect(200)).body.data;
    expect(v).toMatchObject({ facility: m.facilityCode, shipFrom: m.facilityCode });
    expect(v.facilityOptions.map((f: { code: string }) => f.code)).toEqual(expect.arrayContaining([OTHER, m.facilityCode]));

    const body = { reason: 'wrong_facility', note: 'stock is in GGN', facility: { code: OTHER } };
    const c = (await check(u, body).expect(200)).body.data;
    expect(c).toMatchObject({ shipFrom: OTHER, changes: { location: null, facility: { from: m.facilityCode, to: OTHER }, lines: [] } });

    const { submissionId } = (await ask(u, body).expect(200)).body.data;
    expect(await facilityOf(po_uid)).toBe(m.facilityCode); // nothing before the approval
    const [a] = (await api().get(`${V}/approvals/po-reviews?status=pending&kind=repunch`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(a.repunch.codeOnly).toBe(false);
    const [stored] = await rows<{ fixes: unknown }>('SELECT fixes FROM po_review_submissions WHERE id = ?', [submissionId]);
    expect(typeof stored.fixes === 'string' ? JSON.parse(stored.fixes) : stored.fixes).toMatchObject({ facility: { from: m.facilityCode, to: OTHER, reason: 'wrong_facility' } });

    await approve(submissionId).expect(200);
    expect(await facilityOf(po_uid)).toBe(OTHER);
    expect(await rows('SELECT old_value o, new_value n FROM shipment_logs WHERE shipment_uid = ? AND field_name = ?', [po_uid, 'facility'])).toEqual([{ o: m.facilityCode, n: OTHER }]);
    expect(await rows('SELECT master_facility mf, from_facility f, to_facility t FROM po_facility_exceptions WHERE upload_id = ?', [u.id])).toEqual([{ mf: m.facilityCode, f: m.facilityCode, t: OTHER }]);
    await api().post(`${V}/po-verify/verify`).set('Cookie', reviewer.cookie).send({ uploadIds: [u.id] }).expect(200);

    // code only after that: the picked warehouse stays (was: silently back to the master's)
    const again = (await ask(u, { reason: 'price_issue', note: 'code again' }).expect(200)).body.data;
    await approve(again.submissionId).expect(200);
    expect(await facilityOf(po_uid)).toBe(OTHER);
  });

  it('a warehouse that is not active is refused; one switched off before the approval returns the request', async () => {
    const u = await processedPo('IRA95000042');
    const { po_uid } = await upload(u);
    expect((await check(u, { reason: 'wrong_facility', note: 'x', facility: { code: 'NOPE' } })).body.error.code).toBe('FACILITY_NOT_ACTIVE');
    expect((await ask(u, { reason: 'wrong_facility', note: 'x', facility: {} })).status).toBe(400);
    const { submissionId } = (await ask(u, { reason: 'wrong_facility', note: 'x', facility: { code: OTHER } }).expect(200)).body.data;
    await (await db()).query('UPDATE master_facilities SET is_active = 0 WHERE code = ?', [OTHER]);
    expect((await approve(submissionId)).body.error.code).toBe('REPUNCH_RETURNED');
    expect(await facilityOf(po_uid)).toBe(m.facilityCode);
  });
});

describe('reject and returned', () => {
  it('reject closes the request, the PO stays as it was', async () => {
    const u = await processedPo('IRA95000031');
    const before = await upload(u);
    const { submissionId } = (await ask(u, { reason: 'wrong_sku_or_quantity', note: 'qty' }).expect(200)).body.data;
    await api().post(`${V}/approvals/po-reviews/${submissionId}/reject`).set('Cookie', admin.cookie).send({ remark: 'not needed' }).expect(200);
    expect(await upload(u)).toMatchObject({ po_uid: before.po_uid, uniware_csv_url: before.uniware_csv_url });
    expect((await view(u)).body.data).toMatchObject({ blocked: null, attempt: 1 });
  });

  it('no longer passing when approved -> returned with the reason, nothing changed', async () => {
    const u = await processedPo('IRA95000032');
    const before = await upload(u);
    const { submissionId } = (await ask(u, { reason: 'wrong_sku_or_quantity', note: 'qty' }).expect(200)).body.data;
    await (await db()).query('UPDATE master_channel_skus SET is_active = 0 WHERE id = ?', [m.channelSkuId]);
    expect((await approve(submissionId)).body.error.code).toBe('REPUNCH_RETURNED');
    expect((await rows<{ status: string }>('SELECT status FROM po_review_submissions WHERE id = ?', [submissionId]))[0].status).toBe('returned');
    expect(await upload(u)).toMatchObject({ status: 'completed', po_uid: before.po_uid });
    expect(await order(before.po_uid)).toMatchObject({ statusActive: 'Active' });
  });
});
