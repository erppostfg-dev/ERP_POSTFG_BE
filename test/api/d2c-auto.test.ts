import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetAlertsMemo } from '../../src/modules/d2c-transfers/setup-check';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, seedTransferChannel } from '../helpers/fixtures';
import { covers } from '../helpers/routes';

/*
 * D2C jobs that act by themselves (2026-12-09): the Open Sale mail record, the saved Uniware web login (Connect
 * Uniware) and the invoice PDF attach status. The test database is never the prod one, so every mode is a dry run;
 * no Gmail or Uniware call is made here (the Check mail happy path and the attach run are unit-tested). 2026-12-14: the
 * alerts (two live inward POs for one package + the setup check) and the session view's Connect fields.
 */
covers([
  'GET /d2c-transfers/open-sale-mail', 'POST /d2c-transfers/open-sale-mail/run',
  'GET /d2c-transfers/uniware-session', 'POST /d2c-transfers/uniware-session', 'GET /d2c-transfers/invoice-docs',
  'GET /d2c-transfers/auto-report', 'POST /d2c-transfers/invoice-pdfs', 'GET /d2c-transfers/alerts',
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
    for (const k of ['noReceiving', 'missingCity', 'missingVendor', 'vendorRefused']) expect(r.setup[k]).toEqual({ items: [], total: 0 });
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

  it('only open two-live-POs cases are shown', async () => {
    const base = {
      uid: '1', transferCode: 'IT-1', invoiceNo: 'SI/1', packageCode: 'SP/1', receiving: 'TEST_RECV', handStatus: 'APPROVED', by: 'invoice', ambiguous: false,
      firstSeenAt: '2026-12-14T00:00:00.000Z', checkedAt: '2026-12-14T00:00:00.000Z', mailedAt: null,
    };
    const rec = {
      backlogMailedAt: null,
      cases: {
        'erp_it_1-1|po-h1': { ...base, key: 'erp_it_1-1|po-h1', invoiceId: '1', ownCode: 'erp_it_1-1', handCode: 'PO-H1', resolvedAt: null, resolvedHow: null },
        'erp_it_1-2|po-h2': { ...base, key: 'erp_it_1-2|po-h2', invoiceId: '2', ownCode: 'erp_it_1-2', handCode: 'PO-H2', resolvedAt: '2026-12-14T01:00:00.000Z', resolvedHow: 'package cancelled' },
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
