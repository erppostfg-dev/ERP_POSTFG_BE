import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { forgetMasters } from '../../src/modules/masters/masters.cache';
import { forgetSharedFieldsReady } from '../../src/modules/masters/sku-shared-fields';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';

/*
 * Shared SKU fields (owner, 2026-12-17): category / subcategory (Pre-FG's, read-only here) and Continue / Discontinued
 * (either app; a label only) on common_skus; the PEP SKU list, the lifecycle change, the discontinued-on-POs report and
 * the PO Review line flag. The test DB's common_skus is its own table (migration CommonSkuFields added the columns).
 */
covers(['POST /masters/pep-skus/:id/lifecycle', 'GET /masters/pep-skus/discontinued-orders']);

const P = '/api/v1/masters/pep-skus';
let m: Masters;
let admin: TestLogin;

beforeEach(async () => {
  await resetDb();
  forgetSharedFieldsReady();
  m = await seedMasters();
  admin = await loginAs('admin');
});
afterAll(closeDb);

const commonId = async () => (await rows<{ id: number }>('SELECT common_sku_id id FROM master_skus WHERE id = ?', [m.pepSkuId]))[0].id;
const listed = async () => ((await api().get(P).set('Cookie', admin.cookie).expect(200)).body.data as Record<string, unknown>[]).find((r) => r.pepCode === m.pepCode)!;

describe('PEP SKU list', () => {
  it('shows the shared category / subcategory and Continue by default; no filling', async () => {
    expect(await listed()).toMatchObject({ category: null, subcategory: null, lifecycleStatus: 'continue' });
    await rows("UPDATE common_skus SET category = 'Body Care', subcategory = 'Body Scrub' WHERE id = ?", [await commonId()]);
    await forgetMasters(); // the list is cached
    const r = await listed();
    expect(r).toMatchObject({ category: 'Body Care', subcategory: 'Body Scrub', lifecycleStatus: 'continue' });
    expect(r).not.toHaveProperty('filling');
  });
});

describe('brand vs code (2026-12-17)', () => {
  it('flags a Uniware brand that differs from what the code implies', async () => {
    const { brandMismatch } = await import('../../src/modules/masters/brand-code-rule');
    expect(brandMismatch('MCFMUBX0428F0250', 'Hyphen')).toBe('mCaffeine');
    expect(brandMismatch('HYPMUBX038F030', 'mCaffeine')).toBe('Hyphen');
    expect(brandMismatch('DNDKTBX001', 'Drip N Dip')).toBeNull();
    expect(brandMismatch('MCaf349', 'Fien')).toBeNull(); // Fien stays Fien (2026-12-21)
    expect(brandMismatch('MCaf349', '0')).toBeNull();
    expect(await listed()).toMatchObject({ brandCodeSays: null }); // MCAFF_TEST_001, mCaffeine
    // Uniware says Hyphen (the shared uniware_brand); the tool keeps the code's brand
    await rows("UPDATE common_skus SET uniware_brand = 'Hyphen' WHERE id = ?", [await commonId()]);
    await forgetMasters();
    expect(await listed()).toMatchObject({ brand: 'mCaffeine', uniwareBrand: 'Hyphen', brandCodeSays: 'mCaffeine' });
  });
});

