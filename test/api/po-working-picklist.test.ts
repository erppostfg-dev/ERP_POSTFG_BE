import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { setPoUniwareClient, UniwareHttpError, type UniwarePoster } from '../../src/modules/po-uniware-sync/uniware-client';
import { classifySaleOrder, uniwareProblem } from '../../src/modules/po-working/opw-picklist';
import type { SoDetail } from '../../src/modules/po-uniware-sync/sale-order';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';
import { covers } from '../helpers/routes';
import { BB } from '../helpers/fixtures';

/*
 * Open PO Working rollout item 9 (2026-12-17): picklists in Uniware. Preview reads saleorder/get only; Create (switch
 * OPW_PICKLIST_ENABLED + the special permission) reads again, makes shipping packages for allocated loose items, then
 * ONE picklist for every ready package; every press is an opw_picklists row. Uniware = a fake client (records calls).
 */
covers(['GET /po-working/picklists', 'POST /po-working/picklists/preview', 'POST /po-working/picklists', 'PUT /po-working/picklists/settings']);

const V = '/api/v1/po-working';
const GET_SO = '/services/rest/v1/oms/saleorder/get';
const PKG = '/services/rest/v1/oms/shippingPackage/create';
const PICK = '/services/rest/v1/oms/picker/picklist/manual/create';
const PICK_STAGING = '/services/rest/v1/oms/picker/picklist/staging/manual/create';

type Call = { path: string; payload: Record<string, unknown>; facility?: string };
let calls: Call[];
let orders: Record<string, Record<string, unknown> | null>;
let failPicklist: boolean;
let readStatus: number | null;
let packageExists: Record<string, unknown> | null;
let admin: TestLogin;
let viewer: TestLogin;

const item = (code: string, status: string, pkg: string | null = null) => ({ code, itemSku: 'SKU1', statusCode: status, totalQuantity: 1, cancelledQuantity: 0, shippingPackageCode: pkg });
const fake: UniwarePoster = {
  post: async <T extends Record<string, unknown>>(path: string, payload: unknown, facility?: string): Promise<T> => {
    const p = payload as Record<string, unknown>;
    calls.push({ path, payload: p, facility });
    if (path === GET_SO) {
      if (readStatus) throw new UniwareHttpError(readStatus, `${readStatus} from ${path}: <html>denied</html>`);
      const so = orders[String(p.code)];
      if (!so) throw new Error(`${path} refused: ${JSON.stringify([{ message: 'INVALID_SALE_ORDER_CODE' }])}`);
      return { saleOrderDTO: so } as unknown as T;
    }
    if (path === PKG && packageExists) {
      orders[String(p.saleOrderCode)] = packageExists; // Uniware made it by itself between our read and our create
      throw new Error(`${path} refused: ${JSON.stringify([{ message: 'INVALID_SALE_ORDER_STATE', description: 'Package already created for saleOrderItem: i2' }])}`);
    }
    if (path === PKG) return { shippingPackageCode: `SP-${String(p.saleOrderCode)}` } as unknown as T;
    if (failPicklist) throw new Error(`${path} refused: ${JSON.stringify([{ message: 'NOT_ALLOWED' }])}`);
    return { picklist: { code: 'PK1' } } as unknown as T;
  },
};
const po = (poNumber: string, code: string | null, facility = 'MUM_WAREHOUSE2') =>
  insert('master_purchase_orders', { poNumber, channel: 'BigBasket', facility, orderNo1: code, statusActive: 'Active', poGroup: 'Channel' });

