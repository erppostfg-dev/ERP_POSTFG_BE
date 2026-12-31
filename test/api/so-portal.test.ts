import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { remindWaiting } from '../../src/modules/so-actions/so-approval.service';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';
import { s3Objects } from '../helpers/fake-s3';
import { covers } from '../helpers/routes';

/*
 * Re-punch v2 step 2 (2026-12-23, PM point 9): from the Bulk portal the order's team / approver asks to cancel a placed
 * order or change one receiver's sale order (lower qty / remove a line) -> the same approval as in POST FG (stage,
 * Operations Manager, bells); a change approved = lines lowered, saved PO + CSV made again under the next code.
 * Also: Settings > Sale orders switches (portal button, bell, email) and the 24 h reminder.
 */
covers(['POST /bulk-orders/:id/so-request', 'GET /bulk-orders/:id/so-requests']);

const V = '/api/v1/bulk-orders';
const T = '/api/v1/po-review/bulk-orders';
const WH = 'MUM_WAREHOUSE2';
const TOMORROW = new Date(Date.now() + 5.5 * 3600_000 + 86_400_000).toISOString().slice(0, 10);
const ORDER = {
  type: 'marketing', brand: 'mCaffeine', orderedBy: 'Brand team', receiverName: 'Ravi Kumar', receiverPhone: '+91 98765-43210',
  address: { line: '12, MG Road, Andheri East', city: 'Mumbai', state: 'Maharashtra', pincode: '400069' },
  neededBy: TOMORROW, mode: 'Regular', priority: 'Normal', lines: [{ pepCode: 'SKU_A', qty: 10 }, { pepCode: 'SKU_B', qty: 3 }],
};
const CANCEL_STATUS = 'Cancelled Shipment - Channel';

let mkt: TestLogin;
let approver: TestLogin;
let opsExec: TestLogin;
let admin: TestLogin;

/** A Marketing order approved + its sale order made by our team. */
const placed = async (): Promise<{ id: string; poNumber: string; code: string }> => {
  const o = (await api().post(V).set('Cookie', mkt.cookie).send(ORDER).expect(201)).body.data as { id: string; poNumber: string };
  await api().post(`${V}/${o.id}/approve`).set('Cookie', approver.cookie).send({}).expect(200);
  const done = (await api().post(`${T}/${o.id}/process`).set('Cookie', opsExec.cookie).send({ facilityCode: WH, uniwareChannel: 'JIVA', customerCode: 'C1' }).expect(200)).body.data;
  return { ...o, code: (done.saleOrder as { code: string }).code };
};
const ask = (who: TestLogin, id: string, body: Record<string, unknown>) => api().post(`${V}/${id}/so-request`).set('Cookie', who.cookie).send(body);
const decide = (id: string, who: TestLogin) => api().post(`/api/v1/approvals/po-reviews/${id}/approve`).set('Cookie', who.cookie).send({ remark: 'ok' });

beforeEach(async () => {
  await resetDb();
  const now = new Date();
  await insert('master_skus', { pep_code: 'SKU_A', brand_name: 'mCaffeine', product_name: 'Coffee Body Scrub 100g', mrp: 100, is_active: 1, bulk_orderable: 1, created_at: now, updated_at: now });
  await insert('master_skus', { pep_code: 'SKU_B', brand_name: 'mCaffeine', product_name: 'Coffee Face Wash 100ml', mrp: 349, is_active: 1, bulk_orderable: 1, created_at: now, updated_at: now });
  await insert('master_facilities', { code: WH, name: 'Bhiwandi', entity: 'PEP', state: 'Maharashtra', is_active: 1, intransit_type: 'MWH', source: 'manual', uniware_export: 0 });
  const [have] = await rows<{ n: number }>("SELECT COUNT(*) n FROM master_shipment_statuses WHERE stage = 'planning' AND value = ?", [CANCEL_STATUS]);
  if (!Number(have.n)) await insert('master_shipment_statuses', { stage: 'planning', value: CANCEL_STATUS, sort_order: 4, is_active: 1, source: 'manual' });
  await rows('UPDATE bulk_type_settings SET approval_over_units = 0');
  mkt = await loginAs('bulk-marketing');
  approver = await loginAs('bulk-approver');
  opsExec = await loginAs('operations-executive');
  admin = await loginAs('admin');
});
afterAll(closeDb);

