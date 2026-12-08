import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensurePincodes, loadPincodes, pincodeInfo, pincodesFromDirectory, resetPincodes, stateName, stateOf } from '../../src/modules/pincodes/pincodes';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';
import { covers } from '../helpers/routes';

/*
 * Pincode fill (2026-12-08, user: "do the pincode fill"): master_pincodes decides the state of a bulk order address
 * (Uniware refused typed ones like "jammu" / "Kolkata") and fills an empty city; GET /bulk-orders/pincodes/:pincode
 * lets the forms fill them.
 */
covers(['GET /bulk-orders/pincodes/:pincode', 'GET /bulk-orders/states']);

const V = '/api/v1/bulk-orders';
const TOMORROW = new Date(Date.now() + 5.5 * 3600_000 + 86_400_000).toISOString().slice(0, 10);
let mkt: TestLogin;

const order = (address: Record<string, unknown>) => ({
  type: 'marketing', brand: 'mCaffeine', orderedBy: 'Brand team', receiverName: 'Ravi Kumar', receiverPhone: '9876543210',
  address, neededBy: TOMORROW, mode: 'Regular', priority: 'Normal', lines: [{ pepCode: 'SKU_A', qty: 10 }],
});

beforeEach(async () => {
  await resetDb();
  const now = new Date();
  await insert('master_skus', { pep_code: 'SKU_A', brand_name: 'mCaffeine', product_name: 'Coffee Body Scrub 100g', mrp: 100, is_active: 1, bulk_orderable: 1, created_at: now, updated_at: now });
  await rows('UPDATE bulk_type_settings SET approval_over_units = 0');
  // the directory rows of 3 pincodes -> the master (as npm run pincodes:load does)
  await loadPincodes(pincodesFromDirectory([
    { pincode: '700027', district: 'Kolkata', state: 'WEST BENGAL' },
    { pincode: '180001', district: 'Jammu', state: 'JAMMU & KASHMIR' },
    { pincode: '194101', district: 'Leh', state: 'JAMMU & KASHMIR' },
  ]), true);
  resetPincodes();
  mkt = await loginAs('bulk-marketing');
});
afterAll(closeDb);

describe('pincode master', () => {
  it('directory rows -> one row per pincode: our state spelling, Ladakh, the most common state / district, no-state rows skipped', () => {
    expect(stateName('JAMMU & KASHMIR', 'Jammu')).toBe('Jammu and Kashmir');
    expect(stateName('JAMMU & KASHMIR', 'Kargil')).toBe('Ladakh');
    expect(stateName('CHATTISGARH', 'Raipur')).toBe('Chhattisgarh');
    expect(stateName('UTTAR PRADESH', 'Lucknow')).toBe('Uttar Pradesh');
    expect(stateName('NULL', 'x')).toBeNull();
    const list = pincodesFromDirectory([
      { pincode: '783123', district: 'Goalpara', state: 'ASSAM' }, { pincode: '783123', district: 'Goalpara', state: 'ASSAM' },
      { pincode: '783123', district: 'West Garo Hills', state: 'MEGHALAYA' }, { pincode: '533296', district: 'East Godavari', state: 'NULL' },
      { pincode: '012345', district: 'Bad', state: 'GOA' },
    ]);
    expect(list).toEqual([{ pincode: '783123', city: 'Goalpara', state: 'Assam' }]);
  });

  it('an empty list (read before the load) is read again after a minute, not after 6 h', async () => {
    await rows('DELETE FROM master_pincodes');
    resetPincodes();
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      await ensurePincodes();
      expect(pincodeInfo('700027')).toBeNull();
      await rows("INSERT INTO master_pincodes (pincode, city, state) VALUES ('700027', 'Kolkata', 'West Bengal')");
      vi.setSystemTime(t0 + 30_000);
      await ensurePincodes();
      expect(pincodeInfo('700027')).toBeNull();
      vi.setSystemTime(t0 + 61_000);
      await ensurePincodes();
      expect(pincodeInfo('700027')?.state).toBe('West Bengal');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a second load writes only what changed', async () => {
    const again = await loadPincodes(pincodesFromDirectory([{ pincode: '700027', district: 'Kolkata', state: 'WEST BENGAL' }, { pincode: '110052', district: 'North West Delhi', state: 'DELHI' }]), true);
    expect(again).toEqual({ total: 2, added: 1, changed: 0, same: 1 });
  });
});

