import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays, cleanExpiry, deadlineOf } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working step 3 (2026-12-07): GET /po-working/open-pos = open POs from PO Overview, read only. Open = Active,
 * no dispatch date, no cancelled / dispatched / delivered status, PO date within 180 days, group Channel / D2C /
 * Marketing / Institutional. Deadline: current appointment -> first appointment (COPT) -> PO expiry (clean date) -> PO
 * date + closing TAT. Critical dispatch = deadline - lane days (warehouse x rate city of the location's pincode).
 * Dates are relative to today (no time bomb).
 */
covers(['GET /po-working/open-pos']);

const V = '/api/v1/po-working';
const today = istToday();
const ago = (n: number) => addDays(today, -n);
let m: Masters;
let viewer: TestLogin;

const po = (poNumber: string, extra: Record<string, unknown> = {}) => insert('master_purchase_orders', {
  poNumber, channel: 'BigBasket', facility: m.facilityCode, facilityId: m.facilityId, locationId: m.locationId, poDate: ago(5),
  statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel', ...extra,
});
const line = (uid: number, qty: number, value: number, extra: Record<string, unknown> = {}) => insert('details_purchase_orders', {
  shipmentOrderId: uid, skuCode: m.pepCode, qty, poValue: value, createdAt: new Date(), updatedAt: new Date(), ...extra,
});
const list = async (who: TestLogin = viewer) => (await api().get(`${V}/open-pos`).set('Cookie', who.cookie).expect(200)).body.data as {
  rows: Record<string, unknown>[]; warehouses: { code: string; isMother: boolean; count: number }[]; stock: unknown; truncated: boolean;
};

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('access', () => {
  it('needs a login and the page', async () => {
    await api().get(`${V}/open-pos`).expect(401);
    await api().get(`${V}/open-pos`).set('Cookie', (await loginAs(null)).cookie).expect(403);
    expect((await list()).rows).toEqual([]);
  });
});

describe('which POs are open', () => {
  it('keeps active, not dispatched, not cancelled / delivered, recent, our groups', async () => {
    await po('OPEN-1');
    await po('OPEN-PACKED', { statusWarehouse: 'Packed' });
    await po('OPEN-HOLD', { statusPlanning: 'Hold', statusWarehouse: 'Picking' });
    await po('INACTIVE', { statusActive: 'Inactive' });
    await po('DISPATCHED-DATE', { dispatchDate: ago(1) });
    await po('CANCELLED', { statusPlanning: 'Cancelled Shipment - Channel' });
    await po('WH-DISPATCHED', { statusWarehouse: 'Dispatched' });
    await po('DELIVERED', { statusLogistics: 'Delivered' });
    await po('TOO-OLD', { poDate: ago(181) });
    await po('OTHERS', { poGroup: 'Others' });
    const rows = (await list()).rows;
    expect(rows.map((r) => r.poNumber).sort()).toEqual(['OPEN-1', 'OPEN-HOLD', 'OPEN-PACKED']);
    expect(rows.find((r) => r.poNumber === 'OPEN-PACKED')?.status).toBe('Packed');
    expect(rows.find((r) => r.poNumber === 'OPEN-HOLD')?.status).toBe('Hold'); // planning's hold wins over the warehouse status
  });

  it('a PO whose balance moved to another PO (latest qty 0) still gives its original qty', async () => {
    const uid = await po('PO-MOVED');
    await line(uid, 50, 500, { updatedQty: 0, updatedPoValue: 0, gmv: 900, updatedGmv: 0 });
    expect((await list()).rows[0]).toMatchObject({ orderedQty: 0, originalQty: 50, orderedValue: 0, originalValue: 500, orderedGmv: 0, originalGmv: 900 });
  });

  it('ordered qty / value: updated values win; line count; sale order code; warehouse counts', async () => {
    const uid = await po('PO-Q', { orderNo1: 'erp_20261201001' });
    await line(uid, 10, 1000);
    await line(uid, 5, 500, { updatedQty: 3, updatedPoValue: 300 });
    const [r] = (await list()).rows;
    expect(r).toMatchObject({ orderedQty: 13, originalQty: 15, orderedValue: 1300, lines: 2, saleOrderCode: 'erp_20261201001', warehouse: m.facilityCode, isMother: false, uniware: null });
    expect((await list()).warehouses).toEqual([{ code: m.facilityCode, isMother: false, count: 1 }]);
  });
});

describe('deadline and critical dispatch', () => {
  it('appointment -> first appointment -> expiry -> PO date + closing TAT; minus the lane days', async () => {
    await insert('opw_channel_rules', { channel_id: m.channelId, po_type: 'B2B', priority: 1, closing_tat_days: 7 });
    await insert('opw_rate_cities', { name: 'Mumbai' });
    await insert('opw_pincode_rate_cities', { pincode: '400001', rate_city: 'Mumbai' });
    await insert('opw_lanes', { facility_id: m.facilityId, rate_city: 'Mumbai', ptl_days: null, train_days: 2, ftl_days: 1 });
    await po('APPT', { currentAppointmentDate: addDays(today, 10), firstAppointmentDateCOPT: addDays(today, 8), labelsLink: addDays(today, 12) });
    await po('FIRST', { firstAppointmentDateCOPT: addDays(today, 8), labelsLink: addDays(today, 12) });
    await po('EXPIRY', { labelsLink: addDays(today, 12) });
    await po('TAT', { labelsLink: 'see email', poDate: ago(2) });
    const by = Object.fromEntries((await list()).rows.map((r) => [r.poNumber, r]));
    expect(by.APPT).toMatchObject({ deadline: addDays(today, 10), deadlineSource: 'appointment', laneMode: 'Train', laneDays: 2, criticalDispatch: addDays(today, 8), rateCity: 'Mumbai', poType: 'B2B' });
    expect(by.FIRST).toMatchObject({ deadline: addDays(today, 8), deadlineSource: 'first_appointment' });
    expect(by.EXPIRY).toMatchObject({ deadline: addDays(today, 12), deadlineSource: 'expiry', expiry: addDays(today, 12) });
    expect(by.TAT).toMatchObject({ deadline: addDays(ago(2), 7), deadlineSource: 'closing_tat', expiry: null, closingTatDays: 7 });
    // sorted by critical dispatch, earliest first
    expect((await list()).rows.map((r) => r.poNumber)).toEqual(['TAT', 'FIRST', 'APPT', 'EXPIRY']);
  });

  it('no date anywhere and no closing TAT: no deadline, listed last', async () => {
    await po('NONE');
    const [r] = (await list()).rows;
    expect(r).toMatchObject({ deadline: null, deadlineSource: 'none', criticalDispatch: null, laneMode: null });
  });

  it('rules (pure)', () => {
    expect(cleanExpiry('2025-02-30')).toBeNull();
    expect(cleanExpiry(' 2025-12-31 ')).toBe('2025-12-31');
    expect(cleanExpiry('31/12/2025')).toBeNull();
    expect(deadlineOf({ currentAppointment: null, firstAppointment: null, expiry: null, poDate: '2026-12-01', closingTatDays: 0 })).toEqual({ deadline: '2026-12-01', source: 'closing_tat' });
  });
});

describe('lanes of a child warehouse', () => {
  it('a child warehouse with no lane of its own uses its mother warehouse lane (same building)', async () => {
    const mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
    const child = await insert('master_facilities', { code: 'MUM_Warehouse2', name: 'Bhiwandi child', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH', parent_facility_id: mother });
    await insert('opw_rate_cities', { name: 'Mumbai' });
    await insert('opw_pincode_rate_cities', { pincode: '400001', rate_city: 'Mumbai' });
    await insert('opw_lanes', { facility_id: mother, rate_city: 'Mumbai', ptl_days: 3, train_days: null, ftl_days: null });
    await po('CHILD', { facility: 'MUM_Warehouse2', facilityId: child });
    const [r] = (await list()).rows;
    expect(r).toMatchObject({ warehouse: 'MUM_Warehouse2', rateCity: 'Mumbai', laneMode: 'PTL', laneDays: 3 });
  });
});

describe('bulk order deadline', () => {
  it('a bulk order with no appointment takes the needed-by date from the portal', async () => {
    await insert('bulk_orders', {
      po_number: 'MKT-2026-0999', order_type: 'marketing', status: 'processing', ordered_by: 'a@mcaffeine.com', receiver_name: 'R', receiver_phone: '9999999999',
      address_line: 'Street 1', city: 'Pune', state: 'Maharashtra', pincode: '411001', priority: 'normal', line_count: 1, total_units: 5, total_mrp: 500,
      needed_by: addDays(today, 6),
    });
    await po('MKT-2026-0999', { channel: 'Bulk Marketing', poGroup: 'Marketing', locationId: null, labelsLink: addDays(today, 20) });
    const [r] = (await list()).rows;
    expect(r).toMatchObject({ deadline: addDays(today, 6), deadlineSource: 'needed_by' });
  });
});

describe('rate city by the pincode state', () => {
  it('a pincode in no master falls back to its state as a row of the Cities master', async () => {
    await insert('opw_rate_cities', { name: 'Rest of East' });
    await insert('opw_city_rate_cities', { city: 'Odisha', rate_city: 'Rest of East' });
    await insert('master_pincodes', { pincode: '751001', city: 'Bhubaneswar', state: 'Odisha' });
    const loc = await insert('details_channels', { channel_id: m.channelId, channel_name: 'BigBasket', channel_location_code: 'BBSR_1', consignee_pin_code: '751001', is_active: 1 });
    await po('STATE', { locationId: loc });
    const [r] = (await list()).rows;
    expect(r).toMatchObject({ rateCity: 'Rest of East', rateCityFrom: 'Pincode state' });
  });
});
