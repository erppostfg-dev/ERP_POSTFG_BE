import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { planDates } from '../../src/modules/po-working/opw-dates';
import { runEngine, type EngineIn, type EnginePoIn } from '../../src/modules/po-working/opw-engine';
import { addDays, deadlineOf } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working (2026-12-15, the PO working board): Critical / Priority / Normal + projected appointments.
 *   - a PO with no appointment = PO date + the channel's 'days to assume' (channel rule, an input in POST FG); an earlier
 *     expiry wins; no days set = expiry, then closing TAT as before. The PO says it is projected.
 *   - Pickup channels (Amazon, Flipkart collect from us): ready on the deadline itself (no transit days of ours).
 *   - Critical = last dispatch today / passed; Priority = within 2 days, or escalated by a planner; Normal = the rest.
 *     Stock goes Critical -> Priority -> Normal first.
 *   - escalations: a record only (opw_po_escalations), note required both ways, the engine runs again.
 */
covers(['POST /po-working/escalations']);

const today = istToday();
const at = (n: number) => addDays(today, n);

// ---- pure ------------------------------------------------------------------------------------------------------------
describe('deadline with a projected appointment', () => {
  const base = { currentAppointment: null, firstAppointment: null, expiry: null, poDate: at(-3), closingTatDays: 4 };
  it('no appointment: PO date + the channel days; an earlier expiry wins; appointments still come first', () => {
    expect(deadlineOf({ ...base, assumeDays: 9 })).toEqual({ deadline: at(6), source: 'projected' });
    expect(deadlineOf({ ...base, assumeDays: 9, expiry: at(2) })).toEqual({ deadline: at(2), source: 'expiry' });
    expect(deadlineOf({ ...base, assumeDays: 9, expiry: at(20) })).toEqual({ deadline: at(6), source: 'projected' });
    expect(deadlineOf({ ...base, assumeDays: 9, currentAppointment: at(15) })).toEqual({ deadline: at(15), source: 'appointment' });
    expect(deadlineOf({ ...base, assumeDays: 9, firstAppointment: at(14) })).toEqual({ deadline: at(14), source: 'first_appointment' });
  });
  it('days not set: expiry, then closing TAT (as before)', () => {
    expect(deadlineOf({ ...base, expiry: at(5) })).toEqual({ deadline: at(5), source: 'expiry' });
    expect(deadlineOf({ ...base, assumeDays: null })).toEqual({ deadline: at(1), source: 'closing_tat' });
  });
});

describe('Critical / Priority / Normal (rollout step A: from the working / dispatch dates)', () => {
  const PTL = [{ mode: 'PTL', days: 3 }];
  const cls = (deadline: string | null, escalated = false) => planDates({ deadline, lanes: PTL, escalated }, today);
  it('Critical = must leave today (or the day has passed); Priority = working today, dispatch in 1-2 days, or escalated', () => {
    expect(cls(at(2))).toMatchObject({ poClass: 'critical', critical: ['dispatch_today', 'appointment_at_risk'], dispatchDate: today, noMode: true });
    expect(cls(at(3))).toMatchObject({ poClass: 'critical', classReason: 'Dispatch today' });
    expect(cls(at(4))).toMatchObject({ poClass: 'priority', workingDate: today, dispatchDate: at(1) });
    expect(cls(at(5)).poClass).toBe('normal');
    expect(cls(at(5), true)).toMatchObject({ poClass: 'priority', classReason: 'Escalated by a planner' });
    expect(cls(null)).toMatchObject({ poClass: 'normal', classReason: 'No deadline yet' });
    expect(cls(null, true).poClass).toBe('priority');
  });

  const po = (uid: number, qty: number, deadline: string, extra: Partial<EnginePoIn> = {}): EnginePoIn => ({
    uid, poNumber: `PO${uid}`, warehouse: 'GGN', isMother: true, poType: 'B2B', priority: 1, minFillPct: null, partialAllowed: true,
    deadline, deadlineSource: 'expiry', lanes: [{ mode: 'PTL', days: 3 }], orderedValue: qty * 100, partialPick: false, closedInUniware: false,
    lines: [{ sku: 'A', ordered: qty, done: 0, cancelled: 0, remaining: qty, unitPrice: 100 }], ...extra,
  });
  const input = (pos: EnginePoIn[]): EngineIn => ({
    today, pos, mothers: ['GGN'], pools: new Map([['GGN\u0001A', { fresh: 500, aged: 0 }]]), incoming: new Map(),
    warehouses: new Map([['GGN', { bufferDays: 0, putawayDays: 0, capacity: null }]]), settings: { transferDays: 2, recallCostPerUnit: 6 },
  });
  const byUid = (i: EngineIn) => Object.fromEntries(runEngine(i).pos.map((p) => [p.uid, p]));

  it('stock goes to the escalated PO first, even when another PO has an earlier date', () => {
    const plain = byUid(input([po(1, 400, at(10)), po(2, 400, at(12))]));
    expect([plain[1].lines[0].now, plain[2].lines[0].now]).toEqual([400, 100]);
    expect([plain[1].poClass, plain[2].poClass]).toEqual(['normal', 'normal']);
    const escalated = byUid(input([po(1, 400, at(10)), po(2, 400, at(12), { escalated: true })]));
    expect([escalated[1].lines[0].now, escalated[2].lines[0].now]).toEqual([100, 400]);
    expect(escalated[2]).toMatchObject({ poClass: 'priority', classReason: 'Escalated by a planner' });
  });

  it('a Critical PO (last dispatch today) goes before a Priority one; a pickup PO has no transit days', () => {
    const r = byUid(input([po(1, 400, at(5)), po(2, 400, today, { lanes: [{ mode: 'Pickup', days: 0 }] })]));
    expect(r[2]).toMatchObject({ poClass: 'critical', lastDispatch: today });
    expect(r[1].poClass).toBe('normal'); // dispatch in 2 days, working tomorrow: nothing for today
    expect([r[2].lines[0].now, r[1].lines[0].now]).toEqual([400, 100]);
  });
});

