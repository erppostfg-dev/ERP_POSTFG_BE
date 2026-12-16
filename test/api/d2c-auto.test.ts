import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { D2C_UNIWARE } from '../../src/constants';
import { resetAlertsMemo } from '../../src/modules/d2c-transfers/setup-check';
import { setUniwareClient } from '../../src/modules/d2c-transfers/uniware-transfers';
import type { UniwareApi } from '../../src/modules/intransit/sources/uniware';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, seedTransferChannel } from '../helpers/fixtures';
import { covers } from '../helpers/routes';

/*
 * D2C jobs that act by themselves (2026-12-09): the Open Sale mail record, the saved Uniware web login (Connect
 * Uniware) and the invoice PDF attach status. The test database is never the prod one, so every mode is a dry run;
 * no Gmail or Uniware call is made here (the Check mail happy path and the attach run are unit-tested). 2026-12-14: the
 * alerts (two live inward POs for one package + the setup check) and the session view's Connect fields. 2026-12-15:
 * the supplier lists split (skuNotInCatalog) + Fix now (POST vendor-items/run): off prod a dry run, never a product added.
 */
covers([
  'GET /d2c-transfers/open-sale-mail', 'POST /d2c-transfers/open-sale-mail/run',
  'GET /d2c-transfers/uniware-session', 'POST /d2c-transfers/uniware-session', 'GET /d2c-transfers/invoice-docs',
  'GET /d2c-transfers/auto-report', 'POST /d2c-transfers/invoice-pdfs', 'GET /d2c-transfers/alerts', 'POST /d2c-transfers/vendor-items/run',
]);

const P = '/api/v1/d2c-transfers';
let admin: TestLogin;
let viewer: TestLogin;

beforeEach(async () => {
  await resetDb();
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
  resetAlertsMemo();
});
afterEach(() => setUniwareClient(null));
afterAll(closeDb);

