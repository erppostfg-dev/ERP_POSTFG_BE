import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working rollout item 8 (2026-12-16): Transfers tab, READ ONLY. A finished engine run is seeded with known
 * lines (the engine's own transfer choice is covered in po-working-engine), so the roll-up is checked exactly: one row per
 * lane x SKU, POs covered, value saved at PO price and GMV, arrives by (pair days, else the setting), and what the source
 * keeps after its own POs and every transfer out. Done / not-mother POs are left out. Dates relative to today.
 */
covers(['GET /po-working/transfers']);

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