describe('GET /bulk-orders/pincodes/:pincode', () => {
  it('needs a login; a bad pincode = 400, unknown = 404, known = city + state', async () => {
    await api().get(`${V}/pincodes/700027`).expect(401);
    await api().get(`${V}/pincodes/12AB`).set('Cookie', mkt.cookie).expect(400);
    expect((await api().get(`${V}/pincodes/999999`).set('Cookie', mkt.cookie).expect(404)).body.error.code).toBe('PINCODE_NOT_FOUND');
    expect((await api().get(`${V}/pincodes/700027`).set('Cookie', mkt.cookie).expect(200)).body.data).toEqual({ pincode: '700027', city: 'Kolkata', state: 'West Bengal' });
    expect((await api().get(`${V}/pincodes/194101`).set('Cookie', mkt.cookie).expect(200)).body.data.state).toBe('Ladakh');
  });
});

describe('bulk order address: the pincode decides the state', () => {
  it('a known pincode: the typed state is replaced ("Kolkata" -> West Bengal), the typed city kept', async () => {
    await api().post(V).set('Cookie', mkt.cookie).send(order({ line: '5 Alipore Road', city: 'Alipore', state: 'Kolkata', pincode: '700027' })).expect(201);
    const [o] = await rows<{ city: string; state: string }>('SELECT city, state FROM bulk_orders');
    expect(o).toEqual({ city: 'Alipore', state: 'West Bengal' });
  });

  it('a known pincode with no city / state typed: both filled', async () => {
    await api().post(V).set('Cookie', mkt.cookie).send(order({ line: 'Gandhi Nagar', pincode: '180001' })).expect(201);
    const [o] = await rows<{ city: string; state: string }>('SELECT city, state FROM bulk_orders');
    expect(o).toEqual({ city: 'Jammu', state: 'Jammu and Kashmir' });
  });

  it('an unknown pincode: city + state still required, kept as typed', async () => {
    const bad = await api().post(V).set('Cookie', mkt.cookie).send(order({ line: 'Somewhere', pincode: '999999' })).expect(400);
    const fields = (bad.body as { error: { details: { field: string }[] } }).error.details.map((d) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['address.city', 'address.state']));
    await api().post(V).set('Cookie', mkt.cookie).send(order({ line: 'Somewhere', city: 'Town', state: 'Goa', pincode: '999999' })).expect(201);
    const [o] = await rows<{ state: string }>('SELECT state FROM bulk_orders');
    expect(o.state).toBe('Goa');
  });
});

/*
 * State = one of the list (2026-12-08, user: "state = a dropdown"): MKT-2026-0160 had pincode 201318 (not in the
 * pincode list) and state "Noida" (a city) -> Uniware refused the sale order 6 times.
 */
describe('state from the list when the pincode is unknown', () => {
  it('stateOf: the list spelling, other spellings, cities refused', () => {
    expect(stateOf('uttar pradesh')).toBe('Uttar Pradesh');
    expect(stateOf('  WEST-BENGAL ')).toBe('West Bengal');
    expect(stateOf('Orissa')).toBe('Odisha');
    expect(stateOf('Jammu & Kashmir')).toBe('Jammu and Kashmir');
    expect(stateOf('Noida')).toBeNull();
    expect(stateOf('Kolkata')).toBeNull();
    expect(stateOf('')).toBeNull();
  });

  it('GET /bulk-orders/states: needs a login; the 36 states / union territories', async () => {
    await api().get(`${V}/states`).expect(401);
    const list = (await api().get(`${V}/states`).set('Cookie', mkt.cookie).expect(200)).body.data as string[];
    expect(list).toHaveLength(36);
    expect(list).toEqual(expect.arrayContaining(['Uttar Pradesh', 'West Bengal', 'Ladakh', 'Delhi']));
  });

  it('an unknown pincode + a city in State (MKT-2026-0160) = 400 on address.state; a state in any case = saved in the list spelling', async () => {
    const bad = await api().post(V).set('Cookie', mkt.cookie).send(order({ line: 'Tower N2, Eco Village 1', city: 'Uttar Pradesh', state: 'Noida', pincode: '201318' })).expect(400);
    const d = (bad.body as { error: { details: { field: string; message: string }[] } }).error.details;
    expect(d.map((x) => x.field)).toEqual(['address.state']);
    expect(d[0].message).toContain('"Noida" is not a state');
    await api().post(V).set('Cookie', mkt.cookie).send(order({ line: 'Tower N2, Eco Village 1', city: 'Greater Noida', state: 'uttar pradesh', pincode: '201318' })).expect(201);
    const [o] = await rows<{ state: string }>('SELECT state FROM bulk_orders');
    expect(o.state).toBe('Uttar Pradesh');
  });

  it('a known pincode still wins over a wrong typed state (no 400)', async () => {
    await api().post(V).set('Cookie', mkt.cookie).send(order({ line: '5 Alipore Road', city: 'Alipore', state: 'Noida', pincode: '700027' })).expect(201);
    const [o] = await rows<{ state: string }>('SELECT state FROM bulk_orders');
    expect(o.state).toBe('West Bengal');
  });
});
