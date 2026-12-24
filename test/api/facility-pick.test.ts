import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, grantCapability, insert, resetDb, rows } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo, type Upload } from '../helpers/po-flow';
import { covers } from '../helpers/routes';

/*
 * Facility selection (2026-12-24, PRD 'B2B Order Repunching' top section): per-channel switch, pick another warehouse
 * in review (reason, optional master update on approval), change it in Processed while the CSV was never used.
 */
covers(['GET /po-review/facility-pick/settings', 'PUT /po-review/facility-pick/settings', 'POST /po-review/:uploadId/facility', 'GET /po-review/:uploadId/panel', 'GET /analytics/facility-exceptions']);

const V = '/api/v1';
const OTHER = 'TEST_WH2';
let m: Masters;
let admin: TestLogin;
let reviewer: TestLogin;

const switchOn = async (on = true) =>
  api().put(`${V}/po-review/facility-pick/settings`).set('Cookie', admin.cookie).send({ channel: 'bigbasket', on }).expect(200);
const facilityOf = async (u: Upload) =>
  (await rows<{ facility: string; csv: string }>('SELECT o.facility, u.uniware_csv_url csv FROM po_uploads u JOIN master_purchase_orders o ON o.uid = u.po_uid WHERE u.id = ?', [u.id]))[0];

beforeEach(async () => {
  await resetDb();
  await grantCapability(['operations-executive', 'operations-manager'], 'po-verify:verify');
  m = await seedMasters();
  await insert('master_facilities', { code: OTHER, name: 'Second warehouse', entity: 'PEP', state: 'Haryana', is_active: 1, source: 'manual', uniware_export: 0 });
  admin = await loginAs('admin');
  reviewer = await loginAs('operations-executive');
});
afterAll(closeDb);

