import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addStock, setChannelStock, type ChannelStock } from '../../src/modules/po-working/opw-channel-cover';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Decide per SKU: one dispatch per PO, never a split. The PO's final action follows from its SKUs (a wait holds the whole PO),
 * anything not recommended needs a reason + remark, one SKU on many POs keeps the other SKUs, preview writes nothing.
 */
covers(['GET /po-working/sku-decisions/pos/:uid', 'POST /po-working/sku-decisions', 'POST /po-working/sku-decisions/sku']);

const V = '/api/v1/po-working';
const today = istToday();
const at = (n: number) => addDays(today, n);
let editor: TestLogin, viewer: TestLogin, runId: number;

const line = (sku: string, remaining: number, now: number, coming: unknown[] = [], transfers: unknown[] = []) => ({ sku, remaining, unitPrice: 10, mrp: 20, now, coming, transfers, short: 0 });
const enginePo = (uid: number, tag: string, recommended: string, lines: unknown[]) => insert('opw_engine_pos', {
  run_id: runId, po_uid: uid, po_number: `PO-${uid}`, facility_code: 'MUM_WAREHOUSE2', tag, recommended, dispatch_day: null, mode: null,
  remaining_units: 0, remaining_value: 0, send_units: 0, send_value: 0, loss_value: 0, detail: JSON.stringify({ lastDispatch: at(9), lines, options: [] }),
});
const one = (body: Record<string, unknown>, who = editor) => api().post(`${V}/sku-decisions`).set('Cookie', who.cookie).send({ runId, uid: 1, skus: [], ...body });
const sku = (body: Record<string, unknown>, who = editor) => api().post(`${V}/sku-decisions/sku`).set('Cookie', who.cookie).send({ runId, sku: 'SKU-A', choice: 'ship', uids: [1, 2], ...body });
const WHY = { reason: 'Other', remark: 'asked by the channel' };

beforeEach(async () => {
  await resetDb();
  setChannelStock(new Map());
  editor = await loginAs('operations-manager');
  viewer = await loginAs('viewer');
  const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
  runId = await insert('opw_engine_runs', { load_id: load, data_day: today, run_day: today, status: 'done', trigger_source: 'script' });
  await enginePo(1, 'short', 'cancel_short', [line('SKU-A', 40, 10, [{ day: at(3), qty: 20, what: 'purchase', ref: null }]), line('SKU-B', 5, 5)]);
  await enginePo(2, 'transfer', 'transfer', [line('SKU-A', 30, 0, [], [{ from: 'GGN_WAREHOUSE', qty: 30 }]), line('SKU-C', 8, 8)]);
  await enginePo(3, 'done', 'allocate', [line('SKU-A', 0, 0)]);
});
afterAll(closeDb);

