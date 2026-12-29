import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, db, insert, resetDb, rows } from '../helpers/db';
import { seedMasters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * One action for a group of partial POs (POSTFG-64 item 7) on a seeded engine run: preview writes nothing; planning = one
 * request per warehouse x SKU and never the same PO + SKU twice; copt = final action + bell to the COPT team; partial = only
 * POs with shelf stock. Plus the PO status in PO Overview (item 1) and who may read the masters on their new page (item 5).
 */
covers(['POST /po-working/group-actions']);

const V = '/api/v1/po-working';
const today = istToday();
const at = (n: number) => addDays(today, n);
let editor: TestLogin, viewer: TestLogin, copt: TestLogin, runId: number;

const line = (sku: string, now: number, short: number) => ({ sku, remaining: now + short, unitPrice: 10, mrp: 20, now, coming: [], transfers: [], short });
const enginePo = (uid: number, tag: string, lastDispatch: string, lines: unknown[]) => insert('opw_engine_pos', {
  run_id: runId, po_uid: uid, po_number: `PO-${uid}`, facility_code: 'MUM_WAREHOUSE2', tag, recommended: 'allocate', dispatch_day: null, mode: null,
  remaining_units: 0, remaining_value: 0, send_units: 0, send_value: 0, loss_value: 0,
  detail: JSON.stringify({ lastDispatch, lines, options: [{ option: 'cancel_short', feasible: true, units: 0, loss: 300 }] }),
});
const act = (body: Record<string, unknown>, who = editor) => api().post(`${V}/group-actions`).set('Cookie', who.cookie).send({ runId, ...body });

beforeEach(async () => {
  await resetDb();
  editor = await loginAs('operations-manager', { email: 'planner@mcaffeine.com' });
  viewer = await loginAs('viewer');
  copt = await loginAs('operations-executive', { email: 'copt@mcaffeine.com' });
  await (await db()).query("UPDATE users SET po_team = 'copt' WHERE id = ?", [copt.userId]);
  await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
  runId = await insert('opw_engine_runs', { load_id: load, data_day: today, run_day: today, status: 'done', trigger_source: 'script' });
  await enginePo(1, 'short', at(9), [line('SKU-A', 10, 30), line('SKU-B', 0, 5)]);
  await enginePo(2, 'short', at(4), [line('SKU-A', 0, 20)]);
  await enginePo(3, 'done', at(4), [line('SKU-A', 0, 7)]);
});
afterAll(closeDb);

describe('group actions', () => {
  it('access, bad values and an old run are refused', async () => {
    await api().post(`${V}/group-actions`).send({}).expect(401);
    await act({ action: 'planning', uids: [1] }, viewer).expect(403);
    const bad = await act({ action: 'nope', uids: [] }).expect(400);
    expect(bad.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['action', 'uids']);
    await act({ action: 'copt', uids: [1] }).expect(400); // no date
    await act({ action: 'copt', uids: [1], date: at(-1) }).expect(400);
    expect((await act({ action: 'planning', uids: [1], runId: runId + 1 }).expect(409)).body.error.code).toBe('OPW_RUN_CHANGED');
    expect(await count('opw_final_actions')).toBe(0);
  });

  it('planning: preview writes nothing; one request per SKU for all POs; pressed again nothing is asked twice', async () => {
    const plan = (await act({ action: 'planning', uids: [1, 2, 3], preview: true }).expect(200)).body.data;
    expect(plan).toMatchObject({ rows: 2, units: 55, pos: 2, already: 0 });
    expect(plan.skipped).toEqual([expect.objectContaining({ uid: 3, poNumber: 'PO-3' })]);
    expect(await count('opw_mfg_requests')).toBe(0);

    await act({ action: 'planning', uids: [1, 2, 3], remark: 'urgent' }).expect(200);
    const made = await rows("SELECT sku_code, qty, DATE_FORMAT(needed_by, '%Y-%m-%d') d, note, status FROM opw_mfg_requests ORDER BY sku_code");
    expect(made).toEqual([
      { sku_code: 'SKU-A', qty: 50, d: at(4), note: 'urgent', status: 'requested' }, // the earliest dispatch day of the two POs
      { sku_code: 'SKU-B', qty: 5, d: at(9), note: 'urgent', status: 'requested' },
    ]);
    const again = (await act({ action: 'planning', uids: [1, 2], preview: true })).body;
    // the engine may already have run again in the background: then the old run is refused, which is as safe
    if (again.data) expect(again.data).toMatchObject({ rows: 0, already: 55, pos: 0 });
    else expect(again.error.code).toBe('OPW_RUN_CHANGED');
    expect(await count('opw_mfg_requests')).toBe(2);
  });

  it('copt: the date is the final action of each PO and only the COPT team gets the bell', async () => {
    expect((await act({ action: 'copt', uids: [1, 2, 3], date: at(12) }).expect(200)).body.data).toMatchObject({ pos: 2 });
    expect(await rows("SELECT po_uid, action, DATE_FORMAT(appointment_date, '%Y-%m-%d') d, is_override, reason FROM opw_final_actions ORDER BY po_uid")).toEqual([
      { po_uid: 1, action: 'appointment_change', d: at(12), is_override: 1, reason: 'Group action' },
      { po_uid: 2, action: 'appointment_change', d: at(12), is_override: 1, reason: 'Group action' },
    ]);
    const bell = async (who: TestLogin) => JSON.stringify((await api().get('/api/v1/notices').set('Cookie', who.cookie).expect(200)).body);
    expect(await bell(copt)).toContain('PO-1, PO-2');
    expect(await bell(viewer)).not.toContain('PO-1');
    // the same again changes nothing
    expect((await act({ action: 'copt', uids: [1, 2], date: at(12) }).expect(200)).body.data.pos).toBe(0);
    expect(await count('opw_final_actions')).toBe(2);
  });

  it('partial: a PO with nothing on the shelf is left out; units and loss shown first', async () => {
    const plan = (await act({ action: 'partial', uids: [1, 2], preview: true }).expect(200)).body.data;
    expect(plan).toMatchObject({ pos: 1, units: 10, cancelUnits: 35, loss: 300 });
    expect(plan.skipped).toEqual([{ uid: 2, poNumber: 'PO-2', why: 'nothing on the shelf to send' }]);
    await act({ action: 'partial', uids: [1, 2] }).expect(200);
    expect(await rows('SELECT po_uid, action FROM opw_final_actions')).toEqual([{ po_uid: 1, action: 'cancel_short' }]);
  });

  it('hold: each PO for its own days; a PO that waiting does not help is left out; the same again changes nothing', async () => {
    await insert('opw_engine_pos', {
      run_id: runId, po_uid: 4, po_number: 'PO-4', facility_code: 'MUM_WAREHOUSE2', tag: 'hold', recommended: 'hold', dispatch_day: null, mode: null,
      remaining_units: 0, remaining_value: 0, send_units: 0, send_value: 0, loss_value: 0,
      detail: JSON.stringify({ lastDispatch: at(5), lines: [{ ...line('SKU-A', 5, 0), remaining: 20, coming: [{ day: at(3), qty: 15, what: 'purchase', ref: null }] }],
        options: [{ option: 'hold', feasible: true, days: 3, units: 20, loss: 40 }] }),
    });
    const plan = (await act({ action: 'hold', uids: [1, 4], preview: true }).expect(200)).body.data;
    expect(plan).toMatchObject({ pos: 1, units: 15, loss: 40, holdTo: at(3) });
    expect(plan.skipped).toEqual([{ uid: 1, poNumber: 'PO-1', why: 'waiting does not help it in time' }]);
    expect(await count('opw_final_actions')).toBe(0);
    await act({ action: 'hold', uids: [1, 4] }).expect(200);
    expect(await rows("SELECT po_uid, action, DATE_FORMAT(hold_until, '%Y-%m-%d') d, is_override FROM opw_final_actions")).toEqual([{ po_uid: 4, action: 'hold', d: at(3), is_override: 0 }]);
    expect((await act({ action: 'hold', uids: [4] }).expect(200)).body.data.pos).toBe(0);
  });

  it('transfer: POs with no suggested transfer are left out and no draft is made', async () => {
    expect((await act({ action: 'transfer', uids: [1, 2] }).expect(200)).body.data).toMatchObject({ rows: 0, pos: 0, results: [] });
    expect(await count('opw_transfer_requests')).toBe(0);
  });
});

describe('PO Overview: PO status', () => {
  it('the lowest shipment, each shipment on its own; not read in Uniware = empty', async () => {
    await (await db()).query("DELETE FROM master_facilities WHERE code = 'MUM_WAREHOUSE2'");
    await seedMasters();
    const po = (poNumber: string, code: string | null) => insert('master_purchase_orders', { poNumber, channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', poDate: at(-3), statusActive: 'Active', poGroup: 'Channel', orderNo1: code });
    const read = await po('ST-1', 'erp_b2b_1');
    const notRead = await po('ST-2', 'erp_b2b_2');
    await insert('po_uniware_state', { po_uid: read, so_code: 'erp_b2b_1', so_status: 'PROCESSING', fully_dispatched: 0, qty_ordered: 9, qty_cancelled: 0, qty_dispatched: 0, packages_text: 'PROCESSING | SP1 PACKED, SP2 PICKING', changed_at: new Date() });
    const admin = await loginAs('admin');
    // the list shows POs marked uploaded / imported: read the columns and both items through the API
    const cols = (await api().get('/api/v1/po-overview/columns').set('Cookie', admin.cookie).expect(200)).body.data.systemColumns as { field: string }[];
    expect(cols.map((c) => c.field)).toEqual(expect.arrayContaining(['opwPoStatus', 'opwShipments']));
    const item = async (uid: number) => (await api().get(`/api/v1/po-overview/shipments/${uid}`).set('Cookie', admin.cookie).expect(200)).body.data.shipment;
    expect(await item(read)).toMatchObject({ opwPoStatus: 'Picking', opwShipments: 'SP1 Packed, SP2 Picking' });
    expect(await item(notRead)).toMatchObject({ opwPoStatus: null, opwShipments: null });
  });
});

describe('Masters > PO Working Masters', () => {
  it('its own page: every role starts with its Open PO Working level; it is enough to read the masters, not the POs', async () => {
    const both = await rows("SELECT a.role, a.access_level a, b.access_level b FROM page_permissions a LEFT JOIN page_permissions b ON b.role = a.role AND b.page_slug = '/masters/po-working' WHERE a.page_slug = '/operations/po-working'");
    expect(both.length).toBeGreaterThan(0);
    for (const r of both) expect(r.b).toBe(r.a);

    const none = await loginAs(null);
    await api().get(`${V}/masters/lanes`).set('Cookie', none.cookie).expect(403);
    const reader = await loginAs(null, { email: 'reader@mcaffeine.com' });
    await insert('user_page_permissions', { user_id: reader.userId, page_slug: '/masters/po-working', access_level: 'viewer' });
    await api().get(`${V}/masters/lanes`).set('Cookie', reader.cookie).expect(200);
    await api().get(`${V}/open-pos`).set('Cookie', reader.cookie).expect(403);
    await api().post(`${V}/masters/lanes`).set('Cookie', reader.cookie).send({}).expect(403);
  });
});
