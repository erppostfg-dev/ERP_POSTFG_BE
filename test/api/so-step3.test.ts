import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PO_UNIWARE_SYNC, SO_SWITCH } from '../../src/constants';
import { trySwitchFacility } from '../../src/modules/so-actions/so-switch';
import type { UniwarePoster } from '../../src/modules/po-uniware-sync/uniware-client';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, grantCapability, insert, resetDb, rows } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo, type Upload } from '../helpers/po-flow';
import { covers } from '../helpers/routes';

/*
 * Re-punch v2 step 3 (2026-12-24, Uniware admin answers): put back of picked stock after an approved cancel, the PO's
 * other sale orders from our records, and the facility switch (same code) while the sale order is CREATED.
 */
covers(['POST /approvals/po-reviews/:id/putback-done']);

const V = '/api/v1';
const CANCEL_STATUS = 'Cancelled Shipment - Channel';
const WHY = { reason: 'channel_cancelled_po', note: 'channel cancelled the PO' };
let m: Masters;
let admin: TestLogin;
let reviewer: TestLogin;

const processedPo = async (poNumber: string): Promise<Upload> => {
  const u = await runPo(bigBasketPo(m, { po_number: poNumber }));
  expect(u.status).toBe('completed');
  await api().post(`${V}/po-verify/verify`).set('Cookie', reviewer.cookie).send({ uploadIds: [u.id] }).expect(200);
  return u;
};
const poOf = async (u: Upload) => {
  const [x] = await rows<{ po_uid: string }>('SELECT po_uid FROM po_uploads WHERE id = ?', [u.id]);
  return (await rows<{ uid: string; orderNo1: string }>('SELECT uid, orderNo1 FROM master_purchase_orders WHERE uid = ?', [x.po_uid]))[0];
};
const uniwareSays = async (u: Upload, status: string) => {
  const po = await poOf(u);
  await insert('po_uniware_state', { po_uid: po.uid, so_code: po.orderNo1, so_status: status, fully_dispatched: 0, qty_dispatched: 0, view_hash: 'x', changed_at: new Date() });
};

beforeEach(async () => {
  await resetDb();
  await grantCapability(['operations-executive', 'operations-manager'], 'po-verify:verify');
  m = await seedMasters();
  const [have] = await rows<{ n: number }>("SELECT COUNT(*) n FROM master_shipment_statuses WHERE stage = 'planning' AND value = ?", [CANCEL_STATUS]);
  if (!Number(have.n)) await insert('master_shipment_statuses', { stage: 'planning', value: CANCEL_STATUS, sort_order: 4, is_active: 1, source: 'manual' });
  admin = await loginAs('admin');
  reviewer = await loginAs('operations-executive');
});
afterAll(closeDb);

