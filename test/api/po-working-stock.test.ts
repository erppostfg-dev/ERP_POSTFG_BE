import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { covers } from '../helpers/routes';
import { loadStock } from '../../src/modules/po-working/opw-stock';

/*
 * Open PO Working step 2 (2026-12-07): daily stock from the robot's daily Uniware files (S3, read only) into opw_stock_*
 * + opw_so_lines. The S3 reader is replaced by files handed in here. Only mother warehouses (MWH, no parent, active, exact
 * case) are kept; usable = GOOD + allocation on + sync on, the rest kept with its reason; fresh / aged worked out at read
 * time from the setting; open sale orders = not COMPLETE / CANCELLED; a failed load never replaces the good one.
 */
covers(['GET /po-working/stock/status', 'GET /po-working/stock', 'POST /po-working/stock/refresh']);

const files = vi.hoisted(() => ({
  day: '2026-11-27',
  key: 'k1',
  missing: false,
  text: { shelfwise: '', snapshot: '', saleOrders: '' },
}));
vi.mock('../../src/modules/po-working/opw-stock-source', async () => {
  const { appError } = await import('../../src/utils/AppError');
  const { ERROR_CODES, OPW_STOCK } = await import('../../src/constants');
  const by: Record<string, string> = { [OPW_STOCK.FILES.SHELFWISE]: 'shelfwise', [OPW_STOCK.FILES.SNAPSHOT]: 'snapshot', [OPW_STOCK.FILES.SALE_ORDERS]: 'saleOrders' };
  return {
    s3StockSource: {
      find: async () => {
        if (files.missing) throw appError(ERROR_CODES.OPW_STOCK_NO_FILES, OPW_STOCK.FILES.SHELFWISE);
        return Object.keys(by).map((name) => ({ name, day: files.day, key: `${files.key}/${name}` }));
      },
      read: async (f: { name: string }) => files.text[by[f.name] as keyof typeof files.text],
    },
  };
});

const V = '/api/v1/po-working';
let admin: TestLogin;
let viewer: TestLogin;

const SW_HEAD = 'Facility,Item Type SKU Code,Item Type Name,Inventory Type,Shelf,Inventory Allocation,Inventory Sync,Sku Mixing,Shelf On Hold,Quantity,Quantity Blocked,Is Ageing Stock,Quantity Not Found,Excess Quantity,Net Variance,Quantity Damaged,Priority,Section,Batch Code,Expiry';
const sw = (f: string, sku: string, type: string, alloc: string, sync: string, qty: number, blocked: number, expiry: string) =>
  `${f},${sku},"Scrub, 100g",${type},A1,${alloc},${sync},true,false,${qty},${blocked},No,0,0,0,0,0,DEF,B1,${expiry}`;
const SHELFWISE = [
  SW_HEAD,
  sw('MUM_WAREHOUSE2', 'SKU1', 'GOOD_INVENTORY', 'true', 'true', 100, 5, '2029-01-31'), // fresh
  sw('MUM_WAREHOUSE2', 'SKU1', 'GOOD_INVENTORY', 'true', 'true', 40, 0, '2029-01-31'), // same batch, other shelf: summed
  sw('MUM_WAREHOUSE2', 'SKU1', 'GOOD_INVENTORY', 'true', 'true', 30, 0, '2027-09-30'), // aged (10 months)
  sw('MUM_WAREHOUSE2', 'SKU1', 'GOOD_INVENTORY', 'true', 'true', 20, 0, '2027-02-15'), // short (< 6 months)
  sw('MUM_WAREHOUSE2', 'SKU1', 'GOOD_INVENTORY', 'true', 'true', 7, 0, '2026-10-01'), // expired
  sw('MUM_WAREHOUSE2', 'SKU1', 'GOOD_INVENTORY', 'true', 'true', 3, 0, ''), // no expiry
  sw('MUM_WAREHOUSE2', 'SKU1', 'BAD_INVENTORY', 'true', 'true', 11, 0, '2029-01-31'),
  sw('MUM_WAREHOUSE2', 'SKU1', 'QC_REJECTED', 'true', 'true', 12, 0, '2029-01-31'),
  sw('MUM_WAREHOUSE2', 'SKU1', 'GOOD_INVENTORY', 'false', 'true', 13, 0, '2029-01-31'), // allocation off
  sw('MUM_WAREHOUSE2', 'SKU1', 'GOOD_INVENTORY', 'true', 'false', 14, 0, '2029-01-31'), // sync off
  sw('mum_warehouse2', 'SKU1', 'GOOD_INVENTORY', 'true', 'true', 999, 0, '2029-01-31'), // child warehouse: not ours
  sw('DS_DARKSTORE', 'SKU1', 'GOOD_INVENTORY', 'true', 'true', 999, 0, '2029-01-31'), // not a mother warehouse
].join('\n');
const SNAPSHOT = [
  'Facility,Item Type Name,Item SkuCode,Open Sale,Inventory,Putaway Pending,Stock In Transfer,Open Purchase',
  'MUM_WAREHOUSE2,Scrub 100g,SKU1,2,200,4,0,50',
  'MUM_WAREHOUSE2,Face wash,SKU2,0,0,0,0,300', // nothing on hand, a purchase on the way: kept
  'MUM_WAREHOUSE2,Old item,SKU3,0,0,0,0,0', // all zero: left out
  'DS_DARKSTORE,Scrub 100g,SKU1,0,999,0,0,0',
].join('\n');
const SO_HEAD = 'Sale Order Code,Display Order Code,Item SKU Code,Channel Product ID,Item Type Name,Channel Name,Order Date as dd/mm/yyyy hh:MM:ss,Sale Order Status,Total Quantity,Unallocated Quantity,Unfulfillable Quantity,Allocated Quantity,Cancelled Quantity,In Process Quantity,Complete Quantity,Facility,Channel Shipping';
const SALE_ORDERS = [
  SO_HEAD,
  'erp_1,PO-1,SKU1,BB1,Scrub,CUSTOM_B2B,2026-11-20 10:00:00,PROCESSING,10,4,0,6,0,0,0,MUM_WAREHOUSE2,false',
  'erp_2,PO-2,SKU1,BB1,Scrub,CUSTOM_B2B,2026-11-21 10:00:00,CREATED,5,5,0,0,0,0,0,GGN_WAREHOUSE,false',
  'erp_3,PO-3,SKU1,BB1,Scrub,CUSTOM_B2B,2026-11-01 10:00:00,COMPLETE,8,0,0,0,0,0,8,MUM_WAREHOUSE2,false',
  'erp_4,PO-4,SKU1,BB1,Scrub,CUSTOM_B2B,2026-11-01 10:00:00,CANCELLED,8,0,0,0,8,0,0,MUM_WAREHOUSE2,false',
].join('\n');

