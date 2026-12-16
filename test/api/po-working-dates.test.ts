import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { modeChangeOf, planDates } from '../../src/modules/po-working/opw-dates';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working rollout step A (2026-12-16, PRD 'rollout improvements' 1 + 2):
 *   - dispatch date = deadline - days of the cheapest mode (PTL -> Train -> Air -> FTL); passed = today; working = dispatch - 1;
 *     pickup: ready = appointment - 1, working = appointment - 2.
 *   - the mode is picked again from the day the PO leaves: cheapest that still reaches; Air = Critical + approval; none =
 *     'Appointment at risk'.
 *   - a planner (editor) edits / resets a date: a record only (opw_po_date_edits, rows never deleted), the engine runs again;
 *     a new appointment drops the edit (calculated again).
 */
covers(['POST /po-working/dates']);

const today = istToday();
const at = (n: number) => addDays(today, n);
const LANE = [{ mode: 'Air', days: 1 }, { mode: 'PTL', days: 5 }, { mode: 'Train', days: 3 }];

// ---- pure ------------------------------------------------------------------------------------------------------------
describe('working / dispatch dates + mode', () => {
  it('cheapest mode sets the dispatch date; working = dispatch - 1', () => {
    expect(planDates({ deadline: at(10), lanes: LANE, escalated: false }, today))
      .toMatchObject({ dispatchDate: at(5), workingDate: at(4), mode: 'PTL', modeDays: 5, poClass: 'normal', critical: [] });
  });
  it('a later dispatch date (edit) picks a faster mode; only Air left = Critical + approval; none = appointment at risk', () => {
    const edit = (d: string) => ({ date: d, by: 'A', at: '2026-12-16T00:00:00Z' });
    expect(planDates({ deadline: at(10), lanes: LANE, escalated: false, dispatchEdit: edit(at(7)) }, today))
      .toMatchObject({ dispatchDate: at(7), workingDate: at(6), calcDispatch: at(5), mode: 'Train', poClass: 'normal' });
    expect(planDates({ deadline: at(10), lanes: LANE, escalated: false, dispatchEdit: edit(at(9)) }, today))
      .toMatchObject({ mode: 'Air', needsApproval: true, poClass: 'critical', critical: ['air_only'] });
    expect(planDates({ deadline: at(10), lanes: LANE, escalated: false, dispatchEdit: edit(at(10)) }, today))
      .toMatchObject({ mode: null, noMode: true, poClass: 'critical', critical: ['appointment_at_risk'] });
  });
  it('the day has passed: dispatch today, mode from today', () => {
    expect(planDates({ deadline: at(2), lanes: LANE, escalated: false }, today))
      .toMatchObject({ dispatchDate: today, workingDate: today, mode: 'Air', critical: ['dispatch_today', 'air_only'] });
  });
  it('pickup: ready = appointment - 1, working = appointment - 2, no mode', () => {
    expect(planDates({ deadline: at(6), lanes: [{ mode: 'Pickup', days: 0 }], escalated: false }, today))
      .toMatchObject({ pickup: true, dispatchDate: at(5), workingDate: at(4), mode: null, noMode: false });
  });
  it('a working date edit stays; no spare day = Priority', () => {
    const p = planDates({ deadline: at(10), lanes: LANE, escalated: false, workingEdit: { date: at(5), by: null, at: '' } }, today);
    expect(p).toMatchObject({ workingDate: at(5), dispatchDate: at(5), poClass: 'priority' });
  });
  it('mode change note says why', () => {
    const was = { mode: 'PTL', dispatchDate: at(5), deadline: at(10), warehouse: 'GGN' };
    expect(modeChangeOf(was, { ...was, mode: 'Train', deadline: at(8) })).toEqual({ from: 'PTL', why: `appointment moved to ${at(8)}` });
    expect(modeChangeOf(was, { ...was, mode: 'Train', warehouse: 'MUM' })).toEqual({ from: 'PTL', why: 'warehouse now MUM' });
    expect(modeChangeOf(was, was)).toBeNull();
    expect(modeChangeOf(null, was)).toBeNull();
  });
});

// ---- API -------------------------------------------------------------------------------------------------------------
const V = '/api/v1/po-working';
let m: Masters;
let admin: TestLogin;
let viewer: TestLogin;
let mother: number;
type Row = Record<string, unknown> & { uid: number; dates: Record<string, unknown> };