describe('decide per SKU', () => {
  it('access and bad values', async () => {
    await api().get(`${V}/sku-decisions/pos/1`).expect(401);
    await one({}, viewer).expect(403);
    await sku({}, viewer).expect(403);
    await api().get(`${V}/sku-decisions/pos/999`).set('Cookie', viewer.cookie).expect(404);
    await one({ skus: [{ sku: 'SKU-A', choice: 'split' }], ...WHY }).expect(400); // there is no split
    await one({ skus: [{ sku: 'SKU-A', choice: 'transfer' }], ...WHY }).expect(400); // no transfer for it
    await one({ runId: runId + 1 }).expect(409);
    await sku({ choice: 'split' }).expect(400);
    expect(await count('opw_final_actions')).toBe(0);
  });

  it('shows every choice with what it sends and loses', async () => {
    const d = (await api().get(`${V}/sku-decisions/pos/1`).set('Cookie', viewer.cookie).expect(200)).body.data;
    const a = d.skus.find((s: { sku: string }) => s.sku === 'SKU-A');
    expect(a.recommended).toBe('ship');
    expect(a.options.map((o: { choice: string; send: number; cancel: number; loss: number }) => [o.choice, o.send, o.cancel, o.loss])).toEqual([['ship', 10, 30, 300], ['hold', 30, 10, 100], ['cancel', 0, 40, 400]]);
  });

  it('as recommended = no reason; the choices are kept per SKU', async () => {
    const f = (await one({}).expect(201)).body.data.final;
    expect(f).toMatchObject({ action: 'cancel_short', isOverride: false, lossValue: 300 });
    expect((await rows('SELECT * FROM opw_final_action_skus ORDER BY id')).map((r) => [r.sku_code, r.choice, r.send_qty, r.cancel_qty])).toEqual([['SKU-A', 'ship', 10, 30], ['SKU-B', 'ship', 5, 0]]);
  });

  it('one SKU that waits holds the whole PO, with a reason', async () => {
    await one({ skus: [{ sku: 'SKU-A', choice: 'hold' }] }).expect(400);
    const f = (await one({ skus: [{ sku: 'SKU-A', choice: 'hold' }], ...WHY }).expect(201)).body.data.final;
    expect(f).toMatchObject({ action: 'hold', holdUntil: at(3), isOverride: true, lossValue: 100 });
    const d = (await api().get(`${V}/sku-decisions/pos/1`).set('Cookie', editor.cookie).expect(200)).body.data;
    expect(d.skus.find((s: { sku: string }) => s.sku === 'SKU-A').saved).toBe('hold');
  });

  it('an SKU cancelled earlier (no stock kept for it) still shows Cancel and can be undone', async () => {
    await enginePo(4, 'short', 'cancel_short', [{ ...line('SKU-A', 40, 0), cancelChosen: true }, line('SKU-B', 5, 5)]);
    const d = (await api().get(`${V}/sku-decisions/pos/4`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(d.skus.find((s: { sku: string }) => s.sku === 'SKU-A').options.map((o: { choice: string }) => o.choice)).toEqual(['ship', 'cancel']);
    const f = (await one({ uid: 4 }).expect(201)).body.data.final;
    expect(f.action).toBe('cancel_short');
  });

  it('a PO that would send nothing is refused', async () => {
    await one({ skus: [{ sku: 'SKU-A', choice: 'cancel' }, { sku: 'SKU-B', choice: 'cancel' }], ...WHY }).expect(400);
    expect(await count('opw_final_actions')).toBe(0);
  });

  it('one SKU on many POs: preview writes nothing, the other SKUs keep their choice', async () => {
    await one({ skus: [{ sku: 'SKU-B', choice: 'cancel' }], ...WHY }).expect(201);
    const plan = (await sku({ uids: [1, 2, 3], preview: true }).expect(200)).body.data;
    expect(plan).toMatchObject({ pos: 2, send: 10, cancel: 60, loss: 600 });
    expect(plan.skipped).toEqual([expect.objectContaining({ uid: 3 })]);
    expect(await count('opw_final_actions')).toBe(1);
    await sku({ uids: [1, 2] }).expect(200);
    const now = await rows('SELECT * FROM opw_final_actions WHERE is_current = 1 ORDER BY po_uid');
    expect(now.map((r) => [r.po_uid, r.action, r.recall_from]).sort()).toEqual([[1, 'cancel_short', null], [2, 'cancel_short', null]]);
    // read from the table: a cancel runs the engine again in the background, and these POs are only in the first run
    const kept = await rows('SELECT s.choice FROM opw_final_action_skus s JOIN opw_final_actions f ON f.id = s.final_id WHERE f.is_current = 1 AND f.po_uid = 1 AND s.sku_code = ?', ['SKU-B']);
    expect(kept.map((r) => r.choice)).toEqual(['cancel']);
  });

  it('channel stock: on hand and on the way are added per channel, our warehouses are left out', () => {
    const m = new Map<string, ChannelStock>();
    addStock('Split2 SKU,Channel Name,Stock Type,Final Units\nSKU-A,Nykaa,SOH,10\nSKU-A,Nykaa,Dispatched,5\nSKU-A,Nykaa,Working,99\nSKU-A,MUMMWH,SOH,500\n', m);
    expect([...m.values()]).toEqual([{ onHand: 10, onWay: 5 }]);
  });
});
