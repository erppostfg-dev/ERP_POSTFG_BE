import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PO_UNIWARE_SYNC, SO_CANCEL, SO_SETTINGS } from '../../src/constants';
import { forgetSessions } from '../../src/modules/auth/session.service';
import { csvWithChannel, csvWithCode } from '../../src/modules/po-review/po-review-repunch.service';
import { canDecideSoAction, runCancelCheckRound, runCancelRound } from '../../src/modules/so-actions/so-cancel.service';
import type { UniwarePoster } from '../../src/modules/po-uniware-sync/uniware-client';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, db, insert, resetDb, rows, grantCapability } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo, type Upload } from '../helpers/po-flow';
import { covers } from '../helpers/routes';

/*
 * Cancel / re-punch a sale order from POST FG (2026-12-16, constants/so-actions.ts): Cancel (PO Overview cancel status)
 * or Re-punch -> Approvals -> COPT (or admin / developer) decides. The old code must be cancelled in Uniware (API when
 * UNIWARE_CANCEL_ENABLED, else by hand; already CANCELLED there = done; never in Uniware = not needed); until then a
 * re-punched code is locked. Cancel closes the PO (its status columns = the chosen status). Dispatched = not allowed.
 */
covers(['POST /po-review/:uploadId/cancel', 'POST /po-review/so-cancels/:id/cancelled-by-hand', 'GET /po-review/so-settings', 'PUT /po-review/so-settings']);

const V = '/api/v1';
const CANCEL_STATUS = 'Cancelled Shipment - Channel';
/** Re-punch v2 step 1: a reason from the list + a remark on every request. */
const WHY = { reason: 'channel_cancelled_po', note: 'channel cancelled the PO' };
let m: Masters;
let admin: TestLogin;
let reviewer: TestLogin;

const processedPo = async (poNumber: string): Promise<Upload> => {
  const u = await runPo(bigBasketPo(m, { po_number: poNumber }));
  expect(u.status).toBe('completed');
  // verified (the CSV is locked until then): what a PO in Uniware went through
  await api().post(`${V}/po-verify/verify`).set('Cookie', reviewer.cookie).send({ uploadIds: [u.id] }).expect(200);
  return u;
};
const ask = (u: Upload, body: Record<string, unknown>, who = reviewer) => api().post(`${V}/po-review/${u.id}/cancel`).set('Cookie', who.cookie).send(body);
const repunch = (u: Upload) => api().post(`${V}/po-review/${u.id}/repunch`).set('Cookie', reviewer.cookie).send({ reason: 'wrong_sku_or_quantity', note: 'qty typed wrong' });
const decide = (id: string, action: 'approve' | 'reject', who = admin) =>
  api().post(`${V}/approvals/po-reviews/${id}/${action}`).set('Cookie', who.cookie).send({ remark: 'ok' });
const csv = (u: Upload) => api().get(`${V}/po-review/${u.id}/uniware-csv`).set('Cookie', reviewer.cookie);
const poOf = async (u: Upload) => {
  const [x] = await rows<{ po_uid: string }>('SELECT po_uid FROM po_uploads WHERE id = ?', [u.id]);
  return (await rows<{ uid: string; orderNo1: string; statusPlanning: string | null; statusWarehouse: string | null }>(
    'SELECT uid, orderNo1, statusPlanning, statusWarehouse FROM master_purchase_orders WHERE uid = ?', [x.po_uid]))[0];
};
const cancels = (u: Upload) =>
  rows<{ id: string; action: string; status: string; how: string | null; sale_order_code: string; new_code: string | null }>(
    'SELECT id, action, status, how, sale_order_code, new_code FROM uniware_cancels WHERE upload_id = ? ORDER BY id', [u.id]);