describe('POST_FG re-punch: another Uniware channel (2026-12-31)', () => {
  const R = '/api/v1/po-review';
  it('the wrong channel is replaced on the order, its address row, the CSV and the timeline; the new code carries it', async () => {
    const o = await placed();
    const [b] = await rows<{ upload_id: string; uniware_channel: string }>('SELECT upload_id, uniware_channel FROM bulk_orders WHERE id = ?', [o.id]);
    const view = (await api().get(`${R}/${b.upload_id}/repunch`).set('Cookie', opsExec.cookie).expect(200)).body.data;
    expect(view.uniwareChannel).toBe(b.uniware_channel);
    expect(view.channelOptions).toContain('OTHER_B2B');
    // small letters are saved as Uniware spells it
    const body = { reason: view.reasons[0].value, note: 'wrong channel', uniwareChannel: 'other_b2b' };
    await api().post(`${R}/${b.upload_id}/repunch/check`).set('Cookie', opsExec.cookie).send(body).expect(200);
    const asked = (await api().post(`${R}/${b.upload_id}/repunch`).set('Cookie', opsExec.cookie).send(body).expect(200)).body.data;
    const [before] = await rows<{ uniware_channel: string }>('SELECT uniware_channel FROM bulk_orders WHERE id = ?', [o.id]);
    expect(before.uniware_channel).toBe(b.uniware_channel); // only on approval
    await decide(asked.submissionId, admin).expect(200);
    const [after] = await rows<{ uniware_channel: string; sale_order_code: string }>('SELECT uniware_channel, sale_order_code FROM bulk_orders WHERE id = ?', [o.id]);
    expect(after).toEqual({ uniware_channel: 'OTHER_B2B', sale_order_code: `${o.code}_1` });
    expect((await rows<{ c: string }>('SELECT uniware_channel c FROM bulk_customers')).map((x) => x.c)).toEqual(['OTHER_B2B']);
    const csv = [...s3Objects(`bulk-orders/${o.poNumber}/`).entries()].filter(([k]) => k.endsWith('.csv')).map(([, v]) => v).find((v) => v.includes(`${o.code}_1`))!;
    expect(csv).toContain('OTHER_B2B');
    expect(csv.split('\n').slice(1).some((l) => l.split(',').includes(b.uniware_channel))).toBe(false);
    const [ev] = await rows<{ note: string }>("SELECT note FROM bulk_order_events WHERE order_id = ? AND action = 'so_repunched'", [o.id]);
    expect(ev.note).toContain('OTHER_B2B');
  });
});