describe('Open Sale mail', () => {
  it('viewer reads the (empty) record; the mode is a dry run off prod', async () => {
    const r = (await api().get(`${P}/open-sale-mail`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r).toMatchObject({ lastCheckAt: null, mails: [], mode: { mode: 'dry_run' } });
  });
  it('Check mail now needs an editor', async () => {
    await api().post(`${P}/open-sale-mail/run`).set('Cookie', viewer.cookie).send({ dryRun: true }).expect(403);
  });
});

describe('Connect Uniware', () => {
  it('viewer reads the login info: not connected, never the cookie', async () => {
    const r = (await api().get(`${P}/uniware-session`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r).toMatchObject({ connected: false, stale: false, obtainedAt: null, lastPingAt: null, lastPingError: null, lives: [] });
    // off prod the attach is not live: nobody is asked to Connect, nothing counted
    expect(r).toMatchObject({ attachLive: false, needsConnect: false, waitingPdfs: 0 });
    expect(JSON.stringify(r)).not.toMatch(/enc|cookie|JSESSIONID/i);
  });
  it('viewer 403; an editor without a usable login gets 400 and nothing is saved', async () => {
    await api().post(`${P}/uniware-session`).set('Cookie', viewer.cookie).send({ cookies: [] }).expect(403);
    const res = await api().post(`${P}/uniware-session`).set('Cookie', admin.cookie).send({ cookies: [{ name: 'other', value: 'x', domain: 'example.com' }] });
    expect(res.status).toBe(400);
    const r = (await api().get(`${P}/uniware-session`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(r.connected).toBe(false);
  });
});

describe('automation report', () => {
  it('viewer: empty lists and dry-run modes; a bad days value is 400', async () => {
    const r = (await api().get(`${P}/auto-report?days=7`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r).toMatchObject({ days: 7, pdfs: [], auto: [], pdfMode: { live: false }, autoMode: { live: false } });
    await api().get(`${P}/auto-report?days=500`).set('Cookie', viewer.cookie).expect(400);
  });
});

describe('Put PDF now', () => {
  it('viewer 403; a bad list is 400; off prod the attach is not live: 409 and nothing runs', async () => {
    await api().post(`${P}/invoice-pdfs`).set('Cookie', viewer.cookie).send({ invoiceIds: ['1'] }).expect(403);
    await api().post(`${P}/invoice-pdfs`).set('Cookie', admin.cookie).send({}).expect(400);
    const res = await api().post(`${P}/invoice-pdfs`).set('Cookie', admin.cookie).send({ invoiceIds: ['1'] }).expect(409);
    expect(res.body.error.code).toBe('D2C_PDF_OFF');
  });
});

describe('invoice PDF attach status', () => {
  it('viewer: dry run, no run yet, nothing failing', async () => {
    const r = (await api().get(`${P}/invoice-docs`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r).toMatchObject({ mode: 'dry_run', lastRun: null, failing: [] });
  });
});

describe('alerts (2026-12-14)', () => {
  it('viewer: nothing to fix, no two-live-POs case', async () => {
    const r = (await api().get(`${P}/alerts`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r).toMatchObject({ duplicates: [], capped: false });
    for (const k of ['noReceiving', 'missingCity', 'missingVendor', 'vendorRefused', 'skuNotInCatalog']) expect(r.setup[k]).toEqual({ items: [], total: 0 });
    expect(r.vendorItems).toMatchObject({ live: false, daily: { calls: 0, cap: 50 }, lastRun: null, pairs: [] });
  });

  it('a waiting package whose route has no vendor code is listed under missingVendor', async () => {
    const m = await seedMasters();
    const senderId = await insert('master_facilities', { code: 'TEST_FACILITY', name: 'Test', is_active: 1, source: 'manual', uniware_export: 0, allow_internal_transfer: 1, pickup_location: 'Mumbai' });
    const receivingId = await insert('master_facilities', { code: 'TEST_RECV', name: 'Receiver', is_active: 1, source: 'manual', uniware_export: 0, allow_internal_transfer: 1, pickup_location: 'Pune' });
    await rows("UPDATE app_state SET value = JSON_SET(value, '$.testFacilities', JSON_ARRAY('TEST_FACILITY', 'TEST_RECV')) WHERE state_key = 'd2c:settings'");
    const ch = await seedTransferChannel();
    const locationId = await insert('details_channels', {
      channel_id: ch, channel_name: 'McaffeineB2C', channel_location_code: 'TestLoc', transfer_facility_id: receivingId, transfer_po_prefix: 'TEST_PFX',
      channel_category: 'D2C', is_active: 1, created_at: new Date(), updated_at: new Date(),
    });
    await insert('d2c_transfer_routes', {
      dispatch_facility_id: senderId, location_id: locationId, uniware_channel_code: 'mCaff_Test', customer_code: 'Test_Channel', customer_name: 'Test', vendor_code: null, is_active: 1,
    });
    const t = (await api().post(P).set('Cookie', admin.cookie).send({ senderId, channel: 'McaffeineB2C', locationId: String(locationId), priority: 'P2', lines: [{ skuCode: m.pepCode, qty: 10 }] }).expect(201)).body.data;
    await rows("UPDATE master_purchase_orders SET soState = 'created', orderNo1 = 'erp_it_20261214001', transferStage = 'dispatched' WHERE uid = ?", [t.uid]);
    await insert('po_invoices', {
      po_uid: t.uid, sale_order_code: 'erp_it_20261214001', shipping_package_code: 'SP/1', invoice_code: 'SI/1', invoice_display_code: 'SI/1', package_status: 'DISPATCHED',
      dispatched_at: new Date(), units: 10, sku_qty: JSON.stringify({ [m.pepCode]: { dispatched: 10, inward: 0, received: 0 } }),
    });
    const r = (await api().get(`${P}/alerts`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r.setup.missingVendor.total).toBe(1);
    expect(r.setup.missingVendor.items[0]).toMatchObject({ sender: 'TEST_FACILITY', receiving: 'TEST_RECV', packages: 1, transfers: 1 });
    expect(r.setup.noReceiving.total).toBe(0);
  });

  it('only open two-live-POs cases confirmed by a fresh read (same ReferenceNo and ReferenceOrder) are shown', async () => {
    const base = {
      uid: '1', transferCode: 'IT-1', invoiceNo: 'SI/1', packageCode: 'SP/1', receiving: 'TEST_RECV', handStatus: 'APPROVED', by: 'references', ambiguous: false,
      firstSeenAt: '2026-12-14T00:00:00.000Z', checkedAt: '2026-12-14T00:00:00.000Z', mailedAt: null, refsCheckedAt: '2026-12-14T00:00:00.000Z',
    };
    const rec = {
      backlogMailedAt: null,
      cases: {
        'erp_it_1-1|po-h1': { ...base, key: 'erp_it_1-1|po-h1', invoiceId: '1', ownCode: 'erp_it_1-1', handCode: 'PO-H1', resolvedAt: null, resolvedHow: null },
        'erp_it_1-2|po-h2': { ...base, key: 'erp_it_1-2|po-h2', invoiceId: '2', ownCode: 'erp_it_1-2', handCode: 'PO-H2', resolvedAt: '2026-12-14T01:00:00.000Z', resolvedHow: 'package cancelled' },
        // old rule, never confirmed: hidden until the sync reads it again
        'erp_it_1-3|po-h3': {
          ...base, key: 'erp_it_1-3|po-h3', invoiceId: '3', ownCode: 'erp_it_1-3', handCode: 'PO-H3', by: 'reference', ambiguous: true, refsCheckedAt: undefined, resolvedAt: null, resolvedHow: null,
        },
      },
    };
    await rows(
      "INSERT INTO app_state (state_key, value, updated_at) VALUES ('d2c:po-duplicates', CAST(? AS JSON), NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value)",
      [JSON.stringify(rec)],
    );
    const r = (await api().get(`${P}/alerts`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]).toMatchObject({ ownCode: 'erp_it_1-1', handCode: 'PO-H1', resolvedAt: null });
  });
});

const SKU_TEXT = (sku: string) => `ITEM_NOT_CONFIGURED_TO_PURCHASE_FROM_VENDOR: Item not configured to purchase from vendor sku:${sku}`;

/** A dispatched package of a test lane (TEST_FACILITY -> TEST_RECV, route vendor Test_Vendor) whose inward PO Uniware refused. */
const seedRefused = async (error: (sku: string) => string): Promise<{ sku: string }> => {
  const m = await seedMasters();
  const senderId = await insert('master_facilities', { code: 'TEST_FACILITY', name: 'Test', is_active: 1, source: 'manual', uniware_export: 0, allow_internal_transfer: 1, pickup_location: 'Mumbai' });
  const receivingId = await insert('master_facilities', { code: 'TEST_RECV', name: 'Receiver', is_active: 1, source: 'manual', uniware_export: 0, allow_internal_transfer: 1, pickup_location: 'Pune' });
  await rows("UPDATE app_state SET value = JSON_SET(value, '$.testFacilities', JSON_ARRAY('TEST_FACILITY', 'TEST_RECV')) WHERE state_key = 'd2c:settings'");
  const ch = await seedTransferChannel();
  const locationId = await insert('details_channels', {
    channel_id: ch, channel_name: 'McaffeineB2C', channel_location_code: 'TestLoc', transfer_facility_id: receivingId, transfer_po_prefix: 'TEST_PFX',
    channel_category: 'D2C', is_active: 1, created_at: new Date(), updated_at: new Date(),
  });
  await insert('d2c_transfer_routes', {
    dispatch_facility_id: senderId, location_id: locationId, uniware_channel_code: 'mCaff_Test', customer_code: 'Test_Channel', customer_name: 'Test', vendor_code: 'Test_Vendor', is_active: 1,
  });
  const t = (await api().post(P).set('Cookie', admin.cookie).send({ senderId, channel: 'McaffeineB2C', locationId: String(locationId), priority: 'P2', lines: [{ skuCode: m.pepCode, qty: 10 }] }).expect(201)).body.data;
  await rows("UPDATE master_purchase_orders SET soState = 'created', orderNo1 = 'erp_it_20261215001', transferStage = 'dispatched' WHERE uid = ?", [t.uid]);
  await insert('po_invoices', {
    po_uid: t.uid, sale_order_code: 'erp_it_20261215001', shipping_package_code: 'SP/1', invoice_code: 'SI/1', invoice_display_code: 'SI/1', package_status: 'DISPATCHED',
    dispatched_at: new Date(), units: 10, sku_qty: JSON.stringify({ [m.pepCode]: { dispatched: 10, inward: 10, received: 0 } }),
    inward_po_code: 'erp_it_20261215001-1', inward_po_state: 'failed', inward_po_error: error(m.pepCode), inward_po_requested_at: new Date(), receiving_facility_code: 'TEST_RECV',
  });
  return { sku: m.pepCode };
};

describe('supplier lists (2026-12-15)', () => {
  it('alerts: a product refused for the vendor list is under skuNotInCatalog, not vendorRefused', async () => {
    const { sku } = await seedRefused(SKU_TEXT);
    const r = (await api().get(`${P}/alerts`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r.setup.vendorRefused.total).toBe(0);
    expect(r.setup.skuNotInCatalog.total).toBe(1);
    expect(r.setup.skuNotInCatalog.items[0]).toMatchObject({ vendor: 'Test_Vendor', facility: 'TEST_RECV', packages: 1, transfers: 1, skus: [sku] });
  });

  it('alerts: a vendor code not at the warehouse is under vendorRefused with a hint', async () => {
    await seedRefused(() => 'INVALID_VENDOR_CODE: Vendor [Test_Vendor] is not configured for the facility [TEST_RECV]');
    const r = (await api().get(`${P}/alerts`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r.setup.skuNotInCatalog.total).toBe(0);
    expect(r.setup.vendorRefused.items[0]).toMatchObject({
      sender: 'TEST_FACILITY', receiving: 'TEST_RECV', vendor: 'Test_Vendor', facility: 'TEST_RECV', packages: 1,
      hint: "add Test_Vendor at TEST_RECV in Uniware by hand, or fix the route's vendor code",
    });
  });

  it('Fix now: viewer 403; bad body / no such pair 400; off prod a dry run in the background that never adds a product', async () => {
    await seedRefused(SKU_TEXT);
    const posts: string[] = [];
    // the export job is refused: the list cannot be read (no download, nothing written to Uniware)
    setUniwareClient({
      post: (path: string) => {
        posts.push(path);
        return Promise.reject(new Error(`${path} refused: [{"message":"INVALID_EXPORT_JOB","description":"test"}]`));
      },
      download: () => Promise.reject(new Error('no download in tests')),
    } as unknown as UniwareApi);
    await api().post(`${P}/vendor-items/run`).set('Cookie', viewer.cookie).send({ vendor: 'Test_Vendor', facility: 'TEST_RECV' }).expect(403);
    await api().post(`${P}/vendor-items/run`).set('Cookie', admin.cookie).send({ facility: 'TEST_RECV', dryRun: 'yes' }).expect(400);
    await api().post(`${P}/vendor-items/run`).set('Cookie', admin.cookie).send({ vendor: 'Other', facility: 'TEST_RECV' }).expect(400);
    const res = await api().post(`${P}/vendor-items/run`).set('Cookie', admin.cookie).send({ vendor: 'test_vendor', facility: 'test_recv', dryRun: true }).expect(202);
    expect(res.body.data).toEqual({ state: 'started' });
    // the run goes on in the background: wait for its record
    type Rec = { lastRun: unknown; pairs: Record<string, { state: string }> };
    const readRec = async (): Promise<Rec | null> => {
      const [row] = await rows<{ value: unknown }>("SELECT value FROM app_state WHERE state_key = 'd2c:vendor-items'");
      return row ? ((typeof row.value === 'string' ? JSON.parse(row.value) : row.value) as Rec) : null;
    };
    let rec = await readRec();
    for (let n = 0; n < 50 && !rec?.lastRun; n++) {
      await new Promise((r) => setTimeout(r, 100));
      rec = await readRec();
    }
    expect(rec?.lastRun).toMatchObject({ mode: 'dry_run', calls: 0, mapped: 0, retried: 0 });
    expect(rec?.pairs['test_vendor|test_recv']).toMatchObject({ state: 'catalog_unreadable' });
    expect(posts).not.toContain(D2C_UNIWARE.VENDOR_ITEM_UPSERT);
    expect(posts).not.toContain(D2C_UNIWARE.CREATE_PO);
    const inv = await rows<{ inward_po_state: string }>('SELECT inward_po_state FROM po_invoices');
    expect(inv.map((i) => i.inward_po_state)).toEqual(['failed']);
  });
});