/** What the PO sync would have stored for the PO's code. */
const uniwareSays = async (u: Upload, status: string, dispatched = false) => {
  const po = await poOf(u);
  await insert('po_uniware_state', { po_uid: po.uid, so_code: po.orderNo1, so_status: status, fully_dispatched: dispatched ? 1 : 0, qty_dispatched: dispatched ? 5 : 0, view_hash: 'x', changed_at: new Date() });
};
const seedStatuses = async () => {
  for (const stage of ['planning', 'warehouse']) {
    const [have] = await rows<{ n: number }>('SELECT COUNT(*) n FROM master_shipment_statuses WHERE stage = ? AND value = ?', [stage, CANCEL_STATUS]);
    if (!Number(have.n)) await insert('master_shipment_statuses', { stage, value: CANCEL_STATUS, sort_order: 4, is_active: 1, source: 'manual' });
  }
};

beforeEach(async () => {
  await resetDb();
  await grantCapability(['operations-executive', 'operations-manager'], 'po-verify:verify');
  m = await seedMasters();
  await seedStatuses();
  admin = await loginAs('admin');
  reviewer = await loginAs('operations-executive');
});
afterAll(closeDb);

describe('cancel', () => {
  it('editor asks with a PO Overview cancel status; viewer 403, bad status 400; one at a time', async () => {
    const u = await processedPo('IRA96000001');
    const viewer = await loginAs('viewer');
    expect((await ask(u, { status: CANCEL_STATUS, ...WHY }, viewer)).status).toBe(403);
    const fields = (await ask(u, {})).body.error.details.map((p: { field: string }) => p.field);
    expect(fields).toEqual(expect.arrayContaining(['status', 'reason', 'note']));
    expect((await ask(u, { status: CANCEL_STATUS, reason: 'wrong_facility', note: 'x' })).status).toBe(400); // re-punch only reason
    expect((await ask(u, { status: 'Dispatched', ...WHY })).body.error.code).toBe('SO_CANCEL_STATUS_INVALID');
    const asked = (await ask(u, { status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
    expect(asked.status).toBe('pending');
    expect((await ask(u, { status: CANCEL_STATUS, ...WHY })).body.error.code).toBe('REPUNCH_PENDING');
    const a = (await api().get(`${V}/approvals/po-reviews?status=pending&kind=cancel`).set('Cookie', admin.cookie).expect(200)).body;
    expect(a.data[0]).toMatchObject({ kind: 'cancel', cancel: { status: CANCEL_STATUS, ...WHY } });
    expect(a.meta.canDecideSo).toBe(true);
    expect((await api().get(`${V}/po-review/${u.id}/repunch`).set('Cookie', reviewer.cookie)).body.data.cancelStatuses).toContain(CANCEL_STATUS);
  });

  it('approve: PO closed with the status (History), never in Uniware = not needed, CSV locked for good', async () => {
    const u = await processedPo('IRA96000002');
    const { submissionId } = (await ask(u, { status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
    const done = (await decide(submissionId, 'approve').expect(200)).body.data;
    expect(done.uniware).toBe('not_needed');
    const po = await poOf(u);
    expect(po).toMatchObject({ statusPlanning: CANCEL_STATUS, statusWarehouse: CANCEL_STATUS });
    const logs = await rows<{ f: string }>('SELECT field_name f FROM shipment_logs WHERE shipment_uid = ? AND field_name LIKE ?', [po.uid, 'status%']);
    expect(logs.map((l) => l.f).sort()).toEqual(['statusPlanning', 'statusWarehouse']);
    expect(await cancels(u)).toMatchObject([{ action: 'cancel', status: 'not_needed', sale_order_code: po.orderNo1 }]);
    expect((await csv(u)).body.error.code).toBe('SO_CLOSED');
    expect((await ask(u, { status: CANCEL_STATUS, ...WHY })).body.error.code).toBe('SO_CLOSED');
    const item = (await api().get(`${V}/po-review?status=completed`).set('Cookie', reviewer.cookie)).body.data.find((i: { uploadId: string }) => i.uploadId === u.id);
    expect(item.soAction).toMatchObject({ action: 'cancel' });
  });

  it('reject: nothing changes', async () => {
    const u = await processedPo('IRA96000003');
    const before = await poOf(u);
    const { submissionId } = (await ask(u, { status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
    await decide(submissionId, 'reject').expect(200);
    expect(await poOf(u)).toEqual(before);
    expect(await cancels(u)).toEqual([]);
  });

  it('dispatched in Uniware: no cancel, no re-punch', async () => {
    const u = await processedPo('IRA96000004');
    await uniwareSays(u, 'PROCESSING', true);
    expect((await ask(u, { status: CANCEL_STATUS, ...WHY })).body.error.code).toBe('SO_DISPATCHED');
    expect((await repunch(u)).body.error.code).toBe('SO_DISPATCHED');
  });
});

describe('who decides', () => {
  it('re-punch v2: the stage manager decides (not COPT); COPT ticks cancelled by hand', async () => {
    const u = await processedPo('IRA96000011');
    // not read in Uniware yet -> Operations Manager part
    const asked = (await ask(u, { status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
    expect(asked.waitingFor).toEqual(['ops']);
    const copt = await loginAs('viewer');
    await insert('user_page_permissions', { user_id: copt.userId, page_slug: '/approvals', access_level: 'editor' });
    await (await db()).query("UPDATE users SET po_team = 'copt' WHERE id = ?", [copt.userId]);
    forgetSessions();
    expect((await decide(asked.submissionId, 'approve', copt)).body.error.code).toBe('NOT_SO_STAGE_APPROVER');
    const wh = await loginAs('warehouse-manager');
    expect((await decide(asked.submissionId, 'approve', wh)).body.error.code).toBe('NOT_SO_STAGE_APPROVER');
    const ops = await loginAs('operations-manager');
    expect((await decide(asked.submissionId, 'approve', ops).expect(200)).body.data.status).toBe('approved');
    expect(canDecideSoAction({ roles: ['viewer'], user: { id: 1, email: 'x', poTeam: 'copt' } })).toBe(true);
    expect(canDecideSoAction({ roles: ['viewer'], user: { id: 1, email: 'x', poTeam: 'warehouse' } })).toBe(false);
  });

  it('order in processing (last sync) -> the Warehouse Manager decides, only for their own warehouse', async () => {
    const u = await processedPo('IRA96000012');
    await uniwareSays(u, 'PROCESSING');
    const asked = (await ask(u, { status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
    expect(asked.waitingFor).toEqual(['warehouse']);
    const ops = await loginAs('operations-manager');
    expect((await decide(asked.submissionId, 'approve', ops)).body.error.code).toBe('NOT_SO_STAGE_APPROVER');
    const other = await loginAs('warehouse-manager');
    const [f] = await rows<{ id: number }>("SELECT id FROM master_facilities WHERE code <> ? LIMIT 1", [m.facilityCode]);
    if (f) {
      await insert('user_facilities', { user_id: other.userId, facility_id: f.id });
      expect((await decide(asked.submissionId, 'approve', other)).body.error.code).toBe('NOT_SO_STAGE_APPROVER');
    }
    const wh = await loginAs('warehouse-manager');
    const list = (await api().get(`${V}/approvals/po-reviews`).set('Cookie', wh.cookie).expect(200)).body;
    expect(list.data.find((i: { id: string }) => i.id === asked.submissionId)).toMatchObject({ myParts: ['warehouse'], soApproval: { stage: { parts: ['warehouse'] } } });
    expect((await decide(asked.submissionId, 'approve', wh).expect(200)).body.data.status).toBe('approved');
  });

  it('two parts: the first approval waits for the other; one rejection rejects the whole request', async () => {
    const twoParts = async (u: Upload) => {
      const { submissionId } = (await ask(u, { status: CANCEL_STATUS, ...WHY }).expect(200)).body.data;
      const [s] = await rows<{ fixes: string | Record<string, unknown> }>('SELECT fixes FROM po_review_submissions WHERE id = ?', [submissionId]);
      const f = (typeof s.fixes === 'string' ? JSON.parse(s.fixes) : s.fixes) as { approval: { parts: unknown[]; stage: { parts: string[] } } };
      f.approval.stage.parts = ['ops', 'warehouse'];
      f.approval.parts = ['ops', 'warehouse'].map((part) => ({ part, status: 'pending', byId: null, by: null, at: null, remark: null }));
      await (await db()).query('UPDATE po_review_submissions SET fixes = ? WHERE id = ?', [JSON.stringify(f), submissionId]);
      return submissionId as string;
    };
    const ops = await loginAs('operations-manager');
    const wh = await loginAs('warehouse-manager');
    const a = await twoParts(await processedPo('IRA96000013'));
    expect((await decide(a, 'approve', ops).expect(200)).body.data).toMatchObject({ status: 'pending', approvedParts: ['ops'], waitingFor: ['warehouse'] });
    expect((await decide(a, 'approve', ops)).body.error.code).toBe('NOT_SO_STAGE_APPROVER');
    // the order is still not read in Uniware: the last approval runs the cancel
    expect((await decide(a, 'approve', wh).expect(200)).body.data.status).toBe('approved');
    const b = await twoParts(await processedPo('IRA96000014'));
    await decide(b, 'approve', ops).expect(200);
    expect((await decide(b, 'reject', wh).expect(200)).body.data.status).toBe('rejected');
    // bells: the warehouse manager heard of the request, the requester of the rejection
    const [n] = await rows<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE to_user_id = ?', [reviewer.userId]);
    expect(Number(n.n)).toBeGreaterThan(0);
  });
});


describe('re-punch + the Uniware cancel', () => {
  it('in Uniware: approve -> new code locked until cancelled by hand, then free', async () => {
    const u = await processedPo('IRA96000021');
    await csv(u).expect(200); // CSV taken: may be in Uniware
    const old = (await poOf(u)).orderNo1;
    const { submissionId } = (await repunch(u).expect(200)).body.data;
    await decide(submissionId, 'approve').expect(200);
    expect((await poOf(u)).orderNo1).toBe(`${old}_1`);
    const [row] = await cancels(u);
    expect(row).toMatchObject({ action: 'repunch', status: 'by_hand', sale_order_code: old, new_code: `${old}_1` });
    expect((await csv(u)).body.error.code).toBe('SO_CANCEL_WAITING');
    expect((await repunch(u)).body.error.code).toBe('SO_CANCEL_WAITING');
    expect((await api().post(`${V}/po-review/so-cancels/${row.id}/cancelled-by-hand`).set('Cookie', reviewer.cookie)).body.error.code).toBe('NOT_COPT_APPROVER');
    await api().post(`${V}/po-review/so-cancels/${row.id}/cancelled-by-hand`).set('Cookie', admin.cookie).expect(200);
    expect((await cancels(u))[0]).toMatchObject({ status: 'cancelled', how: 'ticked_by_hand' });
    expect((await csv(u).expect(200)).text).toContain(`${old}_1`);
    expect((await api().post(`${V}/po-review/so-cancels/${row.id}/cancelled-by-hand`).set('Cookie', admin.cookie)).body.error.code).toBe('SO_CANCEL_NOT_OPEN');
  });

  it('already CANCELLED in Uniware: badge in Processed, re-punch needs no cancel step', async () => {
    const u = await processedPo('IRA96000022');
    await csv(u).expect(200);
    await uniwareSays(u, 'CANCELLED');
    const item = (await api().get(`${V}/po-review?status=completed`).set('Cookie', reviewer.cookie)).body.data.find((i: { uploadId: string }) => i.uploadId === u.id);
    expect(item.uniwareCancelled).toMatchObject({ code: (await poOf(u)).orderNo1 });
    const { submissionId } = (await repunch(u).expect(200)).body.data;
    await decide(submissionId, 'approve').expect(200);
    expect((await cancels(u))[0]).toMatchObject({ status: 'cancelled', how: 'seen_in_uniware' });
    await csv(u).expect(200);
  });
});

describe('Settings > Sale orders (switches)', () => {
  const settings = (who: TestLogin) => api().get(`${V}/po-review/so-settings`).set('Cookie', who.cookie);
  const setTo = (body: Record<string, unknown>, who = admin) => api().put(`${V}/po-review/so-settings`).set('Cookie', who.cookie).send(body);

  it('everyone with the page reads them (all on at first); only admin / developer change them; bad values 400; history kept', async () => {
    expect((await settings(reviewer).expect(200)).body.data).toMatchObject({ repunchEnabled: true, repunchApproval: true, cancelEnabled: true, cancelApproval: true });
    expect((await setTo({ cancelEnabled: false }, reviewer)).status).toBe(403);
    expect((await setTo({ cancelEnabled: 'no' })).body.error.details.map((p: { field: string }) => p.field)).toContain('cancelEnabled');
    expect((await setTo({})).status).toBe(400);
    const s = (await setTo({ cancelEnabled: false, repunchApproval: false }).expect(200)).body.data;
    expect(s).toMatchObject({ cancelEnabled: false, repunchApproval: false, repunchEnabled: true, cancelApproval: true, updatedBy: admin.email });
    expect(s.history.map((h: { field: string }) => h.field).sort()).toEqual(['cancelEnabled', 'repunchApproval']);
  });

  it('switched off: the request is refused (409 SO_ACTION_OFF) and the panel says which are off', async () => {
    const u = await processedPo('IRA96000101');
    await setTo({ cancelEnabled: false, repunchEnabled: false }).expect(200);
    expect((await ask(u, { status: CANCEL_STATUS, ...WHY })).body.error.code).toBe('SO_ACTION_OFF');
    expect((await repunch(u)).body.error.code).toBe('SO_ACTION_OFF');
    const view = (await api().get(`${V}/po-review/${u.id}/repunch`).set('Cookie', reviewer.cookie).expect(200)).body.data;
    expect(view.settings).toMatchObject({ cancelEnabled: false, repunchEnabled: false });
    await setTo({ cancelEnabled: true }).expect(200);
    expect((await ask(u, { status: CANCEL_STATUS, ...WHY }).expect(200)).body.data.status).toBe('pending');
  });

  it('approval off: a decider acts at once; anyone else still waits in Approvals', async () => {
    await setTo({ cancelApproval: false, repunchApproval: false }).expect(200);
    const a = await processedPo('IRA96000102');
    expect((await ask(a, { status: CANCEL_STATUS, ...WHY }).expect(200)).body.data.status).toBe('pending');
    const b = await processedPo('IRA96000103');
    const done = (await ask(b, { status: CANCEL_STATUS, ...WHY }, admin).expect(200)).body.data;
    expect(done).toMatchObject({ status: 'approved', direct: true });
    expect((await poOf(b)).statusPlanning).toBe(CANCEL_STATUS);
    const [sub] = await rows<{ status: string; decision_remark: string }>('SELECT status, decision_remark FROM po_review_submissions WHERE id = ?', [done.submissionId]);
    expect(sub).toMatchObject({ status: 'approved', decision_remark: SO_SETTINGS.AUTO_REMARK });
    const c = await processedPo('IRA96000104');
    const before = (await poOf(c)).orderNo1;
    const r = (await api().post(`${V}/po-review/${c.id}/repunch`).set('Cookie', admin.cookie).send({ reason: 'wrong_sku_or_quantity', note: 'qty typed wrong' }).expect(200)).body.data;
    expect(r).toMatchObject({ status: 'approved', direct: true, saleOrderCode: `${before}_1` });
    expect((await poOf(c)).orderNo1).toBe(`${before}_1`);
  });
});

describe('workers (fake Uniware)', () => {
  /** A Uniware that knows one order, cancels it on the cancel call, and records the calls. */
  const fakeUniware = (code: string, status = 'PROCESSING') => {
    const calls: { path: string; body: Record<string, unknown> }[] = [];
    let state = status;
    const api: UniwarePoster = {
      post: <T extends Record<string, unknown>>(path: string, body: unknown) => {
        calls.push({ path, body: body as Record<string, unknown> });
        if (path === SO_CANCEL.CANCEL_SO) state = 'CANCELLED';
        if (path === PO_UNIWARE_SYNC.GET_SO) return Promise.resolve({ successful: true, saleOrderDTO: { code, status: state, saleOrderItems: [], shippingPackages: [] } } as unknown as T);
        return Promise.resolve({ successful: true } as unknown as T);
      },
    };
    return { api, calls, setState: (s: string) => { state = s; } };
  };

  it('API round: reads first, cancels, reads back -> cancelled by the API', async () => {
    const u = await processedPo('IRA96000031');
    await csv(u).expect(200);
    const old = (await poOf(u)).orderNo1;
    const { submissionId } = (await repunch(u).expect(200)).body.data;
    await decide(submissionId, 'approve').expect(200);
    await (await db()).query("UPDATE uniware_cancels SET status = 'queued' WHERE upload_id = ?", [u.id]);
    const fake = fakeUniware(old);
    await runCancelRound(fake.api);
    expect(fake.calls.map((c) => c.path)).toEqual([PO_UNIWARE_SYNC.GET_SO, SO_CANCEL.CANCEL_SO, PO_UNIWARE_SYNC.GET_SO]);
    expect(fake.calls[1].body).toMatchObject({ saleOrderCode: old, cancelledBySeller: true });
    expect((await cancels(u))[0]).toMatchObject({ status: 'cancelled', how: 'api' });
  });

  it('API round: dispatched there -> waits for a hand cancel, nothing sent', async () => {
    const u = await processedPo('IRA96000032');
    await csv(u).expect(200);
    const old = (await poOf(u)).orderNo1;
    const { submissionId } = (await repunch(u).expect(200)).body.data;
    await decide(submissionId, 'approve').expect(200);
    await (await db()).query("UPDATE uniware_cancels SET status = 'queued' WHERE upload_id = ?", [u.id]);
    const fake = fakeUniware(old);
    fake.api.post = <T extends Record<string, unknown>>(path: string) => {
      fake.calls.push({ path, body: {} });
      return Promise.resolve({ saleOrderDTO: { code: old, status: 'PROCESSING', saleOrderItems: [], shippingPackages: [{ code: 'P1', status: 'DISPATCHED' }] } } as unknown as T);
    };
    await runCancelRound(fake.api);
    expect(fake.calls.map((c) => c.path)).toEqual([PO_UNIWARE_SYNC.GET_SO]);
    expect((await cancels(u))[0]).toMatchObject({ status: 'by_hand' });
  });

  it('check round: a hand cancel seen in Uniware is confirmed', async () => {
    const u = await processedPo('IRA96000033');
    await csv(u).expect(200);
    const old = (await poOf(u)).orderNo1;
    const { submissionId } = (await repunch(u).expect(200)).body.data;
    await decide(submissionId, 'approve').expect(200);
    const fake = fakeUniware(old);
    expect((await runCancelCheckRound(fake.api)).confirmed).toBe(0);
    fake.setState('CANCELLED');
    expect((await runCancelCheckRound(fake.api, new Date(Date.now() + 60 * 60_000))).confirmed).toBe(1);
    expect((await cancels(u))[0]).toMatchObject({ status: 'cancelled', how: 'seen_in_uniware' });
  });
});

describe('bulk CSV channel swap', () => {
  it('changes only the Channel column, on every line', () => {
    const csv = 'Sale Order Code,Channel,Item\nerp_1,Mcaff_Marketing,"Scrub, 100g"\nerp_1,Mcaff_Marketing,Mcaff_Marketing\n';
    expect(csvWithChannel(csv, 'Marketing')).toBe('Sale Order Code,Channel,Item\nerp_1,Marketing,"Scrub, 100g"\nerp_1,Marketing,Mcaff_Marketing\n');
    expect(() => csvWithChannel('A,B\n1,2\n', 'Marketing')).toThrow('no Channel column');
  });
});

describe('bulk CSV code swap', () => {
  it('replaces whole cells only', () => {
    const csv = 'Sale Order Code,Item\nerp_mkt_20261214110,MCaf1\n"erp_mkt_20261214110",x erp_mkt_20261214110y\n';
    expect(csvWithCode(csv, 'erp_mkt_20261214110', 'erp_mkt_20261214110_1'))
      .toBe('Sale Order Code,Item\nerp_mkt_20261214110_1,MCaf1\n"erp_mkt_20261214110_1",x erp_mkt_20261214110y\n');
  });
});