beforeEach(async () => {
  await resetDb();
  // master_purchase_orders.channel links to master_channels.display_name (fk_master_po_channel)
  await insert('master_channels', { id: BB.id, slug: BB.slug, display_name: BB.name, db_aliases: [BB.name, BB.slug], has_processor: 1, is_active: 1, channel_type: 'B2B' });
  calls = []; failPicklist = false; readStatus = null; packageExists = null;
  orders = {
    'erp_ready': { code: 'erp_ready', status: 'PROCESSING', saleOrderItems: [item('i1', 'FULFILLABLE', 'SP9')], shippingPackages: [{ code: 'SP9', status: 'CREATED' }] },
    'erp_loose': { code: 'erp_loose', status: 'PROCESSING', saleOrderItems: [item('i2', 'FULFILLABLE'), item('i3', 'UNFULFILLABLE')], shippingPackages: [] },
    'erp_picked': { code: 'erp_picked', status: 'PROCESSING', saleOrderItems: [item('i4', 'FULFILLABLE', 'SP7')], shippingPackages: [{ code: 'SP7', status: 'PICKING' }] },
    'erp_noalloc': { code: 'erp_noalloc', status: 'PROCESSING', saleOrderItems: [item('i5', 'UNFULFILLABLE')], shippingPackages: [] },
  };
  setPoUniwareClient(fake);
  env.opwPicklist.enabled = false;
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterEach(() => { setPoUniwareClient(null); env.opwPicklist.enabled = false; });
afterAll(closeDb);

describe('classifySaleOrder', () => {
  it('sorts a sale order into ready / needs a package / picked / not allocated / not in Uniware', () => {
    const c = (k: string) => classifySaleOrder(orders[k] ? { code: k, status: 'PROCESSING', items: (orders[k].saleOrderItems as ReturnType<typeof item>[]).map((i) => ({ code: i.code, itemSku: i.itemSku, statusCode: i.statusCode, packageCode: i.shippingPackageCode, counted: true, total: 1, cancelled: 0, completed: 0, sellingPrice: null })), packages: (orders[k].shippingPackages as { code: string; status: string }[]).map((p) => ({ code: p.code, status: p.status, dispatchedAt: null, awb: null, courier: null, courierStatus: null, trackingLink: null, deliveredAt: null, invoiceCode: null, invoiceDisplayCode: null, invoiceDate: null, value: null })) } : null);
    expect(c('erp_ready')).toMatchObject({ state: 'ready', packages: ['SP9'], items: [] });
    expect(c('erp_loose')).toMatchObject({ state: 'needs_package', items: ['i2'] });
    expect(c('erp_picked').state).toBe('picked');
    expect(c('erp_noalloc').state).toBe('not_allocated');
    expect(c('nothing').state).toBe('not_in_uniware');
  });
  // live 2026-12-28 (erp_b2b_20261226037): allocating in Uniware made the package, the items do not name it
  it('items without a package code that a package already holds are ready, never packaged again', () => {
    const it2 = (code: string, total: number) => ({ code, itemSku: code, statusCode: 'FULFILLABLE', packageCode: null, counted: true, total, cancelled: 0, completed: 0, sellingPrice: null });
    const pkg = (lines: { sku: string; qty: number }[], status = 'CREATED') => ({ code: 'SP1', status, lines }) as unknown as SoDetail['packages'][number];
    const so = (items: SoDetail['items'], packages: SoDetail['packages']): SoDetail => ({ code: 'x', status: 'PROCESSING', items, packages });
    expect(classifySaleOrder(so([it2('A', 4), it2('B', 18)], [pkg([{ sku: 'a', qty: 4 }, { sku: 'B', qty: 18 }])]))).toMatchObject({ state: 'ready', packages: ['SP1'], items: [], units: 22 });
    expect(classifySaleOrder(so([it2('A', 4)], [pkg([])]))).toMatchObject({ state: 'ready', items: [] });
    expect(classifySaleOrder(so([it2('A', 4), it2('C', 2)], [pkg([{ sku: 'A', qty: 4 }])]))).toMatchObject({ state: 'needs_package', items: ['C'], packages: ['SP1'] });
    expect(classifySaleOrder(so([it2('A', 4)], [pkg([{ sku: 'A', qty: 4 }], 'CANCELLED')]))).toMatchObject({ state: 'needs_package', items: ['A'], packages: [] });
  });
});

describe('preview (reads only)', () => {
  it('viewer sees per PO what a picklist would do; nothing written in Uniware', async () => {
    const ids = [await po('P1', 'erp_ready'), await po('P2', 'erp_loose'), await po('P3', 'erp_picked'), await po('P4', null), await po('P5', 'erp_ready', 'GGN_WAREHOUSE'), await po('P6', 'erp_missing')];
    const res = await api().post(`${V}/picklists/preview`).set('Cookie', viewer.cookie).send({ poUids: ids }).expect(200);
    const d = res.body.data as { warehouse: string; canGo: number; rows: { poNumber: string; state: string }[] };
    expect(d.warehouse).toBe('MUM_WAREHOUSE2');
    expect(d.rows.map((r) => r.state)).toEqual(['ready', 'needs_package', 'picked', 'no_code', 'other_warehouse', 'not_in_uniware']);
    expect(d.canGo).toBe(2);
    expect(calls.every((c) => c.path === GET_SO && c.facility === 'MUM_WAREHOUSE2')).toBe(true);
  });
  it('checks the PO list', async () => {
    await api().post(`${V}/picklists/preview`).set('Cookie', viewer.cookie).send({ poUids: [] }).expect(400);
    await api().post(`${V}/picklists/preview`).set('Cookie', viewer.cookie).send({ poUids: ['abc'] }).expect(400);
    await api().post(`${V}/picklists/preview`).set('Cookie', viewer.cookie).send({ poUids: [999999] }).expect(400);
    await api().post(`${V}/picklists/preview`).send({ poUids: [1] }).expect(401);
  });
});

describe('create', () => {
  it('refused while the switch is off, and without the permission', async () => {
    const id = await po('P1', 'erp_ready');
    expect((await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id] }).expect(409)).body.error.code).toBe('OPW_PICKLIST_OFF');
    env.opwPicklist.enabled = true;
    expect((await api().post(`${V}/picklists`).set('Cookie', viewer.cookie).send({ poUids: [id] }).expect(403)).body.error.code).toBe('OPW_PICKLIST_NOT_ALLOWED');
    expect(calls.filter((c) => c.path !== GET_SO)).toHaveLength(0);
  });
  it('makes a package for loose items, then one picklist of every ready package; skips the rest; records the press', async () => {
    env.opwPicklist.enabled = true;
    const ids = [await po('P1', 'erp_ready'), await po('P2', 'erp_loose'), await po('P3', 'erp_picked')];
    const res = await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: ids }).expect(201);
    expect(res.body.data.run).toMatchObject({ status: 'created', picklistCode: 'PK1', packageCodes: ['SP9', 'SP-erp_loose'] });
    const pkg = calls.filter((c) => c.path === PKG);
    expect(pkg).toEqual([{ path: PKG, payload: { saleOrderCode: 'erp_loose', saleOrderItemCodes: ['i2'] }, facility: 'MUM_WAREHOUSE2' }]);
    const pick = calls.filter((c) => c.path === PICK);
    expect(pick).toEqual([{ path: PICK, payload: { shippingPackageCodes: ['SP9', 'SP-erp_loose'], destination: 'INVOICING' }, facility: 'MUM_WAREHOUSE2' }]);
    const [row] = await rows('SELECT status, picklist_code FROM opw_picklists');
    expect(row).toMatchObject({ status: 'created', picklist_code: 'PK1' });
    const list = await api().get(`${V}/picklists`).set('Cookie', viewer.cookie).expect(200);
    expect(list.body.data.runs).toHaveLength(1);
  });
  it('Uniware test mode (dev only): picklist refused outside the test facility, no write', async () => {
    env.opwPicklist.enabled = true;
    const was = { ...env.uniwareTest };
    Object.assign(env.uniwareTest, { on: true, facility: 'TEST_FACILITY', channel: 'TEST_B2B' });
    try {
      const id = await po('P1', 'erp_ready');
      expect((await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id] }).expect(409)).body.error.code).toBe('OPW_PICKLIST_TEST_ONLY');
      expect(calls.filter((c) => c.path !== GET_SO)).toHaveLength(0);
      expect(await rows('SELECT id FROM opw_picklists')).toHaveLength(0);
    } finally { Object.assign(env.uniwareTest, was); }
  });
  it('"Package already created" = the package Uniware has goes into the picklist, no error', async () => {
    env.opwPicklist.enabled = true;
    packageExists = { code: 'erp_loose', status: 'PROCESSING', saleOrderItems: [item('i2', 'FULFILLABLE')], shippingPackages: [{ code: 'SP55', status: 'CREATED' }] };
    const id = await po('P9', 'erp_loose');
    const res = await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id] }).expect(201);
    expect(res.body.data.run).toMatchObject({ status: 'created', packageCodes: ['SP55'], error: null });
    expect(calls.filter((c) => c.path === PICK).map((c) => c.payload.shippingPackageCodes)).toEqual([['SP55']]);
  });
  it('nothing to pick = 409 and no write', async () => {
    env.opwPicklist.enabled = true;
    const id = await po('P3', 'erp_picked');
    expect((await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id] }).expect(409)).body.error.code).toBe('OPW_PICKLIST_NOTHING');
    expect(await rows('SELECT id FROM opw_picklists')).toHaveLength(0);
  });
  it('Uniware refusing the picklist = a failed row with its message', async () => {
    env.opwPicklist.enabled = true; failPicklist = true;
    const id = await po('P1', 'erp_ready');
    const res = await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id] }).expect(201);
    expect(res.body.data.run.status).toBe('failed');
    expect(res.body.data.run.error).toContain('NOT_ALLOWED');
  });
  it('staging to invoicing uses the staging endpoint without destination', async () => {
    env.opwPicklist.enabled = true;
    await api().put(`${V}/picklists/settings`).set('Cookie', admin.cookie).send({ destination: 'STAGING_TO_INVOICING' }).expect(200);
    const id = await po('P1', 'erp_ready');
    await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id] }).expect(201);
    expect(calls.filter((c) => c.path === PICK_STAGING)).toEqual([{ path: PICK_STAGING, payload: { shippingPackageCodes: ['SP9'] }, facility: 'MUM_WAREHOUSE2' }]);
  });
});

