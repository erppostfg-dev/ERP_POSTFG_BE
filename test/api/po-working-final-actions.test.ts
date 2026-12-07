import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { runEngine, type EngineIn, type EnginePoIn } from '../../src/modules/po-working/opw-engine';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working step 7 (2026-12-07): final actions. A decision RECORD only (opw_final_actions): never Uniware or the
 * PO tables. Picking the recommendation = accepted; anything else = override (reason from the settings' list + remark).
 * The save names the run the screen showed (newer run = 409). A new decision switches the old one off (kept = log +
 * accuracy). The engine respects Cancel short qty (that PO keeps only its shelf stock). PO Overview shows it read only.
 */
covers(['POST /po-working/final-actions', 'POST /po-working/final-actions/accept', 'GET /po-working/final-actions/pos/:uid', 'GET /po-working/final-actions/accuracy']);

const today = istToday();
const at = (n: number) => addDays(today, n);

// ---- pure engine -------------------------------------------------------------------------------------------------------
const po = (uid: number, qty: number, deadline: string, extra: Partial<EnginePoIn> = {}): EnginePoIn => ({
  uid, poNumber: `PO${uid}`, warehouse: 'GGN', isMother: true, poType: 'B2B', priority: 1, minFillPct: null, partialAllowed: true,
  deadline, deadlineSource: 'expiry', lanes: [{ mode: 'PTL', days: 3 }], orderedValue: qty * 100, partialPick: false, closedInUniware: false,
  lines: [{ sku: 'A', ordered: qty, done: 0, cancelled: 0, remaining: qty, unitPrice: 100 }], ...extra,
});
const input = (pos: EnginePoIn[]): EngineIn => ({
  today, pos, mothers: ['GGN'],
  pools: new Map([['GGN\u0001A', { fresh: 500, aged: 0 }]]),
  incoming: new Map([['GGN\u0001A', [{ day: at(3), qty: 150, what: 'purchase' as const, ref: 'PO-X' }]]]),
  warehouses: new Map([['GGN', { bufferDays: 1, putawayDays: 1, capacity: null }]]),
  settings: { transferDays: 2, recallCostPerUnit: 6 },
});
const sends = (i: EngineIn) => Object.fromEntries(runEngine(i).pos.map((p) => [p.uid, p]));

describe('engine respects the final action', () => {
  it('Cancel short qty: the PO keeps only its shelf stock, the coming stock goes to the next PO', () => {
    const plain = sends(input([po(1, 600, at(10)), po(2, 100, at(12))]));
    expect(plain[1]).toMatchObject({ recommended: 'hold', sendUnits: 600 });
    expect(plain[2].sendUnits).toBe(50);
    const decided = sends(input([po(1, 600, at(10), { finalAction: 'cancel_short' }), po(2, 100, at(12))]));
    expect(decided[1].lines[0]).toMatchObject({ now: 500 });
    expect(decided[1].lines[0].coming).toEqual([]);
    expect(decided[1].reasons).toEqual(expect.arrayContaining([expect.stringMatching(/^Final action Cancel short qty/)]));
    expect(decided[2].sendUnits).toBe(100);
    // Allocate / Hold keep the PO's place (= no final action)
    const held = sends(input([po(1, 600, at(10), { finalAction: 'hold' }), po(2, 100, at(12))]));
    expect(held[2].sendUnits).toBe(50);
  });
});

// ---- API -------------------------------------------------------------------------------------------------------------
const V = '/api/v1/po-working';
let m: Masters;
let admin: TestLogin;
let viewer: TestLogin;
let mother: number;

const seedPo = async (poNumber: string, qty: number, value: number, extra: Record<string, unknown> = {}) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', facilityId: mother, locationId: m.locationId, poDate: at(-3), labelsLink: at(10),
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel', ...extra,
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: 'SKU1', qty, poValue: value, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const seedStock = async (qty: number) => {
  const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
  await insert('opw_stock_batches', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: 'SKU1', expiry_date: null, kind: 'usable', qty, blocked_qty: 0 });
  return load;
};
const runNow = async () => (await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200)).body.data as { runId: number };
/** Wait until no engine run is going (a Cancel short save runs the engine in the background). */
const settle = async (n: number) => {
  for (let i = 0; i < 50; i++) {
    const all = await rows('SELECT status FROM opw_engine_runs');
    if (all.length >= n && all.every((r) => r.status !== 'running')) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('engine run did not finish');
};
const take = (who: TestLogin, body: Record<string, unknown>) => api().post(`${V}/final-actions`).set('Cookie', who.cookie).send(body);
const fieldsOf = (res: { body: { error: { details: { field: string }[] } } }) => res.body.error.details.map((d) => d.field).sort();

let a: number;
let b: number;
let runId: number;
beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
  await seedStock(60);
  a = await seedPo('FA-A', 50, 5000, { labelsLink: at(6) }); // ready -> allocate
  b = await seedPo('FA-B', 40, 4000, { labelsLink: at(9) }); // short -> cancel short qty (10 on the shelf)
  runId = (await runNow()).runId;
});
afterAll(closeDb);