describe('put back after picking', () => {
  it('cancel approved while picking -> put back waits; only the Warehouse Manager (or a backup) ticks it, once', async () => {
    const u = await processedPo('IRA97000001');
    await uniwareSays(u, 'PROCESSING');
    const asked = (await api().post(`${V}/po-review/${u.id}/cancel`).set('Cookie', reviewer.cookie).send({ status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
    expect(asked.waitingFor).toEqual(['warehouse']);
    const wh = await loginAs('warehouse-manager');
    await api().post(`${V}/approvals/po-reviews/${asked.submissionId}/approve`).set('Cookie', wh.cookie).send({ remark: 'ok' }).expect(200);

    const [s] = await rows<{ fixes: string | Record<string, unknown> }>('SELECT fixes FROM po_review_submissions WHERE id = ?', [asked.submissionId]);
    const f = (typeof s.fixes === 'string' ? JSON.parse(s.fixes) : s.fixes) as { approval: { putback: { doneAt: string | null } | null } };
    expect(f.approval.putback).toMatchObject({ doneAt: null });

    // the list says who may tick it
    const list = (await api().get(`${V}/approvals/po-reviews?status=approved`).set('Cookie', wh.cookie).expect(200)).body.data;
    expect(list.find((i: { id: string }) => i.id === asked.submissionId)).toMatchObject({ canPutback: true });
    const ops = await loginAs('operations-manager');
    expect((await api().post(`${V}/approvals/po-reviews/${asked.submissionId}/putback-done`).set('Cookie', ops.cookie).send({})).body.error.code).toBe('NOT_PUTBACK_PERSON');

    const done = (await api().post(`${V}/approvals/po-reviews/${asked.submissionId}/putback-done`).set('Cookie', wh.cookie).send({}).expect(200)).body.data;
    expect(done).toMatchObject({ submissionId: asked.submissionId, doneBy: expect.any(String) });
    expect((await api().post(`${V}/approvals/po-reviews/${asked.submissionId}/putback-done`).set('Cookie', admin.cookie).send({})).body.error.code).toBe('SO_PUTBACK_NOT_OPEN');
  });

  it('cancel before picking -> no put back', async () => {
    const u = await processedPo('IRA97000002');
    const asked = (await api().post(`${V}/po-review/${u.id}/cancel`).set('Cookie', reviewer.cookie).send({ status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
    expect(asked.waitingFor).toEqual(['ops']);
    await api().post(`${V}/approvals/po-reviews/${asked.submissionId}/approve`).set('Cookie', admin.cookie).send({ remark: 'ok' }).expect(200);
    expect((await api().post(`${V}/approvals/po-reviews/${asked.submissionId}/putback-done`).set('Cookie', admin.cookie).send({})).body.error.code).toBe('SO_PUTBACK_NOT_OPEN');
  });
});

describe('the PO\'s other sale orders (our records)', () => {
  it('<PO>/1 and <PO>/2 of one channel are listed on each other', async () => {
    // a '/' cannot be in the test email's file names: made as plain POs, then numbered like the channel sends them
    const a = await processedPo('IRA97000101');
    const b = await processedPo('IRA97000102');
    await rows("UPDATE po_uploads SET po_number = 'IRA97000010/1' WHERE id = ?", [a.id]);
    await rows("UPDATE po_uploads SET po_number = 'IRA97000010/2' WHERE id = ?", [b.id]);
    await processedPo('IRA97000011');
    const view = (await api().get(`${V}/po-review/${a.id}/repunch`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(view.linked.map((x: { uploadId: string }) => x.uploadId)).toEqual([String(b.id)]);
    expect(view.linked[0]).toMatchObject({ poNumber: 'IRA97000010/2', saleOrderCode: expect.any(String) });
    expect(view.facility).toBe(m.facilityCode);
  });
});

describe('facility switch (fake Uniware)', () => {
  const fake = (status: string) => {
    const calls: { path: string; body: Record<string, unknown>; facility?: string }[] = [];
    let at = 'WH_A';
    const client: UniwarePoster = {
      post: <T extends Record<string, unknown>>(path: string, body: unknown, facility?: string) => {
        calls.push({ path, body: body as Record<string, unknown>, facility });
        if (path === SO_SWITCH.API) at = (body as { facilityCode: string }).facilityCode;
        if (path === PO_UNIWARE_SYNC.GET_SO) {
          if (facility !== at) return Promise.resolve({ successful: true } as unknown as T);
          return Promise.resolve({ successful: true, saleOrderDTO: { code: 'SO1', status, saleOrderItems: [{ code: 'I1', itemSku: 'X', statusCode: 'CREATED' }, { code: 'I2', itemSku: 'Y', statusCode: 'CANCELLED' }], shippingPackages: [] } } as unknown as T);
        }
        return Promise.resolve({ successful: true } as unknown as T);
      },
    };
    return { client, calls };
  };

  it('CREATED -> read, switch the live items from the old warehouse, read back at the new one', async () => {
    const f = fake('CREATED');
    expect(await trySwitchFacility('SO1', 'WH_A', 'WH_B', f.client)).toEqual({ ok: true });
    expect(f.calls.map((c) => [c.path, c.facility])).toEqual([[PO_UNIWARE_SYNC.GET_SO, 'WH_A'], [SO_SWITCH.API, 'WH_A'], [PO_UNIWARE_SYNC.GET_SO, 'WH_B']]);
    expect(f.calls[1].body).toEqual({ facilityCode: 'WH_B', saleOrderCode: 'SO1', saleOrderItemCodes: ['I1'] });
  });

  it('picking started (PROCESSING) -> nothing sent, the caller re-punches', async () => {
    const f = fake('PROCESSING');
    expect(await trySwitchFacility('SO1', 'WH_A', 'WH_B', f.client)).toEqual({ ok: false, why: SO_SWITCH.NOT_CREATED('PROCESSING') });
    expect(f.calls.some((c) => c.path === SO_SWITCH.API)).toBe(false);
  });

  it('switch off (no client, env off) -> not tried', async () => {
    expect(await trySwitchFacility('SO1', 'WH_A', 'WH_B')).toEqual({ ok: false, why: SO_SWITCH.OFF });
  });
});

describe('piece 7: create the re-punched code in Uniware by itself', () => {
  it('the setting is off at first and saved by a user admin; with the Create switch off nothing is queued', async () => {
    const first = (await api().get(`${V}/po-review/so-settings`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(first.autoCreateRepunch).toBe(false);
    expect((await api().put(`${V}/po-review/so-settings`).set('Cookie', admin.cookie).send({ autoCreateRepunch: true }).expect(200)).body.data.autoCreateRepunch).toBe(true);
    // a re-punch whose old code was never in Uniware (NOT_NEEDED): Create in Uniware is off in tests -> no create row
    const u = await processedPo('IRA97000020');
    const asked = (await api().post(`${V}/po-review/${u.id}/repunch`).set('Cookie', reviewer.cookie).send({ reason: 'wrong_location', note: 'x', lines: [] }));
    if (asked.status === 200) await api().post(`${V}/approvals/po-reviews/${asked.body.data.submissionId}/approve`).set('Cookie', admin.cookie).send({ remark: 'ok' });
    expect(await rows('SELECT id FROM uniware_creates')).toEqual([]);
  });
});

describe('piece 8: stage managers see only their own requests', () => {
  it('a Warehouse Manager does not see (or count) a request waiting only for Operations; admin sees both', async () => {
    const ops = await processedPo('IRA97000030');
    const wh = await processedPo('IRA97000031');
    await uniwareSays(wh, 'PROCESSING');
    const a = (await api().post(`${V}/po-review/${ops.id}/cancel`).set('Cookie', reviewer.cookie).send({ status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
    const b = (await api().post(`${V}/po-review/${wh.id}/cancel`).set('Cookie', reviewer.cookie).send({ status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
    const whm = await loginAs('warehouse-manager');
    const res = (await api().get(`${V}/approvals/po-reviews?status=pending`).set('Cookie', whm.cookie).expect(200)).body;
    const ids = res.data.map((i: { id: string }) => i.id);
    expect(ids).toContain(b.submissionId);
    expect(ids).not.toContain(a.submissionId);
    expect(res.meta.counts.pending).toBe(1);
    const all = (await api().get(`${V}/approvals/po-reviews?status=pending`).set('Cookie', admin.cookie).expect(200)).body;
    expect(all.data.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining([a.submissionId, b.submissionId]));
  });
});