const seedPo = async (poNumber: string, extra: Record<string, unknown> = {}) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', facilityId: mother, locationId: m.locationId, poDate: at(-3),
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel', labelsLink: at(10), ...extra,
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: 'SKU1', qty: 10, poValue: 1000, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const openRow = async (uid: number) => ((await api().get(`${V}/open-pos`).set('Cookie', viewer.cookie).expect(200)).body.data.rows as Row[]).find((r) => r.uid === uid)!;
const setDate = (who: TestLogin, body: Record<string, unknown>) => api().post(`${V}/dates`).set('Cookie', who.cookie).send(body);
const fieldsOf = (res: { body: { error: { details: { field: string }[] } } }) => res.body.error.details.map((d) => d.field).sort();
/** Waits until at least `min` engine runs exist and none is running (the run starts in the background after a save). */
const settle = async (min = 0) => {
  // edits start their run OPW_ENGINE.EDIT_SETTLE_MS (3 s) after the last one: wait up to 15 s
  for (let i = 0; i < 150; i++) {
    const all = await rows('SELECT status FROM opw_engine_runs');
    if (all.length >= min && all.every((r) => r.status !== 'running')) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('engine run did not finish');
};

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('POST /po-working/dates', () => {
  it('access + checks: viewer refused, fields named, past day refused, closed / unknown PO = 404; nothing written', async () => {
    const uid = await seedPo('D1');
    await api().post(`${V}/dates`).send({}).expect(401);
    await setDate(viewer, { uid, field: 'dispatch', date: at(3) }).expect(403);
    expect(fieldsOf(await setDate(admin, { uid: 'x', field: 'pack' }).expect(400))).toEqual(['date', 'field', 'uid']);
    expect(fieldsOf(await setDate(admin, { uid, field: 'dispatch', date: '2026-02-30' }).expect(400))).toEqual(['date']);
    expect((await setDate(admin, { uid, field: 'dispatch', date: at(-1) }).expect(400)).body.error.details[0].code).toBe('FIELD_DATE_BEFORE_TODAY');
    await setDate(admin, { uid: 999999, field: 'dispatch', date: at(3) }).expect(404);
    expect(await count('opw_po_date_edits')).toBe(0);
  });

  it('edit -> list shows it with the calculated date + who; same again = no change; reset; engine re-runs; PO tables untouched', async () => {
    const uid = await seedPo('D2');
    // the engine refuses to run without a stock load (OPW_ENGINE_NO_STOCK): give it one so the re-run can be seen
    await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    const before = await rows('SELECT uid, labelsLink, updatedAt FROM master_purchase_orders');
    let row = await openRow(uid);
    expect(row.dates).toMatchObject({ dispatchDate: at(10), workingDate: at(9), dispatchEdit: null });

    expect((await setDate(admin, { uid, field: 'dispatch', date: at(6) }).expect(200)).body.data)
      .toMatchObject({ uid, field: 'dispatch', date: at(6), changed: true, plan: { dispatchDate: at(6), workingDate: at(5) } });
    await settle(1);
    expect((await rows('SELECT trigger_source FROM opw_engine_runs')).map((r) => r.trigger_source)).toEqual(['date_edit']);
    row = await openRow(uid);
    expect(row.dates).toMatchObject({ dispatchDate: at(6), workingDate: at(5), calcDispatch: at(10), dispatchEdit: { date: at(6), by: expect.any(String) } });

    expect((await setDate(admin, { uid, field: 'dispatch', date: at(6) }).expect(200)).body.data.changed).toBe(false);
    await setDate(admin, { uid, field: 'working', date: at(4) }).expect(200);
    expect((await setDate(admin, { uid, field: 'dispatch', date: null }).expect(200)).body.data.plan).toMatchObject({ dispatchDate: at(10), workingDate: at(4) });
    await settle();
    // date IS NULL comes back from MySQL as text: compare as numbers
    expect((await rows('SELECT field, date IS NULL reset, is_current FROM opw_po_date_edits ORDER BY id')).map((r) => ({ ...r, reset: Number(r.reset), is_current: Number(r.is_current) }))).toEqual([
      { field: 'dispatch', reset: 0, is_current: 0 }, { field: 'working', reset: 0, is_current: 1 }, { field: 'dispatch', reset: 1, is_current: 1 }]);
    expect(await rows('SELECT uid, labelsLink, updatedAt FROM master_purchase_orders')).toEqual(before);
  });

  it('a new appointment drops the edit (calculated again from it)', async () => {
    const uid = await seedPo('D3');
    await setDate(admin, { uid, field: 'dispatch', date: at(6) }).expect(200);
    await settle();
    await rows('UPDATE master_purchase_orders SET currentAppointmentDate = ? WHERE uid = ?', [at(12), uid]);
    const row = await openRow(uid);
    expect(row.dates).toMatchObject({ dispatchDate: at(12), dispatchEdit: null });
  });
});