// ---- API -------------------------------------------------------------------------------------------------------------
const V = '/api/v1/po-working';
let m: Masters;
let admin: TestLogin;
let viewer: TestLogin;
let mother: number;
type Row = Record<string, unknown> & { uid: number; poNumber: string; engine: Record<string, unknown> | null; escalation: Record<string, unknown> | null };

const seedPo = async (poNumber: string, qty: number, extra: Record<string, unknown> = {}) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', facilityId: mother, locationId: m.locationId, poDate: at(-3),
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel', ...extra,
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: 'SKU1', qty, poValue: qty * 100, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const rule = (fields: Record<string, unknown>) =>
  api().post(`${V}/masters/channel-rules`).set('Cookie', admin.cookie).send({ channelId: m.channelId, poType: 'B2B', ...fields });
const openPos = async () => (await api().get(`${V}/open-pos`).set('Cookie', viewer.cookie).expect(200)).body.data.rows as Row[];
const fieldsOf = (res: { body: { error: { details: { field: string }[] } } }) => res.body.error.details.map((d) => d.field).sort();
const settle = async (n: number) => {
  // edits start their run OPW_ENGINE.EDIT_SETTLE_MS (3 s) after the last one: wait up to 15 s
  for (let i = 0; i < 150; i++) {
    const all = await rows('SELECT status FROM opw_engine_runs');
    if (all.length >= n && all.every((r) => r.status !== 'running')) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('engine run did not finish');
};
const escalate = (who: TestLogin, body: Record<string, unknown>) => api().post(`${V}/escalations`).set('Cookie', who.cookie).send(body);

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('channel rule inputs: delivery + days to assume', () => {
  it('saved from POST FG (any case), checked, listed', async () => {
    expect(fieldsOf(await rule({ deliveryType: 'Truck', assumeAppointmentDays: 61 }).expect(400))).toEqual(['assumeAppointmentDays', 'deliveryType']);
    await rule({ deliveryType: 'pickup', assumeAppointmentDays: '5' }).expect(201);
    const list = (await api().get(`${V}/masters/channel-rules`).set('Cookie', viewer.cookie).expect(200)).body.data as Record<string, unknown>[];
    expect(list.find((r) => r.channelId === m.channelId)).toMatchObject({ deliveryType: 'Pickup', assumeAppointmentDays: 5 });
  });
});

describe('open POs: projected appointment + pickup', () => {
  it('no appointment: PO date + the days, said on the PO; an earlier expiry wins; an appointment is used as is', async () => {
    await rule({ deliveryType: 'Drop-in', assumeAppointmentDays: 9 }).expect(201);
    await seedPo('PROJ', 10);
    await seedPo('EXP', 10, { labelsLink: at(2) });
    await seedPo('APPT', 10, { currentAppointmentDate: at(12) });
    const by = Object.fromEntries((await openPos()).map((r) => [r.poNumber, r]));
    expect(by.PROJ).toMatchObject({ deadline: at(6), deadlineSource: 'projected', delivery: 'Drop-in', assumeDays: 9 });
    expect(by.PROJ.projectedNote).toMatch(/^Projected appointment .* PO date \+ 9 days \(BigBasket, Drop-in\)/);
    expect(by.EXP).toMatchObject({ deadline: at(2), deadlineSource: 'expiry', projectedNote: null });
    expect(by.APPT).toMatchObject({ deadline: at(12), deadlineSource: 'appointment', projectedNote: null });
  });

  it('pickup: mode Pickup, ready on the deadline (no transit days)', async () => {
    await rule({ deliveryType: 'Pickup', assumeAppointmentDays: 5 }).expect(201);
    await seedPo('PICK', 10);
    const [r] = await openPos();
    expect(r).toMatchObject({ deadline: at(2), deadlineSource: 'projected', delivery: 'Pickup', laneMode: 'Pickup', laneDays: 0, criticalDispatch: at(2) });
  });
});

describe('escalations API', () => {
  const seedRun = async () => {
    const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    await insert('opw_stock_batches', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: 'SKU1', expiry_date: null, kind: 'usable', qty: 100, blocked_qty: 0 });
    const uid = await seedPo('ESC', 10, { labelsLink: at(10) });
    await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200);
    return uid;
  };

  it('access + checks: viewer refused, fields named, a PO not in the run = 404; nothing written', async () => {
    const uid = await seedRun();
    await api().post(`${V}/escalations`).send({}).expect(401);
    await escalate(viewer, { uid, escalated: true, note: 'x' }).expect(403);
    expect(fieldsOf(await escalate(admin, { uid: 'abc', escalated: 'yes', note: ' ' }).expect(400))).toEqual(['escalated', 'note', 'uid']);
    await escalate(admin, { uid, escalated: true, note: 'x'.repeat(501) }).expect(400);
    await escalate(admin, { uid: 999999, escalated: true, note: 'x' }).expect(404);
    expect(await count('opw_po_escalations')).toBe(0);
  });

  it('escalate -> Priority after the re-run, on the PO list; same again = no change; take back -> Normal; PO tables untouched', async () => {
    const uid = await seedRun();
    let row = (await openPos()).find((r) => r.uid === uid)!;
    expect(row.engine).toMatchObject({ poClass: 'normal' });
    expect(row.escalation).toBeNull();
    const before = await rows('SELECT uid, statusPlanning, updatedAt FROM master_purchase_orders');

    expect((await escalate(admin, { uid, escalated: true, note: 'Channel escalated by mail' }).expect(200)).body.data)
      .toMatchObject({ uid, poNumber: 'ESC', escalated: true, changed: true });
    await settle(2);
    expect((await rows('SELECT trigger_source FROM opw_engine_runs ORDER BY id')).map((r) => r.trigger_source)).toEqual(['button', 'escalation']);
    row = (await openPos()).find((r) => r.uid === uid)!;
    expect(row.engine).toMatchObject({ poClass: 'priority', classReason: 'Escalated by a planner' });
    expect(row.escalation).toMatchObject({ note: 'Channel escalated by mail' });

    expect((await escalate(admin, { uid, escalated: true, note: 'again' }).expect(200)).body.data.changed).toBe(false);
    expect(await count('opw_po_escalations')).toBe(1);

    expect((await escalate(admin, { uid, escalated: false, note: 'Sorted with the channel' }).expect(200)).body.data.changed).toBe(true);
    await settle(3);
    expect(await rows('SELECT escalated, is_current, note FROM opw_po_escalations ORDER BY id')).toEqual([
      { escalated: 1, is_current: 0, note: 'Channel escalated by mail' }, { escalated: 0, is_current: 1, note: 'Sorted with the channel' }]);
    row = (await openPos()).find((r) => r.uid === uid)!;
    expect(row.escalation).toBeNull();
    expect(row.engine?.poClass).toBe('normal');
    expect(await rows('SELECT uid, statusPlanning, updatedAt FROM master_purchase_orders')).toEqual(before);
  });
});