describe('per-channel switch', () => {
  it('all off at first; only a user admin switches one on; kept with who / when', async () => {
    const first = (await api().get(`${V}/po-review/facility-pick/settings`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(first.channels.find((c: { channel: string }) => c.channel === 'bigbasket')).toMatchObject({ on: false });
    await api().put(`${V}/po-review/facility-pick/settings`).set('Cookie', reviewer.cookie).send({ channel: 'bigbasket', on: true }).expect(403);
    expect((await api().put(`${V}/po-review/facility-pick/settings`).set('Cookie', admin.cookie).send({ channel: 'nope', on: true }).expect(400)).body.error.code).toBe('FACILITY_PICK_BAD');
    const after = (await switchOn()).body.data;
    expect(after.channels.find((c: { channel: string }) => c.channel === 'bigbasket')).toMatchObject({ on: true });
    expect(after.history[0]).toMatchObject({ channel: 'bigbasket', to: true });
  });
});

describe('Processed: edit facility', () => {
  it('switch off -> refused; on -> PO + new CSV + History + exception; after the CSV download -> refused', async () => {
    const u = await runPo(bigBasketPo(m, { po_number: 'IRA98000001' }));
    expect(u.status).toBe('completed');
    const body = { facilityCode: OTHER, reason: 'stock_elsewhere' };
    expect((await api().post(`${V}/po-review/${u.id}/facility`).set('Cookie', reviewer.cookie).send(body).expect(409)).body.error.code).toBe('FACILITY_EDIT_LOCKED');

    await switchOn();
    expect((await api().post(`${V}/po-review/${u.id}/facility`).set('Cookie', reviewer.cookie).send({ facilityCode: OTHER }).expect(400)).body.error.code).toBe('VALIDATION_FAILED');
    expect((await api().post(`${V}/po-review/${u.id}/facility`).set('Cookie', reviewer.cookie).send({ facilityCode: m.facilityCode, reason: 'other', note: 'x' }).expect(409)).body.error.code).toBe('FACILITY_SAME');
    // the master update needs an Operations Manager / admin / developer
    expect((await api().post(`${V}/po-review/${u.id}/facility`).set('Cookie', reviewer.cookie).send({ ...body, updateMaster: true }).expect(403)).body.error.code).toBe('FACILITY_MASTER_NOT_ALLOWED');

    const before = await facilityOf(u);
    const done = (await api().post(`${V}/po-review/${u.id}/facility`).set('Cookie', reviewer.cookie).send(body).expect(200)).body.data;
    expect(done).toMatchObject({ from: m.facilityCode, to: OTHER, masterUpdated: false });
    const after = await facilityOf(u);
    expect(after.facility).toBe(OTHER);
    expect(after.csv).not.toBe(before.csv);
    expect(after.csv).toMatch(/_facility1\.csv$/);
    expect(await rows('SELECT field_name, old_value, new_value FROM shipment_logs WHERE field_name = ?', ['facility'])).toEqual([{ field_name: 'facility', old_value: m.facilityCode, new_value: OTHER }]);
    expect(await rows('SELECT source, from_facility, to_facility, reason, master_updated FROM po_facility_exceptions WHERE upload_id = ?', [u.id]))
      .toEqual([{ source: 'processed', from_facility: m.facilityCode, to_facility: OTHER, reason: 'stock_elsewhere', master_updated: 0 }]);
    // the master stays as it was
    expect((await rows<{ facility_code: string }>('SELECT facility_code FROM details_channels WHERE id = ?', [m.locationId]))[0].facility_code).toBe(m.facilityCode);

    // the CSV used -> only a re-punch can move it
    await rows('UPDATE po_uploads SET csv_downloaded_at = NOW() WHERE id = ?', [u.id]);
    expect((await api().post(`${V}/po-review/${u.id}/facility`).set('Cookie', reviewer.cookie).send({ facilityCode: m.facilityCode, reason: 'other', note: 'back' }).expect(409)).body.error.code).toBe('FACILITY_EDIT_LOCKED');
  });

  it('an Operations Manager may also update the channel master', async () => {
    const u = await runPo(bigBasketPo(m, { po_number: 'IRA98000002' }));
    await switchOn();
    const ops = await loginAs('operations-manager');
    await api().post(`${V}/po-review/${u.id}/facility`).set('Cookie', ops.cookie).send({ facilityCode: OTHER, reason: 'wrong_master', updateMaster: true }).expect(200);
    expect((await rows<{ facility_code: string }>('SELECT facility_code FROM details_channels WHERE id = ?', [m.locationId]))[0].facility_code).toBe(OTHER);
    expect((await rows<{ master_updated: number }>('SELECT master_updated FROM po_facility_exceptions WHERE upload_id = ?', [u.id]))[0].master_updated).toBe(1);
  });
});

describe('review: pick another warehouse', () => {
  const reviewPo = (po: string) => runPo(bigBasketPo(m, { po_number: po, delivery_facility_code: 'WMS-UNKNOWN', delivery_pincode: '999999' }));

  it('switch off -> refused; on -> reason required; approval saves the PO at the picked warehouse, master only when ticked', async () => {
    const u = await reviewPo('IRA98000010');
    expect(u.status).toBe('needs_review');
    const base = { location: { detailsChannelId: m.locationId }, remark: 'right DC' };
    expect((await api().post(`${V}/po-review/${u.id}/submit`).set('Cookie', reviewer.cookie).send({ ...base, facility: { code: OTHER, reason: 'stock_elsewhere' } }).expect(409)).body.error.code).toBe('FACILITY_EDIT_LOCKED');

    await switchOn();
    const detail = (await api().get(`${V}/po-review/${u.id}`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(detail.facility.pickOn).toBe(true);
    expect(detail.facility.options.map((o: { code: string }) => o.code)).toEqual(expect.arrayContaining([m.facilityCode, OTHER]));

    expect((await api().post(`${V}/po-review/${u.id}/submit`).set('Cookie', reviewer.cookie).send({ ...base, facility: { code: OTHER } }).expect(400)).body.error.code).toBe('FACILITY_REASON_REQUIRED');
    const sub = (await api().post(`${V}/po-review/${u.id}/submit`).set('Cookie', reviewer.cookie)
      .send({ ...base, facility: { code: OTHER, reason: 'wrong_master', updateMaster: true } }).expect(200)).body.data;
    const list = (await api().get(`${V}/approvals/po-reviews?status=pending`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(list.find((i: { id: string }) => i.id === sub.submissionId)).toMatchObject({ kind: 'master_update' });

    await api().post(`${V}/approvals/po-reviews/${sub.submissionId}/approve`).set('Cookie', admin.cookie).send({ remark: 'ok' }).expect(200);
    expect((await facilityOf(u)).facility).toBe(OTHER);
    expect((await rows<{ facility_code: string }>('SELECT facility_code FROM details_channels WHERE id = ?', [m.locationId]))[0].facility_code).toBe(OTHER);
    expect(await rows('SELECT source, master_facility, to_facility, master_updated FROM po_facility_exceptions WHERE upload_id = ?', [u.id]))
      .toEqual([{ source: 'review', master_facility: m.facilityCode, to_facility: OTHER, master_updated: 1 }]);
  });

  it('the same warehouse as the master = nothing recorded', async () => {
    const u = await reviewPo('IRA98000011');
    await switchOn();
    const sub = (await api().post(`${V}/po-review/${u.id}/submit`).set('Cookie', reviewer.cookie)
      .send({ location: { detailsChannelId: m.locationId }, remark: 'right DC', facility: { code: m.facilityCode } }).expect(200)).body.data;
    await api().post(`${V}/approvals/po-reviews/${sub.submissionId}/approve`).set('Cookie', admin.cookie).send({ remark: 'ok' }).expect(200);
    expect(await rows('SELECT id FROM po_facility_exceptions')).toEqual([]);
  });
});

describe('Processed PO panel (pieces 4 + 9)', () => {
  it('saved PO, lines, Edit facility allowed until the CSV is used, one timeline with the facility change', async () => {
    const u = await runPo(bigBasketPo(m, { po_number: 'IRA98000020' }));
    const off = (await api().get(`${V}/po-review/${u.id}/panel`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(off.facilityEdit).toMatchObject({ pickOn: false, options: [] });
    expect(off.po).toMatchObject({ facility: m.facilityCode, masterFacility: m.facilityCode, saleOrderCode: expect.any(String) });
    expect(off.lines.length).toBe(1);

    await switchOn();
    const on = (await api().get(`${V}/po-review/${u.id}/panel`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(on.facilityEdit).toMatchObject({ pickOn: true, lock: null, canUpdateMaster: false });
    await api().post(`${V}/po-review/${u.id}/facility`).set('Cookie', reviewer.cookie).send({ facilityCode: OTHER, reason: 'stock_elsewhere' }).expect(200);
    const after = (await api().get(`${V}/po-review/${u.id}/panel`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(after.po.facility).toBe(OTHER);
    expect(after.timeline.find((e: { kind: string }) => e.kind === 'facility')).toMatchObject({ title: 'Facility changed', detail: expect.stringContaining(OTHER) });
    // the list shows the warehouse too
    const list = (await api().get(`${V}/po-review?status=completed`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(list.find((x: { uploadId: string }) => x.uploadId === String(u.id))).toMatchObject({ facility: OTHER });

    await rows('UPDATE po_uploads SET csv_downloaded_at = NOW() WHERE id = ?', [u.id]);
    expect((await api().get(`${V}/po-review/${u.id}/panel`).set('Cookie', reviewer.cookie).expect(200)).body.data.facilityEdit.lock).toMatch(/downloaded/);
  });
});

describe('analytics: facility exceptions (piece 5)', () => {
  it('counts the picks by channel / reason / person and lists repeat locations', async () => {
    await switchOn();
    for (const po of ['IRA98000030', 'IRA98000031']) {
      const u = await runPo(bigBasketPo(m, { po_number: po }));
      await api().post(`${V}/po-review/${u.id}/facility`).set('Cookie', reviewer.cookie).send({ facilityCode: OTHER, reason: 'stock_elsewhere' }).expect(200);
    }
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const a = (await api().get(`${V}/analytics/facility-exceptions?from=${today}&to=${today}`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(a.total).toBe(2);
    expect(a.byReason[0]).toMatchObject({ key: 'stock_elsewhere', count: 2 });
    expect(a.repeatLocations[0]).toMatchObject({ count: 2 });
    expect(a.byMove[0].key).toBe(`${m.facilityCode} → ${OTHER}`);
  });
});