describe('final actions API', () => {
  it('access: a viewer reads the log and accuracy, only an editor acts', async () => {
    await api().post(`${V}/final-actions`).send({}).expect(401);
    await take(viewer, { uid: b, runId, action: 'cancel_short' }).expect(403);
    await api().post(`${V}/final-actions/accept`).set('Cookie', viewer.cookie).send({ runId, uids: [a] }).expect(403);
    await api().get(`${V}/final-actions/pos/${b}`).set('Cookie', viewer.cookie).expect(200);
    await api().get(`${V}/final-actions/accuracy`).set('Cookie', viewer.cookie).expect(200);
    expect(await count('opw_final_actions')).toBe(0);
  });

  it('the recommendation as final action: saved, on the PO list, PO Overview columns; nothing else written', async () => {
    const before = await rows('SELECT uid, statusPlanning, updatedAt FROM master_purchase_orders ORDER BY uid');
    const res = (await take(admin, { uid: b, runId, action: 'cancel_short', remark: 'ok' }).expect(201)).body.data;
    expect(res.final).toMatchObject({ action: 'cancel_short', actionText: 'Cancel short qty', recommended: 'cancel_short', isOverride: false, reason: null, remark: 'ok', lossValue: 3000 });
    await settle(2); // Cancel short qty runs the engine again
    expect((await rows('SELECT trigger_source FROM opw_engine_runs ORDER BY id')).map((r) => r.trigger_source)).toEqual(['button', 'final_action']);
    expect(await rows('SELECT uid, statusPlanning, updatedAt FROM master_purchase_orders ORDER BY uid')).toEqual(before);

    const list = (await api().get(`${V}/open-pos`).set('Cookie', viewer.cookie).expect(200)).body.data;
    const row = (list.rows as { uid: number; final: Record<string, unknown> | null }[]).find((r) => r.uid === b)!;
    expect(row.final).toMatchObject({ action: 'cancel_short', stale: false, holdPassed: false });
    expect((list.rows as { uid: number; final: unknown }[]).find((r) => r.uid === a)!.final).toBeNull();

    const cols = (await api().get('/api/v1/po-overview/columns').set('Cookie', admin.cookie).expect(200)).body.data;
    expect((cols.systemColumns as { field: string }[]).map((c) => c.field)).toEqual(expect.arrayContaining(['opwFinalAction', 'opwOverrideReason']));
  });

  it('override needs a reason from the settings list + a remark; the old decision is switched off, never deleted', async () => {
    const none = await take(admin, { uid: b, runId, action: 'hold', days: 3 }).expect(400);
    expect(fieldsOf(none)).toEqual(['reason', 'remark']);
    const wrong = await take(admin, { uid: b, runId, action: 'hold', days: 3, reason: 'Because', remark: 'x' }).expect(400);
    expect(fieldsOf(wrong)).toEqual(['reason']);
    const bad = await take(admin, { uid: b, runId, action: 'hold', days: 99, reason: 'Other', remark: 'x' }).expect(400);
    expect(fieldsOf(bad)).toEqual(['days']);
    await take(admin, { uid: b, runId, action: 'appointment_change', date: at(-1), reason: 'Other', remark: 'x' }).expect(400);
    await take(admin, { uid: b, runId, action: 'transfer', from: 'NOWHERE', reason: 'Other', remark: 'x' }).expect(400);
    await take(admin, { uid: b, runId, action: 'nope' }).expect(400);

    await take(admin, { uid: b, runId, action: 'cancel_short' }).expect(201);
    await settle(2);
    const res = (await take(admin, { uid: b, runId: (await runNow()).runId, action: 'hold', days: 3, reason: 'stock expected sooner', remark: 'Purchase lands Friday' }).expect(201)).body.data;
    expect(res.final).toMatchObject({ action: 'hold', actionText: `Hold 3 days (until ${at(3)})`, holdUntil: at(3), isOverride: true, reason: 'Stock expected sooner' });
    await settle(4);
    const all = await rows('SELECT action, is_current, is_override FROM opw_final_actions ORDER BY id');
    expect(all).toEqual([{ action: 'cancel_short', is_current: 0, is_override: 0 }, { action: 'hold', is_current: 1, is_override: 1 }]);
  });

  it('a newer run than the screen showed = 409, nothing saved; unknown / done POs refused', async () => {
    const res = await take(admin, { uid: b, runId: runId - 1, action: 'cancel_short' }).expect(409);
    expect(res.body.error.code).toBe('OPW_RUN_CHANGED');
    await take(admin, { uid: a + b + 999, runId, action: 'allocate' }).expect(404);
    expect(await count('opw_final_actions')).toBe(0);
  });

  it('bulk accept: the recommendation for each ticked PO, already decided ones skipped, ids checked', async () => {
    await api().post(`${V}/final-actions/accept`).set('Cookie', admin.cookie).send({ runId, uids: 'x' }).expect(400);
    const first = (await api().post(`${V}/final-actions/accept`).set('Cookie', admin.cookie).send({ runId, uids: [a, b, a + b + 999] }).expect(200)).body.data;
    expect(first.saved).toBe(2);
    expect(first.skipped).toEqual([{ uid: a + b + 999, poNumber: null, why: 'not in the newest run' }]);
    await settle(2);
    const again = (await api().post(`${V}/final-actions/accept`).set('Cookie', admin.cookie).send({ runId: (await runNow()).runId, uids: [a] }).expect(200)).body.data;
    expect(again).toMatchObject({ saved: 0, skipped: [{ uid: a, why: 'already decided as recommended' }] });
    const saved = await rows('SELECT po_uid, action, source, is_override FROM opw_final_actions ORDER BY po_uid');
    expect(saved).toEqual([{ po_uid: a, action: 'allocate', source: 'bulk', is_override: 0 }, { po_uid: b, action: 'cancel_short', source: 'bulk', is_override: 0 }]);
  });

  it('activity log (final actions + recommendation changes) and accuracy (accepted vs overridden, by reason, by action)', async () => {
    await take(admin, { uid: a, runId, action: 'allocate' }).expect(201);
    await take(admin, { uid: b, runId, action: 'hold', days: 2, reason: 'Channel relationship', remark: 'Key account' }).expect(201);
    const log = (await api().get(`${V}/final-actions/pos/${b}`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(log.current).toMatchObject({ action: 'hold', isOverride: true, reason: 'Channel relationship', remark: 'Key account', by: expect.any(String) });
    expect((log.items as { kind: string }[]).map((i) => i.kind).sort()).toEqual(['final', 'recommendation']);
    expect((log.items as { kind: string; text?: string }[]).find((i) => i.kind === 'recommendation')).toMatchObject({ recommended: 'cancel_short', text: 'Cancel short qty', tag: 'short' });

    const acc = (await api().get(`${V}/final-actions/accuracy?days=30`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(acc).toMatchObject({ days: 30, total: 2, accepted: 1, overridden: 1, acceptedPct: 50, byReason: [{ reason: 'Channel relationship', count: 1 }] });
    expect(acc.byAction).toEqual(expect.arrayContaining([
      { recommended: 'allocate', label: 'Allocate', total: 1, accepted: 1, acceptedPct: 100 },
      { recommended: 'cancel_short', label: 'Cancel short qty', total: 1, accepted: 0, acceptedPct: 0 },
    ]));
    await api().get(`${V}/final-actions/accuracy?days=0`).set('Cookie', viewer.cookie).expect(400);
  });

  it('override reasons are a setting (checked); saving them does not run the engine', async () => {
    const put = (changes: Record<string, unknown>) => api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ changes });
    await put({ overrideReasons: 'A;a' }).expect(400);
    await put({ overrideReasons: ';' }).expect(400);
    const ok = (await put({ overrideReasons: 'Stock expected sooner\nCustomer asked' }).expect(200)).body.data;
    expect(ok.settings.overrideReasons).toBe('Stock expected sooner;Customer asked');
    await new Promise((res) => setTimeout(res, 300));
    expect(await count('opw_engine_runs')).toBe(1);
    await take(admin, { uid: b, runId, action: 'hold', days: 1, reason: 'Other', remark: 'x' }).expect(400); // not on the list any more
    await take(admin, { uid: b, runId, action: 'hold', days: 1, reason: 'Customer asked', remark: 'x' }).expect(201);
  });
});