beforeEach(async () => {
  await resetDb();
  const mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  await insert('master_facilities', { code: 'mum_warehouse2', name: 'Bhiwandi child', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH', parent_facility_id: mother });
  await insert('master_facilities', { code: 'DS_DARKSTORE', name: 'Dark store', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'DarkStore' });
  Object.assign(files, { day: '2026-11-27', key: 'k1', missing: false, text: { shelfwise: SHELFWISE, snapshot: SNAPSHOT, saleOrders: SALE_ORDERS } });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

const get = (who: TestLogin, path: string) => api().get(`${V}${path}`).set('Cookie', who.cookie);
const refresh = (who: TestLogin) => api().post(`${V}/stock/refresh`).set('Cookie', who.cookie);

describe('access', () => {
  it('needs a login; viewers read, only editors refresh; no page access = nothing', async () => {
    await api().get(`${V}/stock/status`).expect(401);
    await get(viewer, '/stock/status').expect(200);
    await get(viewer, '/stock').expect(200);
    await refresh(viewer).expect(403);
    await get(await loginAs(null), '/stock').expect(403);
    expect(await count('opw_stock_loads')).toBe(0);
  });
});

describe('load', () => {
  it('before any load: no current load, empty list', async () => {
    const s = (await get(viewer, '/stock/status').expect(200)).body.data;
    expect(s).toMatchObject({ current: null, lastAttempt: null, freshMonths: 18, shortMonths: 6 });
    expect((await get(viewer, '/stock').expect(200)).body.data).toMatchObject({ rows: [], total: 0 });
  });

  it('refresh: mother warehouses only, usable split by shelf life, the rest kept with its reason, open sale orders', async () => {
    const r = (await refresh(admin).expect(200)).body.data;
    expect(r.dataDay).toBe('2026-11-27');
    expect(r.counts.byWarehouse.MUM_WAREHOUSE2).toMatchObject({ usable: 200, bad: 11, qc_rejected: 12, allocation_off: 13, sync_off: 14, noExpiry: 3, blocked: 5 });
    expect(r.counts.saleOrders).toMatchObject({ rows: 4, openLines: 2, openPos: 2 });
    expect(await count('opw_stock_batches', 'facility_code <> ?', ['MUM_WAREHOUSE2'])).toBe(0);
    expect(await count('opw_so_lines')).toBe(2);
    const [so] = await rows<{ order_at: Date; facility_code: string }>("SELECT order_at, facility_code FROM opw_so_lines WHERE po_number = 'PO-1'");
    expect(so.facility_code).toBe('MUM_WAREHOUSE2');

    const status = (await get(viewer, '/stock/status').expect(200)).body.data;
    expect(status.current).toMatchObject({ id: r.loadId, dataDay: '2026-11-27', status: 'loaded', trigger: 'button' });

    const list = (await get(viewer, '/stock').expect(200)).body.data;
    expect(list.warehouses).toEqual([{ code: 'MUM_WAREHOUSE2', usable: 200, fresh: 140, leftOut: 50, skus: 1 }]);
    const sku1 = list.rows.find((x: { skuCode: string }) => x.skuCode === 'SKU1');
    expect(sku1).toMatchObject({
      warehouse: 'MUM_WAREHOUSE2', productName: 'Scrub, 100g', fresh: 140, aged: 30, short: 20, expired: 7, noExpiry: 3, usable: 200, blocked: 5,
      leftOut: 50, bad: 11, qcRejected: 12, allocationOff: 13, syncOff: 14, inventory: 200, openSale: 2, putawayPending: 4, openPurchase: 50,
    });
    expect(list.rows.map((x: { skuCode: string }) => x.skuCode).sort()).toEqual(['SKU1', 'SKU2']); // SKU3 all zero: left out
    expect((await get(viewer, '/stock?only=short').expect(200)).body.data.total).toBe(1);
    expect((await get(viewer, '/stock?q=face').expect(200)).body.data.rows[0].skuCode).toBe('SKU2');
  });

  it('a long PO number comes with a ` in front (Excel text mark, Blinkit): stored without it, open and closed orders', async () => {
    files.text.saleOrders = [SO_HEAD,
      'erp_5,`49990010166074,SKU1,BB1,Scrub,BLINKIT_B2B,2026-11-20 10:00:00,PROCESSING,10,0,0,10,0,0,0,MUM_WAREHOUSE2,false',
      'erp_6,`43886010099964,SKU1,BB1,Scrub,BLINKIT_B2B,2026-11-01 10:00:00,COMPLETE,8,0,0,0,0,0,8,MUM_WAREHOUSE2,false',
      'erp_7,PO`7,SKU1,BB1,Scrub,CUSTOM_B2B,2026-11-21 10:00:00,CREATED,5,5,0,0,0,0,0,MUM_WAREHOUSE2,false'].join('\n');
    await refresh(admin).expect(200);
    expect(await rows('SELECT po_number, allocated_qty FROM opw_so_lines ORDER BY sale_order_code')).toEqual([
      { po_number: '49990010166074', allocated_qty: 10 }, { po_number: 'PO`7', allocated_qty: 0 }, // only a mark in front goes
    ]);
    expect(await count('opw_so_closed_pos', 'po_number = ?', ['43886010099964'])).toBe(1);
  });

  it('fresh / aged follow the setting without a reload', async () => {
    await refresh(admin).expect(200);
    await api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ changes: { b2bMinShelfMonths: 9 } }).expect(200);
    const sku1 = (await get(viewer, '/stock?q=SKU1').expect(200)).body.data.rows[0];
    expect(sku1).toMatchObject({ fresh: 170, aged: 0, short: 20 });
    expect(await count('opw_stock_loads')).toBe(1);
  });

  it('a file missing a column: refused, the load marked failed, the previous good load stays on screen', async () => {
    const good = (await refresh(admin).expect(200)).body.data.loadId as number;
    files.key = 'k2';
    files.text.snapshot = 'Facility,Item SkuCode\nMUM_WAREHOUSE2,SKU1';
    const res = await refresh(admin).expect(422);
    expect(res.body.error.code).toBe('OPW_STOCK_BAD_FILE');
    const s = (await get(viewer, '/stock/status').expect(200)).body.data;
    expect(s.current.id).toBe(good);
    expect(s.lastAttempt).toMatchObject({ status: 'failed' });
    expect(s.lastAttempt.error).toContain('Inventory');
    expect((await get(viewer, '/stock').expect(200)).body.data.total).toBe(2);
  });

  it('no files in S3: 404, nothing written', async () => {
    files.missing = true;
    expect((await refresh(admin).expect(404)).body.error.code).toBe('OPW_STOCK_NO_FILES');
    expect(await count('opw_stock_loads')).toBe(0);
  });

  it('timer: the same S3 copies are not loaded twice; newer copies are', async () => {
    expect((await loadStock({ trigger: 'timer', onlyIfNew: true })).status).toBe('loaded');
    expect((await loadStock({ trigger: 'timer', onlyIfNew: true })).status).toBe('unchanged');
    files.key = 'k2';
    files.day = '2026-11-28';
    expect((await loadStock({ trigger: 'timer', onlyIfNew: true })).status).toBe('loaded');
    expect(await count('opw_stock_loads', 'status = ?', ['loaded'])).toBe(2);
    expect((await get(viewer, '/stock/status').expect(200)).body.data.current.dataDay).toBe('2026-11-28');
  });

  it('dry run (apply false) reads and counts but writes nothing', async () => {
    const r = await loadStock({ trigger: 'script', apply: false });
    expect(r.counts?.byWarehouse.MUM_WAREHOUSE2.usable).toBe(200);
    expect(await count('opw_stock_loads')).toBe(0);
  });
});
