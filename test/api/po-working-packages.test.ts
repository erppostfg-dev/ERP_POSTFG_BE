import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';
import { poStatusOf, type OpwUniwareState } from '../../src/modules/po-working/opw-packages';

/*
 * Open PO Working step 9 (2026-12-07, option A = read only): packages / picklists stay in Uniware; the PO's stage comes
 * from what the PO Uniware sync stored (po_uniware_state) + the Uniware daily file; a PO the sync sees fully dispatched /
 * complete is done for the engine (its stock goes to the other POs); packed (not RTS) gets its own capacity column.
 * Nothing written. Dates relative to today.
 */
covers(['GET /po-working/packages/pos/:uid']);

const V = '/api/v1/po-working';
const WH = 'MUM_WAREHOUSE2';
const today = istToday();
const at = (n: number) => addDays(today, n);
let m: Masters;
let admin: TestLogin;
let viewer: TestLogin;
let mother: number;
let load: number;

const seedPo = async (poNumber: string, qty: number, deadline: string) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: WH, facilityId: mother, locationId: m.locationId, poDate: at(-3), labelsLink: deadline,
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel',
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: m.pepCode, qty, poValue: qty * 100, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const state = (uid: number, so: string, text: string, extra: Record<string, unknown> = {}) => insert('po_uniware_state', {
  po_uid: uid, so_code: `erp_${uid}`, so_status: so, packages_text: text, view_hash: 'x'.repeat(40), changed_at: new Date(), ...extra,
});
const soLine = (poNumber: string, allocated: number, unallocated: number) => insert('opw_so_lines', {
  load_id: load, sale_order_code: `SO-${poNumber}`, po_number: poNumber, sku_code: m.pepCode, facility_code: WH, status: 'PROCESSING',
  total_qty: allocated + unallocated, allocated_qty: allocated, unallocated_qty: unallocated,
});

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  mother = await insert('master_facilities', { code: WH, name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('packages from Uniware (read only)', () => {
  it('one PO: access, bad uid, not read yet, packages parsed', async () => {
    const uid = await seedPo('PK-1', 10, at(5));
    await api().get(`${V}/packages/pos/${uid}`).expect(401);
    await api().get(`${V}/packages/pos/${uid}`).set('Cookie', (await loginAs(null)).cookie).expect(403);
    await api().get(`${V}/packages/pos/abc`).set('Cookie', viewer.cookie).expect(400);
    expect((await api().get(`${V}/packages/pos/${uid}`).set('Cookie', viewer.cookie).expect(200)).body.data).toMatchObject({ uid, state: null });
    await state(uid, 'PROCESSING', 'PROCESSING | GM/2627/SP/1 PACKED, GM/2627/SP/2 READY_TO_SHIP', { couriers: 'Delhivery', awbs: 'AWB1' });
    const d = (await api().get(`${V}/packages/pos/${uid}`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(d.state).toMatchObject({
      soCode: `erp_${uid}`, soStatus: 'PROCESSING', couriers: 'Delhivery', awbs: 'AWB1', packagesCut: false,
      packages: [{ code: 'GM/2627/SP/1', status: 'PACKED', step: 'Packed' }, { code: 'GM/2627/SP/2', status: 'READY_TO_SHIP', step: 'RTS' }],
    });
  });

  it('stages on the PO list, POs finished in Uniware (dispatched / cancelled) left out and their stock freed, packed column in capacity, nothing written', async () => {
    await insert('opw_stock_batches', { load_id: load, facility_code: WH, sku_code: m.pepCode, expiry_date: null, kind: 'usable', qty: 10, blocked_qty: 0 });
    const sent = await seedPo('PK-SENT', 10, at(2)); // first in line, but Uniware has it dispatched
    const later = await seedPo('PK-LATER', 10, at(9)); // gets the 10 units because PK-SENT is done
    const packed = await seedPo('PK-PACKED', 6, at(20));
    const rts = await seedPo('PK-RTS', 4, at(21));
    const part = await seedPo('PK-PART', 10, at(22));
    const none = await seedPo('PK-NONE', 3, at(23));
    const cancelled = await seedPo('PK-CXL', 2, at(24));
    await state(sent, 'COMPLETE', 'COMPLETE | SP/7 DISPATCHED', { fully_dispatched: 1 });
    await state(packed, 'PROCESSING', 'PROCESSING | SP/1 PACKED, SP/2 READY_TO_SHIP');
    await state(rts, 'PROCESSING', 'PROCESSING | SP/9 READY_TO_SHIP');
    await state(cancelled, 'CANCELLED', 'CANCELLED | SP/3 CANCELLED');
    await soLine('PK-PACKED', 6, 0);
    await soLine('PK-RTS', 4, 0);
    await soLine('PK-PART', 5, 5);
    await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200);
    const before = { st: await count('po_uniware_state'), pos: await count('master_purchase_orders'), fin: await count('opw_final_actions') };

    const list = (await api().get(`${V}/open-pos`).set('Cookie', viewer.cookie).expect(200)).body.data;
    const row = (uid: number) => list.rows.find((r: { uid: number }) => r.uid === uid);
    // 2026-12-09: finished in Uniware = no work left = not on the list (counted in doneInUniware)
    expect(row(sent)).toBeUndefined();
    expect(row(cancelled)).toBeUndefined();
    expect(list.doneInUniware).toBe(2);
    expect(row(later).engine.tag).toBe('ready'); // PK-SENT's stock went to it
    expect(row(packed).pack).toMatchObject({ stage: 'packed', packages: 2, rtsPackages: 1, allSent: true, allRts: false, ready: false });
    expect(row(rts).pack).toMatchObject({ stage: 'rts', packages: 1, rtsPackages: 1, ready: true });
    expect(row(part).pack).toMatchObject({ stage: 'picklist_part', packages: 0, allSent: false });
    expect(row(none).pack).toMatchObject({ stage: 'not_read', packages: 0 });
    // PO status (PM 2026-12-28): the lowest of its shipments, each shipment beside it
    expect(row(packed).poStatus).toEqual({ status: 'packed', shipments: [{ code: 'SP/1', status: 'packed' }, { code: 'SP/2', status: 'rts' }], leftUnits: 0 });
    expect(row(rts).poStatus.status).toBe('rts');
    expect(row(part).poStatus.status).toBe('so_created');

    // capacity: packed (not RTS) = own column; RTS = off the tables; picking = allocated
    const cap = (await api().get(`${V}/capacity`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(cap.totals).toMatchObject({ packed: 6, allocated: 5 });
    expect((await api().get(`${V}/capacity/pos?col=packed`).set('Cookie', viewer.cookie).expect(200)).body.data.pos).toMatchObject([{ uid: packed, units: 6 }]);

    expect({ st: await count('po_uniware_state'), pos: await count('master_purchase_orders'), fin: await count('opw_final_actions') }).toEqual(before);
  });
});

describe('PO status (PM 2026-12-28)', () => {
  const st = (soStatus: string, packs: [string, string][], extra: Partial<OpwUniwareState> = {}) => ({
    soCode: 'erp_1', soStatus, fullyDispatched: false, qtyOrdered: 10, qtyCancelled: 0, qtyDispatched: 0,
    packages: packs.map(([code, status]) => ({ code, status, step: null })), ...extra,
  }) as OpwUniwareState;
  const of = (s: OpwUniwareState | undefined, code: string | null = 'erp_1', picked: string[] = []) => poStatusOf(s, null, code, new Set(picked));

  it('the lowest live package decides; every status of the ladder', () => {
    expect(of(st('CREATED', [])).status).toBe('so_created');
    expect(of(st('PROCESSING', [['A', 'CREATED']])).status).toBe('so_created');
    expect(of(st('PROCESSING', [['A', 'CREATED']]), 'erp_1', ['A']).status).toBe('picklist_created');
    expect(of(st('PROCESSING', [['A', 'PICKED'], ['B', 'DISPATCHED'], ['C', 'PACKED']]))).toMatchObject({ status: 'picked', shipments: [{ status: 'picked' }, { status: 'dispatched' }, { status: 'packed' }] });
    expect(of(st('PROCESSING', [['A', 'PICKING'], ['B', 'PICKED']])).status).toBe('picking');
    expect(of(st('PROCESSING', [['A', 'CANCELLED'], ['B', 'MANIFESTED']]))).toMatchObject({ status: 'rts', shipments: [{ code: 'B' }] });
    expect(of(st('COMPLETE', [['A', 'DISPATCHED']])).status).toBe('dispatched');
    expect(of(st('CANCELLED', [['A', 'CANCELLED']])).status).toBe('cancelled');
  });
  it('all packages sent but units left = dispatched with the units left', () => {
    expect(of(st('PROCESSING', [['A', 'DISPATCHED']], { qtyDispatched: 6 }))).toMatchObject({ status: 'dispatched', leftUnits: 4 });
  });
  it('no sale order code / not read / re-punched to a new code', () => {
    expect(of(undefined, null).status).toBe('not_in_uniware');
    expect(of(undefined).status).toBe('not_read');
    expect(of(st('CANCELLED', []), 'erp_1_1').status).toBe('not_read');
  });
});
