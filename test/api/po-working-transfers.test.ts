import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { forgetAccess } from '../../src/modules/auth/access.service';
import { closeDb, insert, resetDb, rows as dbRows } from '../helpers/db';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working rollout item 8 (2026-12-16): Transfers tab, READ ONLY. A finished engine run is seeded with known
 * lines (the engine's own transfer choice is covered in po-working-engine), so the roll-up is checked exactly: one row per
 * lane x SKU, POs covered, value saved at PO price and GMV, arrives by (pair days, else the setting), and what the source
 * keeps after its own POs and every transfer out. Done / not-mother POs are left out. Dates relative to today.
 */
covers(['GET /po-working/transfers', 'POST /po-working/transfers/drafts', 'GET /approvals/transfer-requests', 'POST /approvals/transfer-requests/:id/approve', 'POST /approvals/transfer-requests/:id/reject']);

const V = '/api/v1/po-working';
const today = istToday();
const at = (n: number) => addDays(today, n);
let viewer: TestLogin;

const line = (sku: string, o: { now?: number; transfers?: { from: string; qty: number }[]; unitPrice?: number; mrp?: number }) => ({
  sku, remaining: 100, unitPrice: o.unitPrice ?? 10, mrp: o.mrp ?? 20, now: o.now ?? 0, coming: [], transfers: o.transfers ?? [], short: 0,
});
const enginePo = (runId: number, uid: number, wh: string, tag: string, lastDispatch: string, lines: unknown[]) => insert('opw_engine_pos', {
  run_id: runId, po_uid: uid, po_number: `PO-${uid}`, facility_code: wh, tag, recommended: null, dispatch_day: null, mode: null,
  remaining_units: 0, remaining_value: 0, send_units: 0, send_value: 0, loss_value: 0, detail: JSON.stringify({ lastDispatch, lines }),
});

beforeEach(async () => {
  await resetDb();
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('Transfers tab', () => {
  it('access: login + page; no run yet = empty answer', async () => {
    await api().get(`${V}/transfers`).expect(401);
    await api().get(`${V}/transfers`).set('Cookie', (await loginAs(null)).cookie).expect(403);
    expect((await api().get(`${V}/transfers`).set('Cookie', viewer.cookie).expect(200)).body.data).toMatchObject({ run: null, rows: [], lanes: 0 });
  });

  it('one row per lane x SKU from the newest run: POs, value saved, arrives by, left at source', async () => {
    const mum = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
    const ggn = await insert('master_facilities', { code: 'GGN_WAREHOUSE', name: 'Gurgaon', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
    await insert('opw_transfer_days', { from_facility_id: mum, to_facility_id: ggn, days: 4, is_active: 1 });
    const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    await insert('opw_stock_batches', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: 'SKU-A', expiry_date: null, kind: 'usable', qty: 100, blocked_qty: 0 });
    await insert('opw_stock_batches', { load_id: load, facility_code: 'GGN_WAREHOUSE', sku_code: 'SKU-B', expiry_date: null, kind: 'usable', qty: 5, blocked_qty: 0 });

    const old = await insert('opw_engine_runs', { load_id: load, data_day: today, run_day: today, status: 'done', trigger_source: 'script' });
    await enginePo(old, 9, 'GGN_WAREHOUSE', 'transfer', at(9), [line('SKU-A', { transfers: [{ from: 'MUM_WAREHOUSE2', qty: 999 }] })]);
    const runId = await insert('opw_engine_runs', { load_id: load, data_day: today, run_day: today, status: 'done', trigger_source: 'script' });
    // two GGN POs pull SKU-A from MUM (one row), a MUM PO uses 50 of MUM's own shelf, a KOL PO pulls SKU-B from GGN (pair not set = setting)
    await enginePo(runId, 1, 'GGN_WAREHOUSE', 'transfer', at(10), [line('SKU-A', { transfers: [{ from: 'MUM_WAREHOUSE2', qty: 20 }], unitPrice: 10, mrp: 25 })]);
    await enginePo(runId, 2, 'GGN_WAREHOUSE', 'transfer', at(6), [line('SKU-A', { now: 3, transfers: [{ from: 'MUM_WAREHOUSE2', qty: 10 }], unitPrice: 12, mrp: 25 })]);
    await enginePo(runId, 3, 'MUM_WAREHOUSE2', 'ready', at(5), [line('SKU-A', { now: 50 })]);
    await enginePo(runId, 4, 'KOL_WAREHOUSE', 'transfer', at(1), [line('SKU-B', { transfers: [{ from: 'GGN_WAREHOUSE', qty: 8 }] })]);
    await enginePo(runId, 5, 'GGN_WAREHOUSE', 'done', at(2), [line('SKU-A', { transfers: [{ from: 'MUM_WAREHOUSE2', qty: 7 }] })]);

    const d = (await api().get(`${V}/transfers`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(d.run.id).toBe(runId);
    expect(d.lanes).toBe(2);
    expect(d.rows).toHaveLength(2);
    const [a, b] = d.rows; // value saved, highest first
    expect(a).toMatchObject({
      from: 'MUM_WAREHOUSE2', to: 'GGN_WAREHOUSE', sku: 'SKU-A', qty: 30, poCount: 2, valueSaved: 320, gmvSaved: 750,
      transferDays: 4, arrivesBy: at(4), firstDispatch: at(6), onTime: true, shelfAtSource: 100, leftAtSource: 20, status: 'suggested',
    });
    expect(a.pos.map((p: { uid: number; qty: number }) => [p.uid, p.qty])).toEqual([[2, 10], [1, 20]]); // earliest dispatch first
    expect(b).toMatchObject({ from: 'GGN_WAREHOUSE', to: 'KOL_WAREHOUSE', sku: 'SKU-B', qty: 8, transferDays: 2, arrivesBy: at(2), onTime: false, leftAtSource: -3 });
  });
});

/*
 * POSTFG-64 item 3 (2026-12-28): ticked transfers become D2C internal transfer drafts. PM 2026-12-30: Planning's / an approver's
 * own transfers = a draft at once, same city or not; the warehouse team's (View is enough) wait for Planning on Approvals. The draft is made by the D2C module itself, so its rows are checked too.
 */
describe('Transfers -> D2C drafts', () => {
  const A = '/api/v1/approvals/transfer-requests';
  const row = (sku: string, from = 'MUM_WAREHOUSE2') => ({ from, to: 'GGN_WAREHOUSE', sku });
  let editor: TestLogin, manager: TestLogin, warehouse: TestLogin, runId: number;
  const post = (items: unknown[], run = runId, who = editor) => api().post(`${V}/transfers/drafts`).set('Cookie', who.cookie).send({ runId: run, items });
  const drafts = () => dbRows<{ facility: string; channel: string; transferStage: string; transferCode: string; specialRemarksCOPT: string }>('SELECT * FROM master_purchase_orders WHERE transferCode IS NOT NULL');

  beforeEach(async () => {
    editor = await loginAs('operations-manager', { email: 'planner@mcaffeine.com' });
    manager = await loginAs('operations-manager', { email: 'manager@mcaffeine.com' });
    warehouse = await loginAs('warehouse-manager', { email: 'wh@mcaffeine.com' });
    // what an admin sets in Users & Roles at the release
    await dbRows("INSERT INTO page_permissions (role, page_slug, access_level) VALUES ('warehouse-manager', '/operations/po-working', 'viewer'), ('demand-planner', '/approvals', 'viewer') ON DUPLICATE KEY UPDATE access_level = 'viewer'");
    forgetAccess();
    const now = new Date();
    const wh = (code: string, city: string) => insert('master_facilities', { code, name: code, is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH', pickup_location: city, allow_internal_transfer: 1 });
    const mum = await wh('MUM_WAREHOUSE2', 'Mumbai'), ggn = await wh('GGN_WAREHOUSE', 'Gurgaon'), hyp = await wh('HYP_B2B_GGN', 'gurgaon');
    const channel = await insert('master_channels', { id: 9002, slug: 'ggn-warehouse', display_name: 'GGN_WAREHOUSE', db_aliases: ['GGN_WAREHOUSE'], has_processor: 0, is_active: 0 });
    const loc = await insert('details_channels', { channel_id: channel, channel_name: 'GGN_WAREHOUSE', channel_location_code: 'Gurgaon', transfer_facility_id: ggn, transfer_po_prefix: 'GGN_PFX', channel_category: 'D2C', is_active: 1, created_at: now, updated_at: now });
    for (const from of [mum, hyp]) await insert('d2c_transfer_routes', { dispatch_facility_id: from, location_id: loc, uniware_channel_code: 'MWH_TRANSFER', customer_code: 'C', customer_name: 'T', vendor_code: 'V', is_active: 1 });
    for (const code of ['SKU-A', 'SKU-B']) await insert('master_skus', { pep_code: code, product_name: code, brand_name: 'mCaffeine', product_type: 'Main Unit', mrp: 100, is_active: 1, created_at: now, updated_at: now });
    const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
    runId = await insert('opw_engine_runs', { load_id: load, data_day: today, run_day: today, status: 'done', trigger_source: 'script' });
    await enginePo(runId, 1, 'GGN_WAREHOUSE', 'transfer', at(9), [
      line('SKU-A', { transfers: [{ from: 'MUM_WAREHOUSE2', qty: 20 }, { from: 'HYP_B2B_GGN', qty: 6 }] }),
      line('SKU-B', { transfers: [{ from: 'HYP_B2B_GGN', qty: 4 }] }), line('SKU-X', { transfers: [{ from: 'HYP_B2B_GGN', qty: 5 }] }),
    ]);
  });

  it('access, a bad list and an old run are refused; nothing is made', async () => {
    await api().post(`${V}/transfers/drafts`).send({}).expect(401);
    await post([row('SKU-A')], runId, viewer).expect(403);
    await post([]).expect(400);
    expect((await post([row('SKU-A')], runId + 1).expect(409)).body.error.code).toBe('OPW_TRANSFER_RUN_CHANGED');
    await post([row('NOT-SUGGESTED')]).expect(409);
    expect(await drafts()).toHaveLength(0);
  });

  it('an approver: one draft per route with the suggested qty, and never a second one', async () => {
    const [r] = (await post([row('SKU-A', 'HYP_B2B_GGN'), row('SKU-B', 'HYP_B2B_GGN')]).expect(201)).body.data.results;
    expect(r).toMatchObject({ status: 'created', units: 10, error: null });
    const made = await drafts();
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ facility: 'HYP_B2B_GGN', channel: 'GGN_WAREHOUSE', transferStage: 'draft', transferCode: r.transferCode, specialRemarksCOPT: `Open PO Working #${r.id}` });
    const list = (await api().get(`${V}/transfers`).set('Cookie', viewer.cookie).expect(200)).body.data.rows as { from: string; sku: string; status: string; coveredBy: string | null; sameCity: boolean }[];
    expect(list.find((x) => x.from === 'HYP_B2B_GGN' && x.sku === 'SKU-A')).toMatchObject({ status: 'in_transfer', coveredBy: r.transferCode, sameCity: true });
    expect(list.find((x) => x.from === 'MUM_WAREHOUSE2')).toMatchObject({ status: 'suggested', sameCity: false });
    const again = (await post([row('SKU-A', 'HYP_B2B_GGN')]).expect(201)).body.data;
    expect(again).toMatchObject({ results: [], skipped: [{ sku: 'SKU-A', coveredBy: r.transferCode }] });
    expect(await drafts()).toHaveLength(1);
  });

  it('two clicks at once make one draft', async () => {
    const both = await Promise.all([post([row('SKU-A', 'HYP_B2B_GGN')]), post([row('SKU-A', 'HYP_B2B_GGN')])]);
    expect(both.map((b) => b.status).filter((s) => s !== 201 && s !== 409)).toEqual([]);
    expect(await drafts()).toHaveLength(1);
  });

  it('refused by the D2C checks: the reason is told, and it can be asked again', async () => {
    const [r] = (await post([row('SKU-X', 'HYP_B2B_GGN')]).expect(201)).body.data.results;
    expect(r.status).toBe('failed');
    expect(r.error).toContain('SKU-X is not in the SKU master');
    const list = (await api().get(`${V}/transfers`).set('Cookie', viewer.cookie).expect(200)).body.data.rows as { sku: string; status: string }[];
    expect(list.find((x) => x.sku === 'SKU-X')?.status).toBe('suggested');
  });

  it('Planning side, another city: no approval, the draft is made at once', async () => {
    const [r] = (await post([row('SKU-A')]).expect(201)).body.data.results;
    expect(r).toMatchObject({ status: 'created', units: 20, error: null });
    expect(await drafts()).toHaveLength(1);
    expect((await api().get(A).set('Cookie', manager.cookie).expect(200)).body.data).toMatchObject({ open: 0, items: [] });
  });

  it('the warehouse asks with View only, same city too: waits for Planning; approve makes the draft once', async () => {
    const flags = async (who: TestLogin) => { const { mayAsk, direct } = (await api().get(`${V}/transfers`).set('Cookie', who.cookie).expect(200)).body.data as { mayAsk: boolean; direct: boolean }; return [mayAsk, direct]; };
    expect([await flags(warehouse), await flags(editor), await flags(viewer)]).toEqual([[true, false], [false, true], [false, false]]);
    const asked = (await post([row('SKU-A'), row('SKU-A', 'HYP_B2B_GGN')], runId, warehouse).expect(201)).body.data.results as { id: number; from: string; status: string }[];
    expect(asked.map((x) => x.status)).toEqual(['pending', 'pending']);
    expect(await drafts()).toHaveLength(0);
    expect((await post([row('SKU-A')], runId, warehouse).expect(201)).body.data.results).toEqual([]);
    const planner = await loginAs('demand-planner', { email: 'dp@mcaffeine.com' });
    const id = asked.find((x) => x.from === 'MUM_WAREHOUSE2')!.id;
    expect((await api().get(A).set('Cookie', planner.cookie).expect(200)).body.data).toMatchObject({ open: 2 });
    await api().post(`${A}/${id}/approve`).set('Cookie', warehouse.cookie).send({}).expect(403);
    await api().post(`${A}/${id}/approve`).set('Cookie', viewer.cookie).send({}).expect(403);
    const ok = (await api().post(`${A}/${id}/approve`).set('Cookie', planner.cookie).send({}).expect(200)).body.data;
    expect(ok.status).toBe('created');
    expect((await drafts()).map((d) => d.transferCode)).toEqual([ok.transferCode]);
    await api().post(`${A}/${id}/approve`).set('Cookie', manager.cookie).send({}).expect(409);
    expect(await drafts()).toHaveLength(1);
    // the rest of the page stays view only for the warehouse
    await api().post(`${V}/group-actions`).set('Cookie', warehouse.cookie).send({ action: 'transfer', runId, uids: [1] }).expect(403);
  });

  it('reject needs a reason, makes nothing, and the transfer can be asked again', async () => {
    const [r] = (await post([row('SKU-A')], runId, warehouse).expect(201)).body.data.results;
    await api().post(`${A}/${r.id}/reject`).set('Cookie', manager.cookie).send({}).expect(400);
    expect((await api().post(`${A}/${r.id}/reject`).set('Cookie', manager.cookie).send({ remark: 'Too late' }).expect(200)).body.data).toMatchObject({ status: 'rejected', remark: 'Too late' });
    expect(await drafts()).toHaveLength(0);
    expect((await post([row('SKU-A')], runId, warehouse).expect(201)).body.data.results[0].status).toBe('pending');
    await api().post(`${A}/999/approve`).set('Cookie', manager.cookie).send({}).expect(404);
  });
});