describe('Continue / Discontinued', () => {
  it('an editor sets it: shared column, SKU history (postfg) and Masters history (who); same value = no change', async () => {
    const res = await api().post(`${P}/${m.pepSkuId}/lifecycle`).set('Cookie', admin.cookie).send({ status: 'Discontinued' }).expect(200);
    expect(res.body.data).toMatchObject({ pepCode: m.pepCode, lifecycleStatus: 'discontinued', changed: true });
    expect((await rows<{ s: string }>('SELECT lifecycle_status s FROM common_skus WHERE id = ?', [await commonId()]))[0].s).toBe('discontinued');
    expect(await rows('SELECT source, target, action, field, old_value, new_value FROM history_details_skus WHERE sku_code = ?', [m.pepCode]))
      .toEqual([{ source: 'postfg', target: 'shared', action: 'changed', field: 'lifecycle_status', old_value: 'continue', new_value: 'discontinued' }]);
    const log = await rows<{ field_name: string; old_value: string; new_value: string; user_id: number }>(
      "SELECT field_name, old_value, new_value, user_id FROM master_change_logs WHERE row_key = ? AND field_name = 'lifecycleStatus'", [m.pepCode]);
    expect(log).toEqual([{ field_name: 'lifecycleStatus', old_value: 'continue', new_value: 'discontinued', user_id: admin.userId }]);
    expect((await api().post(`${P}/${m.pepSkuId}/lifecycle`).set('Cookie', admin.cookie).send({ status: 'discontinued' }).expect(200)).body.data.changed).toBe(false);
    // a label only: the SKU stays active
    expect((await rows<{ a: number }>('SELECT is_active a FROM master_skus WHERE id = ?', [m.pepSkuId]))[0].a).toBe(1);
  });

  it('a wrong status, an unknown row, a viewer', async () => {
    expect((await api().post(`${P}/${m.pepSkuId}/lifecycle`).set('Cookie', admin.cookie).send({ status: 'stopped' }).expect(400)).body.error.code).toBe('FIELD_NOT_ONE_OF');
    expect((await api().post(`${P}/999999/lifecycle`).set('Cookie', admin.cookie).send({ status: 'continue' }).expect(404)).body.error.code).toBe('MASTER_ROW_NOT_FOUND');
    const viewer = await loginAs('operations-executive');
    expect((await api().post(`${P}/${m.pepSkuId}/lifecycle`).set('Cookie', viewer.cookie).send({ status: 'continue' })).status).toBe(403);
  });
});

describe('discontinued SKUs on channel POs', () => {
  const po = async (poDate: string, qty: number, dispatched: number, extra: Record<string, unknown> = {}) => {
    const uid = await insert('master_purchase_orders', { poNumber: `PO-${poDate}-${qty}`, poDate, channel: 'BigBasket', statusPlanning: 'Confirmed', ...extra });
    await insert('details_purchase_orders', { shipmentOrderId: uid, srNo: '1', skuCode: m.pepCode, qty, poValue: qty * 100, dispatchedQty: dispatched });
    return uid;
  };

  it('per SKU: POs, units, value, dispatched, open; cancelled POs and other dates left out; CSV', async () => {
    await po('2026-12-01', 10, 4);
    await po('2026-12-05', 6, 0);
    await po('2026-12-06', 50, 0, { statusPlanning: 'Cancelled Shipment - Channel' });
    await po('2026-11-01', 7, 7);
    const get = (q: string) => api().get(`${P}/discontinued-orders${q}`).set('Cookie', admin.cookie).expect(200);
    expect((await get('')).body.data.rows).toEqual([]); // nothing discontinued yet
    await rows("UPDATE common_skus SET lifecycle_status = 'discontinued', category = 'Body Care' WHERE id = ?", [await commonId()]);
    const d = (await get('?from=2026-12-01&to=2026-12-31')).body.data;
    expect(d.rows).toEqual([expect.objectContaining({
      pepCode: m.pepCode, category: 'Body Care', pos: 2, channels: 1, orderedUnits: 16, orderedValue: 1600, dispatchedUnits: 4, openUnits: 12, lastPoDate: '2026-12-05',
    })]);
    const csv = await api().get(`${P}/discontinued-orders?format=csv`).set('Cookie', admin.cookie).expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.split('\r\n')[0]).toBe('PEP code,Product,Brand,Category,Subcategory,POs,Channels,Units ordered,Value ordered,Units dispatched,Units open,Last PO date');
    expect((await api().get(`${P}/discontinued-orders?from=12-2026`).set('Cookie', admin.cookie).expect(400)).body.error.code).toBe('FIELD_BAD_FORMAT');
  });
});