describe('destination per warehouse + per press (2026-12-24)', () => {
  it('preview shows the warehouse default, else the general one', async () => {
    const id = await po('P1', 'erp_ready');
    const general = await api().post(`${V}/picklists/preview`).set('Cookie', viewer.cookie).send({ poUids: [id] }).expect(200);
    expect(general.body.data).toMatchObject({ destination: 'INVOICING', destinationSource: 'default' });
    await api().put(`${V}/picklists/settings`).set('Cookie', admin.cookie).send({ warehouses: { MUM_WAREHOUSE2: 'STAGING' } }).expect(200);
    const own = await api().post(`${V}/picklists/preview`).set('Cookie', viewer.cookie).send({ poUids: [id] }).expect(200);
    expect(own.body.data).toMatchObject({ destination: 'STAGING', destinationSource: 'warehouse' });
  });
  it('create uses the warehouse default; the press choice wins over it; a bad choice is refused before any write', async () => {
    env.opwPicklist.enabled = true;
    await api().put(`${V}/picklists/settings`).set('Cookie', admin.cookie).send({ warehouses: { MUM_WAREHOUSE2: 'STAGING', GGN_WAREHOUSE: 'INVOICING' } }).expect(200);
    const id = await po('P1', 'erp_ready');
    await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id] }).expect(201);
    await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id], destination: 'INVOICING' }).expect(201);
    expect(calls.filter((c) => c.path === PICK).map((c) => c.payload.destination)).toEqual(['STAGING', 'INVOICING']);
    expect((await rows('SELECT destination FROM opw_picklists ORDER BY id')).map((r) => r.destination)).toEqual(['STAGING', 'INVOICING']);
    const before = calls.length;
    const bad = await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id], destination: 'DOCK' }).expect(400);
    expect(bad.body.error.details[0].field).toBe('destination');
    expect(calls.length).toBe(before);
  });
  it('settings: warehouses checked, saved, cleared with null; overview lists recent warehouses + configured ones', async () => {
    const bad = await api().put(`${V}/picklists/settings`).set('Cookie', admin.cookie).send({ warehouses: { MUM_WAREHOUSE2: 'DOCK', '': 'STAGING' } }).expect(400);
    expect((bad.body.error.details as { field: string }[]).map((x) => x.field).sort()).toEqual(['warehouses.(empty)', 'warehouses.MUM_WAREHOUSE2']);
    await api().put(`${V}/picklists/settings`).set('Cookie', admin.cookie).send({ warehouses: ['x'] }).expect(400);
    await api().put(`${V}/picklists/settings`).set('Cookie', admin.cookie).send({ warehouses: { MUM_WAREHOUSE2: 'STAGING', KOL_WAREHOUSE: 'STAGING_TO_INVOICING' } }).expect(200);
    const cleared = await api().put(`${V}/picklists/settings`).set('Cookie', admin.cookie).send({ warehouses: { KOL_WAREHOUSE: null } }).expect(200);
    expect(cleared.body.data.warehouses).toEqual({ MUM_WAREHOUSE2: 'STAGING' });
    await insert('master_purchase_orders', { poNumber: 'P9', channel: 'BigBasket', facility: 'GGN_WAREHOUSE', orderNo1: null, statusActive: 'Active', poGroup: 'Channel', poDate: new Date() });
    const list = await api().get(`${V}/picklists`).set('Cookie', viewer.cookie).expect(200);
    expect(list.body.data.warehouses).toEqual(expect.arrayContaining(['GGN_WAREHOUSE', 'MUM_WAREHOUSE2']));
    expect(list.body.data.settings.warehouses).toEqual({ MUM_WAREHOUSE2: 'STAGING' });
  });
});