describe('portal: ask to cancel / change a placed order', () => {
  it('cancel: the team asks, Operations Manager approves, the order shows the request; checks and switch', async () => {
    const o = await placed();
    // no reason / remark -> 400; an order without a sale order -> 409; POST_FG-only person -> 403
    expect((await ask(mkt, o.id, { action: 'cancel' }).expect(400)).body.error.details.map((d: { field: string }) => d.field)).toEqual(expect.arrayContaining(['reason', 'note']));
    const fresh = (await api().post(V).set('Cookie', mkt.cookie).send(ORDER).expect(201)).body.data as { id: string };
    expect((await ask(mkt, fresh.id, { action: 'cancel', reason: 'order_changed', note: 'x' })).body.error.code).toBe('SO_PORTAL_NO_SALE_ORDER');
    await ask(opsExec, o.id, { action: 'cancel', reason: 'order_changed', note: 'x' }).expect(403);

    const res = (await ask(mkt, o.id, { action: 'cancel', reason: 'order_changed', note: 'event postponed' }).expect(200)).body.data;
    expect(res).toEqual([expect.objectContaining({ saleOrderCode: o.code, status: 'pending', waitingFor: ['ops'] })]);
    const list = (await api().get(`${V}/${o.id}/so-requests`).set('Cookie', mkt.cookie).expect(200)).body.data;
    expect(list[0]).toMatchObject({ action: 'cancel', status: 'pending', reason: 'Order changed by customer or channel', note: 'event postponed', waitingFor: ['ops'] });
    // the requester is a portal person: the bell links to nothing in POST FG (null), the Operations Manager gets one too
    const ops = await loginAs('operations-manager');
    await decide(res[0].submissionId, ops).expect(200);
    expect((await api().get(`${V}/${o.id}/so-requests`).set('Cookie', mkt.cookie).expect(200)).body.data[0].status).toBe('approved');
    const [mine] = await rows<{ link: string | null }>('SELECT link FROM notices WHERE to_user_id = ? ORDER BY id DESC LIMIT 1', [mkt.userId]);
    expect(mine.link).toBeNull();

    // Settings > Sale orders: portal requests off -> 403
    await api().put('/api/v1/po-review/so-settings').set('Cookie', admin.cookie).send({ portalRequests: false }).expect(200);
    const o2 = await placed();
    expect((await ask(mkt, o2.id, { action: 'cancel', reason: 'order_changed', note: 'x' }).expect(403)).body.error.code).toBe('SO_PORTAL_OFF');
  });

  it('change: lower one line on approval -> lines, saved PO and CSV under the next code', async () => {
    const o = await placed();
    expect((await ask(mkt, o.id, { action: 'change', reason: 'wrong_sku_or_quantity', note: 'less needed', lines: [{ lineNo: 1, qty: 10 }] })).body.error.code).toBe('SO_PORTAL_BAD_LINES');
    expect((await ask(mkt, o.id, { action: 'change', reason: 'wrong_sku_or_quantity', note: 'x', removeLines: [1, 2] })).body.error.code).toBe('SO_PORTAL_BAD_LINES');
    const res = (await ask(mkt, o.id, { action: 'change', reason: 'wrong_sku_or_quantity', note: 'less needed', lines: [{ lineNo: 1, qty: 4 }], removeLines: [2] }).expect(200)).body.data;
    await decide(res[0].submissionId, admin).expect(200);
    expect(await rows('SELECT line_no, qty FROM bulk_order_lines ORDER BY line_no')).toEqual([{ line_no: 1, qty: 4 }]);
    const [po] = await rows<{ orderNo1: string; poQty: number }>('SELECT orderNo1, (SELECT SUM(qty) FROM details_purchase_orders d WHERE d.shipmentOrderId = o.uid) poQty FROM master_purchase_orders o');
    expect(po.orderNo1).toBe(`${o.code}_1`);
    expect(Number(po.poQty)).toBe(4);
    const csv = [...s3Objects(`bulk-orders/${o.poNumber}/`).entries()].filter(([k]) => k.endsWith('.csv')).map(([, v]) => v).find((v) => v.includes(`${o.code}_1`));
    expect(csv).toBeDefined();
    expect(csv).not.toContain('SKU_B');
    const events = await rows<{ action: string }>('SELECT action FROM bulk_order_events WHERE order_id = ? ORDER BY id', [o.id]);
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(['so_asked', 'so_changed']));
  });
});

describe('messages', () => {
  it('bell off = no notice; one reminder after 24 h, never twice', async () => {
    const o = await placed();
    await api().put('/api/v1/po-review/so-settings').set('Cookie', admin.cookie).send({ notifyBell: false }).expect(200);
    const before = (await rows<{ n: number }>('SELECT COUNT(*) n FROM notices'))[0].n;
    const res = (await ask(mkt, o.id, { action: 'cancel', reason: 'order_changed', note: 'x' }).expect(200)).body.data;
    expect((await rows<{ n: number }>('SELECT COUNT(*) n FROM notices'))[0].n).toBe(before);
    await api().put('/api/v1/po-review/so-settings').set('Cookie', admin.cookie).send({ notifyBell: true }).expect(200);
    await loginAs('operations-manager');
    const later = new Date(Date.now() + 25 * 3_600_000);
    expect(await remindWaiting(new Date())).toBe(0);
    expect(await remindWaiting(later)).toBe(1);
    expect(await remindWaiting(later)).toBe(0);
    const [s] = await rows<{ fixes: string | Record<string, unknown> }>('SELECT fixes FROM po_review_submissions WHERE id = ?', [res[0].submissionId]);
    const f = (typeof s.fixes === 'string' ? JSON.parse(s.fixes) : s.fixes) as { approval: { remindedAt: string | null; portal: boolean } };
    expect(f.approval).toMatchObject({ portal: true, remindedAt: later.toISOString() });
  });
});
