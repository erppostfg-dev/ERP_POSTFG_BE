import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';
import { isComplete } from '../../src/modules/po-working/opw-packages';

/*
 * Complete Orders (PM 2026-12-28, POSTFG-64): GET /po-working/complete-pos + the open list without them. Complete = every
 * shipment RTS or further with nothing left, dispatched, or cancelled (Uniware or the team). Each PO is in exactly one tab.
 */
covers(['GET /po-working/complete-pos']);

const V = '/api/v1/po-working';
const today = istToday();
const ago = (n: number) => addDays(today, -n);
let m: Masters;
let viewer: TestLogin;

const po = async (poNumber: string, extra: Record<string, unknown> = {}) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: m.facilityCode, facilityId: m.facilityId, locationId: m.locationId, poDate: ago(5),
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel', orderNo1: `erp_${poNumber}`, ...extra,
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: m.pepCode, qty: 10, poValue: 100, gmv: 200, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const state = (uid: number, code: string, text: string, extra: Record<string, unknown> = {}) => insert('po_uniware_state', {
  po_uid: uid, so_code: code, so_status: text.split(' | ')[0], packages_text: text, qty_ordered: 10, qty_cancelled: 0, qty_dispatched: 0, fully_dispatched: 0, ...extra,
});
type Row = { poNumber: string; status: string; closedBy: string; shipments: unknown[]; qty: number; value: number; gmv: number; teamStatus: string | null };
const get = async (path: string) => (await api().get(`${V}${path}`).set('Cookie', viewer.cookie).expect(200)).body.data as { rows: Row[]; complete?: number; doneInUniware?: number; days?: number; warehouses?: { count: number }[] };
const names = (d: { rows: Row[] }) => d.rows.map((r) => r.poNumber).sort();

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('GET /po-working/complete-pos', () => {
  it('needs a login and the page', async () => {
    await api().get(`${V}/complete-pos`).expect(401);
    await api().get(`${V}/complete-pos`).set('Cookie', (await loginAs(null)).cookie).expect(403);
  });

  it('all shipments RTS or further = complete; one behind or units left = open', async () => {
    await state(await po('ALL-RTS'), 'erp_ALL-RTS', 'PROCESSING | SP/1 READY_TO_SHIP, SP/2 DISPATCHED');
    await state(await po('ONE-PACKED'), 'erp_ONE-PACKED', 'PROCESSING | SP/3 PACKED, SP/4 DISPATCHED');
    await state(await po('PART-SENT'), 'erp_PART-SENT', 'PROCESSING | SP/5 DISPATCHED', { qty_dispatched: 6 });
    await po('NEW');
    const open = await get('/open-pos'), done = await get('/complete-pos');
    expect(names(open)).toEqual(['NEW', 'ONE-PACKED', 'PART-SENT']);
    expect(open).toMatchObject({ complete: 1, warehouses: [{ count: 3 }] });
    expect(names(done)).toEqual(['ALL-RTS']);
    expect(done.rows[0]).toMatchObject({ status: 'rts', closedBy: 'uniware', qty: 10, value: 100, gmv: 200, shipments: [{ code: 'SP/1', status: 'rts' }, { code: 'SP/2', status: 'dispatched' }] });
  });

  it('first package at RTS, units still with no stock: stays open (they are dispatched together)', () => {
    const daily = { allocated: 0, unallocated: 0, inProcess: 0, complete: 6 };
    const check = (unfulfillable: number, final: string | null = null) => isComplete({ status: 'rts', shipments: [], leftUnits: 0 }, undefined, { ...daily, unfulfillable }, final);
    expect([check(4), check(0), check(4, 'cancel_short')]).toEqual([false, true, true]);
  });

  it('dispatched and cancelled, by Uniware or by the team', async () => {
    await state(await po('UNI-DONE'), 'erp_UNI-DONE', 'COMPLETE | SP/1 DISPATCHED', { fully_dispatched: 1, qty_dispatched: 10 });
    await state(await po('UNI-CANCELLED'), 'erp_UNI-CANCELLED', 'CANCELLED');
    await po('TEAM-DISPATCHED', { statusWarehouse: 'Dispatched' });
    await po('TEAM-CANCELLED', { statusPlanning: 'Cancelled Shipment - Channel' });
    await po('INACTIVE', { statusActive: 'Inactive' });
    const rows = Object.fromEntries((await get('/complete-pos')).rows.map((r) => [r.poNumber, `${r.status} ${r.closedBy}`]));
    expect(rows).toEqual({ 'UNI-DONE': 'dispatched uniware', 'UNI-CANCELLED': 'cancelled uniware', 'TEAM-DISPATCHED': 'dispatched team', 'TEAM-CANCELLED': 'cancelled team' });
    expect((await get('/open-pos')).rows).toEqual([]);
  });

  it('a re-punched PO stays open while Uniware\'s stored answer is the old, cancelled code', async () => {
    await state(await po('REPUNCHED', { orderNo1: 'erp_R_1' }), 'erp_R', 'CANCELLED');
    expect(names(await get('/open-pos'))).toEqual(['REPUNCHED']);
    expect((await get('/complete-pos')).rows).toEqual([]);
  });

  it('PO date window: 15 days unless asked; an old PO still at RTS is always there', async () => {
    await po('OLD', { statusWarehouse: 'Dispatched', poDate: ago(20) });
    await state(await po('OLD-RTS', { poDate: ago(100) }), 'erp_OLD-RTS', 'PROCESSING | SP/1 READY_TO_SHIP');
    expect(names(await get('/complete-pos'))).toEqual(['OLD-RTS']);
    expect(names(await get('/complete-pos?days=30'))).toEqual(['OLD', 'OLD-RTS']);
    expect((await get('/complete-pos?days=999')).days).toBe(15);
  });
});
