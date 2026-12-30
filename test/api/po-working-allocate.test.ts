import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { setPoUniwareClient, type UniwarePoster } from '../../src/modules/po-uniware-sync/uniware-client';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb } from '../helpers/db';
import { BB } from '../helpers/fixtures';

/*
 * 'Allocate inventory' (2026-12-29): POST /po-working/picklists { allocate: true } first allocates the stock of POs that have
 * none (own switch OPW_ALLOCATE_ENABLED), reads each sale order again and only then makes the picklist. Uniware = a fake.
 */
const V = '/api/v1/po-working/picklists';
const GET_SO = '/services/rest/v1/oms/saleorder/get';
const ALLOC = '/services/rest/v1/oms/saleOrder/b2b/allocate/inventory';
const PICK = '/services/rest/v1/oms/picker/picklist/manual/create';
type Call = { path: string; payload: Record<string, unknown>; facility?: string };
let calls: Call[], orders: Record<string, Record<string, unknown>>, admin: TestLogin;
/** What Uniware does on allocate: how many of the items get stock, and whether its answer reaches us. */
let gives: Record<string, number>, answer: 'ok' | 'refused' | 'timeout';

const so = (code: string, allocated: number, total = 2) => ({
  code, status: 'PROCESSING',
  saleOrderItems: Array.from({ length: total }, (_, i) => ({ code: `${code}-${i}`, itemSku: `SKU${i}`, statusCode: i < allocated ? 'FULFILLABLE' : 'UNFULFILLABLE', totalQuantity: 5, cancelledQuantity: 0, shippingPackageCode: i < allocated ? `SP-${code}` : null })),
  shippingPackages: allocated ? [{ code: `SP-${code}`, status: 'CREATED' }] : [],
});
const fake: UniwarePoster = {
  post: async <T extends Record<string, unknown>>(path: string, payload: unknown, facility?: string): Promise<T> => {
    const p = payload as Record<string, unknown>;
    calls.push({ path, payload: p, facility });
    if (path === GET_SO) return { saleOrderDTO: orders[String(p.code)] } as unknown as T;
    if (path === ALLOC) {
      if (answer === 'refused') throw new Error(`${path} refused: ${JSON.stringify([{ message: 'NO_INVENTORY' }])}`);
      const code = (p.saleOrderCodes as string[])[0];
      orders[code] = so(code, gives[code] ?? 2);
      if (answer === 'timeout') throw new Error('The operation was aborted due to timeout');
      return { successful: true } as unknown as T;
    }
    return { picklist: { code: 'PK1' } } as unknown as T;
  },
};
const po = (poNumber: string, code: string) => insert('master_purchase_orders', { poNumber, channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', orderNo1: code, statusActive: 'Active', poGroup: 'Channel' });
const press = (body: Record<string, unknown>) => api().post(V).set('Cookie', admin.cookie).send(body);
const made = (path: string) => calls.filter((c) => c.path === path);

beforeEach(async () => {
  await resetDb();
  await insert('master_channels', { id: BB.id, slug: BB.slug, display_name: BB.name, db_aliases: [BB.name, BB.slug], has_processor: 1, is_active: 1, channel_type: 'B2B' });
  calls = []; gives = {}; answer = 'ok';
  orders = { a: so('a', 0), b: so('b', 0), done: so('done', 2) };
  setPoUniwareClient(fake);
  env.opwPicklist.enabled = true; env.opwPicklist.allocateEnabled = true;
  admin = await loginAs('admin');
});
afterEach(() => { setPoUniwareClient(null); env.opwPicklist.enabled = false; env.opwPicklist.allocateEnabled = false; });
afterAll(closeDb);

describe('allocate first', () => {
  it('off, or not asked for: nothing is allocated', async () => {
    const uid = await po('PO-A', 'a');
    env.opwPicklist.allocateEnabled = false;
    expect((await press({ poUids: [uid], allocate: true }).expect(409)).body.error.code).toBe('OPW_ALLOCATE_OFF');
    env.opwPicklist.allocateEnabled = true;
    expect((await press({ poUids: [uid] }).expect(409)).body.error.code).toBe('OPW_PICKLIST_NOTHING');
    expect(made(ALLOC)).toEqual([]);
    expect(await count('opw_picklists')).toBe(0);
  });

  it('preview says what would be allocated and writes nothing', async () => {
    const r = (await api().post(`${V}/preview`).set('Cookie', admin.cookie).send({ poUids: [await po('PO-A', 'a'), await po('PO-D', 'done')] }).expect(200)).body.data;
    expect(r).toMatchObject({ allocateEnabled: true, canGo: 1, canAllocate: 1, allocateUnits: 10 });
    expect(calls.every((c) => c.path === GET_SO)).toBe(true);
  });

  it('allocates only the POs that need it, then one picklist with every package', async () => {
    const uids = [await po('PO-A', 'a'), await po('PO-D', 'done')];
    const { run } = (await press({ poUids: uids, allocate: true, destination: 'STAGING' }).expect(201)).body.data;
    expect(made(ALLOC)).toEqual([{ path: ALLOC, facility: undefined, payload: { saleOrderCodes: ['a'], warehouseCode: 'MUM_WAREHOUSE2', inventoryAllocations: [{ soiCodes: ['a-0', 'a-1'], packageCode: 'a-P1' }] } }]);
    expect(made(PICK).map((c) => c.payload)).toEqual([{ shippingPackageCodes: ['SP-a', 'SP-done'], destination: 'STAGING' }]);
    expect(run).toMatchObject({ status: 'created', picklistCode: 'PK1' });
  });

  it('only part allocated: that PO is left out and says so, the others still go', async () => {
    gives = { a: 1 };
    const { run } = (await press({ poUids: [await po('PO-A', 'a'), await po('PO-B', 'b')], allocate: true }).expect(201)).body.data;
    expect(made(PICK)[0].payload.shippingPackageCodes).toEqual(['SP-b']);
    expect(run.status).toBe('created');
    expect(run.lines[0].error).toContain('only 5 of 10 units');
    expect(run.lines[1].error).toBeUndefined();
  });

  it('refused: Uniware\'s reason is kept and no picklist is made', async () => {
    answer = 'refused';
    const { run } = (await press({ poUids: [await po('PO-A', 'a')], allocate: true }).expect(201)).body.data;
    expect(run.status).toBe('failed');
    expect(run.error).toContain('NO_INVENTORY');
    expect(made(PICK)).toEqual([]);
  });

  it('no answer in time but Uniware did it: the second reading finds the package, asked only once', async () => {
    answer = 'timeout';
    const { run } = (await press({ poUids: [await po('PO-A', 'a')], allocate: true }).expect(201)).body.data;
    expect(run).toMatchObject({ status: 'created' });
    expect(made(ALLOC)).toHaveLength(1);
  });
});
