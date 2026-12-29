import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { setPoUniwareClient, type UniwarePoster } from '../../src/modules/po-uniware-sync/uniware-client';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { BB } from '../helpers/fixtures';

/* DEV ONLY (Uniware test mode): one press tries shippingPackage/create, then the B2B allocate call, only on the test facility. */
const PKG = '/services/rest/v1/oms/shippingPackage/create';
const ALLOC = '/services/rest/v1/oms/saleOrder/b2b/allocate/inventory';
const PICK = '/services/rest/v1/oms/picker/picklist/manual/create';
let calls: string[], works: string, done: boolean, admin: TestLogin;
const was = { ...env.uniwareTest };
const fake: UniwarePoster = {
  post: async <T extends Record<string, unknown>>(path: string): Promise<T> => {
    calls.push(path);
    if (path.endsWith('/saleorder/get')) {
      return { saleOrderDTO: { code: 'T1', status: 'CREATED', saleOrderItems: [{ code: 'i1', itemSku: 'S', statusCode: done ? 'FULFILLABLE' : 'UNFULFILLABLE', totalQuantity: 1, cancelledQuantity: 0, shippingPackageCode: done ? 'SP1' : null }], shippingPackages: done ? [{ code: 'SP1', status: 'CREATED' }] : [] } } as unknown as T;
    }
    if (path === PICK) return { picklist: { code: 'PK1' } } as unknown as T;
    if (path === works) { done = true; return { successful: true } as unknown as T; }
    throw new Error(`${path} refused: ${JSON.stringify([{ message: 'NO_STOCK' }])}`);
  },
};
const press = async (facility: string) => {
  const uid = await insert('master_purchase_orders', { poNumber: 'TEST', channel: 'BigBasket', facility, orderNo1: 'T1', statusActive: 'Active', poGroup: 'Channel' });
  return api().post('/api/v1/po-working/picklists').set('Cookie', admin.cookie).send({ poUids: [uid], allocate: true });
};
const writes = () => calls.filter((c) => !c.endsWith('/saleorder/get'));

beforeEach(async () => {
  await resetDb();
  await insert('master_channels', { id: BB.id, slug: BB.slug, display_name: BB.name, db_aliases: [BB.name, BB.slug], has_processor: 1, is_active: 1, channel_type: 'B2B' });
  calls = []; works = ''; done = false;
  setPoUniwareClient(fake);
  Object.assign(env.uniwareTest, { on: true, facility: 'TEST_FACILITY' });
  Object.assign(env.opwPicklist, { enabled: true, allocateEnabled: true });
  admin = await loginAs('admin');
});
afterEach(() => { setPoUniwareClient(null); Object.assign(env.uniwareTest, was); Object.assign(env.opwPicklist, { enabled: false, allocateEnabled: false }); });
afterAll(closeDb);

it('any other warehouse is refused before a write', async () => {
  works = PKG;
  expect((await press('MUM_WAREHOUSE2')).body.error.code).toBe('OPW_PICKLIST_TEST_ONLY');
  expect(writes()).toEqual([]);
});
it('create package allocates: the second call is never made', async () => {
  works = PKG;
  const { run } = (await press('TEST_FACILITY')).body.data;
  expect(writes()).toEqual([PKG, PICK]);
  expect(run).toMatchObject({ status: 'created', packageCodes: ['SP1'] });
  expect(run.lines[0].tried).toHaveLength(1);
});
it('create package does not: the B2B call is tried, both answers kept', async () => {
  works = ALLOC;
  const { run } = (await press('TEST_FACILITY')).body.data;
  expect(writes()).toEqual([PKG, ALLOC, PICK]);
  expect(run.lines[0].tried[0]).toContain('NO_STOCK');
  expect(run.lines[0].tried[1]).toContain('i1=FULFILLABLE');
});
it('neither works: no picklist, the reasons are shown', async () => {
  const { run } = (await press('TEST_FACILITY')).body.data;
  expect(writes()).toEqual([PKG, ALLOC]);
  expect(run.status).toBe('failed');
  expect(run.error).toContain('neither call allocated');
});