describe('settings', () => {
  it('admin only; values checked', async () => {
    await api().put(`${V}/picklists/settings`).set('Cookie', viewer.cookie).send({ maxPos: 5 }).expect(403);
    const bad = await api().put(`${V}/picklists/settings`).set('Cookie', admin.cookie).send({ destination: 'X', maxPos: 0 }).expect(400);
    expect((bad.body.error.details as { field: string }[]).map((x) => x.field).sort()).toEqual(['destination', 'maxPos']);
    const ok = await api().put(`${V}/picklists/settings`).set('Cookie', admin.cookie).send({ maxPos: 2 }).expect(200);
    expect(ok.body.data).toMatchObject({ destination: 'INVOICING', maxPos: 2 });
    await api().post(`${V}/picklists/preview`).set('Cookie', viewer.cookie).send({ poUids: [1, 2, 3] }).expect(400);
  });
});

describe('Uniware errors in plain words', () => {
  it('says what was tried, why and what to do', () => {
    expect(uniwareProblem(new UniwareHttpError(403, '403 from x: <html/>'), 'picklist')).toMatch(/did not let our login create the picklist \(HTTP 403\).*Uniware admin/);
    expect(uniwareProblem(new UniwareHttpError(429, '429'), 'package')).toMatch(/too many calls/);
    expect(uniwareProblem(new UniwareHttpError(502, '502'), 'read')).toMatch(/error of its own while trying to read the sale order \(HTTP 502\)/);
    expect(uniwareProblem(new UniwareHttpError(401, 'Uniware login failed, 401: bad'), 'read')).toMatch(/Uniware login failed/);
    expect(uniwareProblem(new Error(`/p refused: ${JSON.stringify([{ message: 'Package not in CREATED state' }])}`), 'picklist')).toBe('Uniware refused to create the picklist: Package not in CREATED state');
    expect(uniwareProblem(new Error('/p refused: {"successful":false,"message":null}'), 'picklist')).toMatch(/gave no reason.*"successful":false/);
    expect(uniwareProblem(new Error('The operation was aborted due to timeout'), 'package')).toMatch(/did not answer in time/);
  });
  it('a read refused by Uniware shows as one plain line per PO (no HTML)', async () => {
    readStatus = 403;
    const id = await po('P1', 'erp_ready');
    const res = await api().post(`${V}/picklists/preview`).set('Cookie', viewer.cookie).send({ poUids: [id] }).expect(200);
    const row = (res.body.data.rows as { state: string; reason: string }[])[0];
    expect(row.state).toBe('error');
    expect(row.reason).toMatch(/did not let our login read the sale order \(HTTP 403\)/);
    expect(row.reason).not.toContain('<');
  });
  it('picklist refused after a package was made: the message says the package exists', async () => {
    env.opwPicklist.enabled = true; failPicklist = true;
    const id = await po('P2', 'erp_loose');
    const res = await api().post(`${V}/picklists`).set('Cookie', admin.cookie).send({ poUids: [id] }).expect(201);
    expect(res.body.data.run.status).toBe('failed');
    expect(res.body.data.run.error).toMatch(/Uniware refused to create the picklist: NOT_ALLOWED.*SP-erp_loose were made in Uniware/);
  });
});
