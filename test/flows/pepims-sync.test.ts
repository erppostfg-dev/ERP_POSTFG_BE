import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OTHERS_CHANNEL, PEPIMS_FIELD_KIND, PEPIMS_LINE_FIELDS, PEPIMS_PO_FIELDS, PEPIMS_SYNC_STATE_KEY, PO_GROUP } from '../../src/constants';
import { env } from '../../src/config/env';
import { runPepimsSync } from '../../src/modules/pepims-sync/import.service';
import { isSaleOrderCode, matchLines } from '../../src/modules/pepims-sync/mapping';
import { runNightlyIfDue } from '../../src/modules/pepims-sync/sync-runner';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo } from '../helpers/po-flow';
import { covers } from '../helpers/routes';

covers(['GET /admin/data-sync', 'POST /admin/data-sync/pepims', 'POST /admin/data-sync/dev-copy', 'PUT /admin/data-sync/nightly']);

/*
 * PEPIMS -> POST_FG import + sync (2026-11-16, step 2a). PEPIMS here = a small copy of its tables in the test MySQL
 * (postfg_test_pepims, env PEPIMS_SYNC_SOURCE_DB), with the columns the import reads. The import: dry run writes
 * nothing; --apply inserts PEPIMS POs with their uid / line ids, maps channel -> our channel + group + party name, keeps
 * text it cannot match, writes History (+ PEPIMS's log lines), links both sides; a re-run takes only PEPIMS changes
 * (ours changed later = ours stays); a PO we already have (channel + PO number) is linked, PEPIMS values win.
 */

// Open PO Working's engine run after a sync (2026-12-28) is recorded, not run
const engineRuns = vi.hoisted(() => [] as string[]);
vi.mock('../../src/modules/po-working/opw-engine.service', async (orig) => ({
  ...(await orig<object>()), requestEngineRunSoon: (trigger: string) => { engineRuns.push(trigger); },
}));

const PEP = 'postfg_test_pepims';
type Conn = { query: (sql: string, params?: unknown[]) => Promise<unknown>; end: () => Promise<void> };
let pep: Conn;
let m: Masters;
let admin: TestLogin;

const connect = async (database?: string): Promise<Conn> => {
  const mysql = (await import('mysql2/promise')).default;
  return mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD,
    ...(database ? { database } : {}),
  });
};

const pepPo = (uid: number, o: Record<string, unknown>) => pep.query(
  'INSERT INTO shipment_orders (uid, entryDate, poDate, facility, channel, location, poNumber, totalUnits, statusActive, statusPlanning, statusWarehouse, statusLogistics, dispatchDate, currentAppointmentDate, appointmentRequestedDate, firstTransporter, orderNo1, deliveryType, invoiceValue, allAppointmentDate, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  [uid, '2026-11-01', o.poDate ?? '2026-11-01', o.facility ?? null, o.channel, o.location ?? null, o.poNumber, o.totalUnits ?? 10, 'Active', 'Confirmed',
    o.statusWarehouse ?? null, o.statusLogistics ?? null, o.dispatchDate ?? null, o.appt ?? null, o.apptRequested ?? null, o.transporter ?? null,
    o.orderNo1 ?? null, o.deliveryType ?? null, o.invoiceValue ?? null, o.allAppt ? JSON.stringify(o.allAppt) : null, '2026-11-01 10:00:00', o.updatedAt ?? '2026-11-01 10:00:00'],
);
const pepLine = (id: number, uid: number, o: Record<string, unknown>) => pep.query(
  'INSERT INTO sku_orders (id, srNo, skuName, skuCode, channelSkuCode, qty, gmv, poValue, updatedQty, updatedGmv, updatedPoValue, brandName, poNumber, shipmentOrderId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  [id, o.srNo ?? '1', 'Test scrub', o.skuCode, o.channelSkuCode ?? null, o.qty ?? 10, 4990, 3493, o.qty ?? 10, 4990, 3493, 'mCaffeine', o.poNumber, uid, '2026-11-01 10:00:00', o.updatedAt ?? '2026-11-01 10:00:00'],
);
const sync = (apply = true) => runPepimsSync({ apply });
const po = async (uid: number | string) => (await rows<Record<string, unknown>>('SELECT * FROM master_purchase_orders WHERE uid = ?', [uid]))[0];

beforeAll(async () => {
  const root = await connect();
  await root.query(`DROP DATABASE IF EXISTS \`${PEP}\``);
  await root.query(`CREATE DATABASE \`${PEP}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await root.end();
  pep = await connect(PEP);
  // PEPIMS's own shapes (dates as text, floats), only the columns these tests fill
  await pep.query("CREATE TABLE shipment_orders (uid int NOT NULL AUTO_INCREMENT PRIMARY KEY, entryDate varchar(255) NOT NULL, poDate varchar(255) NOT NULL, facility varchar(255), channel varchar(255), location varchar(255), poNumber varchar(255) NOT NULL UNIQUE, totalUnits int, statusActive varchar(255), statusPlanning varchar(255), statusWarehouse varchar(255), statusLogistics varchar(255), dispatchDate varchar(255), currentAppointmentDate varchar(255), appointmentRequestedDate varchar(255), firstTransporter varchar(255), orderNo1 varchar(255), deliveryType varchar(255), invoiceValue float, allAppointmentDate json, createdAt datetime NOT NULL, updatedAt datetime NOT NULL)");
  await pep.query("CREATE TABLE sku_orders (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, srNo varchar(255), skuName varchar(255), skuCode varchar(255), channelSkuCode varchar(255), qty int, gmv float, poValue float, updatedQty int, updatedGmv float, updatedPoValue float, brandName varchar(255) NOT NULL DEFAULT 'Unknown', poNumber varchar(255), shipmentOrderId int, createdAt datetime NOT NULL, updatedAt datetime NOT NULL)");
  await pep.query('CREATE TABLE logs (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, messages json NOT NULL, createdBy int, shipmentOrderId int NOT NULL, createdAt datetime NOT NULL, updatedAt datetime NOT NULL)');
  await pep.query('CREATE TABLE users (id int NOT NULL PRIMARY KEY, name varchar(255), email varchar(255))');
  // every other column PEPIMS has, in PEPIMS's own types (dates as text, floats)
  const typeOf: Record<string, string> = { [PEPIMS_FIELD_KIND.DATE]: 'varchar(255)', [PEPIMS_FIELD_KIND.INT]: 'int', [PEPIMS_FIELD_KIND.DEC2]: 'float', [PEPIMS_FIELD_KIND.DEC3]: 'float', [PEPIMS_FIELD_KIND.JSON]: 'json', [PEPIMS_FIELD_KIND.TEXT]: 'text' };
  for (const [table, fields] of [['shipment_orders', PEPIMS_PO_FIELDS], ['sku_orders', PEPIMS_LINE_FIELDS]] as const) {
    const [have] = (await pep.query('SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [PEP, table])) as [{ c: string }[]];
    const missing = Object.entries(fields).filter(([f]) => !have.some((h) => h.c === f));
    if (missing.length) await pep.query(`ALTER TABLE ${table} ${missing.map(([f, k]) => `ADD \`${f}\` ${typeOf[k]} NULL`).join(', ')}`);
  }
});
afterAll(async () => {
  await pep.query(`DROP DATABASE IF EXISTS \`${PEP}\``);
  await pep.end();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  for (const t of ['shipment_orders', 'sku_orders', 'logs', 'users']) await pep.query(`DELETE FROM ${t}`);
  m = await seedMasters();
  admin = await loginAs('admin');
  for (const [stage, value] of [['warehouse', 'Dispatched'], ['logistics', 'Delivered'], ['logistics', 'Dispatched']]) {
    await insert('master_shipment_statuses', { stage, value, sort_order: 1, is_active: 1, source: 'pepims' });
  }
  await insert('master_courier_partners', { code: 'Lets Transport- Train', partner: 'Lets Transport', mode: 'Train', is_active: 1, source: 'pepims' });
  // PEPIMS's data, as it is there (spellings and all)
  await pepPo(101, {
    channel: 'BigBasket', poNumber: 'BB-1', facility: m.facilityCode, location: m.locationCode, statusWarehouse: 'DISPATCHED', statusLogistics: 'Delivered',
    dispatchDate: '2026-11-03', appt: '2026-11-05', apptRequested: '2152-11-25', transporter: 'Lets Transport- Train ', orderNo1: 'sf_20261101001',
    deliveryType: 'Drop In', invoiceValue: 1234.5, allAppt: ['2026-11-04', '2026-11-05'],
  });
  await pepLine(9001, 101, { skuCode: m.pepCode, poNumber: 'BB-1' });
  await pepLine(9002, 101, { srNo: '2', skuCode: 'OTHER_SKU', poNumber: 'BB-1', qty: 4 });
  await pepPo(102, { channel: 'Jiya', poNumber: 'MKT-1', facility: 'Delhi Bijwasan' });
  await pepPo(103, { channel: 'IIT BOMBAY', poNumber: 'OTH-1' });
  await pepPo(104, { channel: 'Warehouse', poNumber: 'IT-1' });
  await pepPo(105, { channel: 'TestPO', poNumber: 'TEST-1' });
  const [me] = await rows<{ email: string }>('SELECT email FROM users WHERE id = ?', [admin.userId]);
  await pep.query('INSERT INTO users (id, name, email) VALUES (29, ?, ?), (56, ?, ?)', ['Admin Person', me.email, 'Warehouse Person', 'wh.person@example.com']);
  await pep.query("INSERT INTO logs (id, messages, createdBy, shipmentOrderId, createdAt, updatedAt) VALUES (1, CAST(? AS JSON), 29, 101, '2026-11-02 09:00:00', '2026-11-02 09:00:00'), (2, CAST(? AS JSON), 56, 101, '2026-11-03 09:00:00', '2026-11-03 09:00:00')",
    [JSON.stringify([{ change: 'Appointment Date changed from null to 2026-11-05' }]), JSON.stringify([{ change: 'Status (Warehouse) changed from Confirmed to Dispatched' }])]);
});

describe('PEPIMS import (first run)', () => {
  it('a dry run reads and plans everything, writes nothing', async () => {
    const r = await sync(false);
    expect(r).toMatchObject({ apply: false, read: 5, inserted: 4, linesInserted: 2, logsAdded: 2 });
    expect(r.skipped).toEqual(['TestPO / TEST-1']);
    expect(await count('master_purchase_orders')).toBe(0);
    expect(await count('pepims_sync_links')).toBe(0);
    expect(await count('app_state', 'state_key = ?', [PEPIMS_SYNC_STATE_KEY])).toBe(0);
  });

  it('--apply: PEPIMS uid + line ids, our channel / group / party name, cleaned text, links, History', async () => {
    const r = await sync();
    expect(r).toMatchObject({ inserted: 4, newUid: 0, linesInserted: 2, logsAdded: 2 });
    expect(r.byGroup).toEqual({ [PO_GROUP.CHANNEL]: 1, [PO_GROUP.MARKETING]: 1, [PO_GROUP.OTHERS]: 1, [PO_GROUP.INTERNAL_TRANSFER]: 1 });
    expect(r.unmatched.facility).toEqual({ 'Delhi Bijwasan': 1 });
    expect(r.junkDates).toEqual({ appointmentRequestedDate: 1 });

    const bb = await po(101);
    expect(bb).toMatchObject({
      channel: 'BigBasket', poNumber: 'BB-1', poGroup: 'Channel', partyName: null, importedFrom: 'pepims', facilityId: m.facilityId,
      locationId: String(m.locationId), statusWarehouse: 'Dispatched', firstTransporter: 'Lets Transport- Train', deliveryType: 'Drop in',
      orderNo1: 'sf_20261101001', appointmentRequestedDate: null,
    });
    expect(bb.firstTransporterId).not.toBeNull();
    expect(Number(bb.invoiceValue)).toBe(1234.5);
    expect(bb.allAppointmentDate).toEqual(['2026-11-04', '2026-11-05']);
    expect((await rows<{ id: string }>('SELECT id FROM details_purchase_orders WHERE shipmentOrderId = 101 ORDER BY id')).map((l) => String(l.id))).toEqual(['9001', '9002']);
    expect(await po(102)).toMatchObject({ channel: 'Bulk Marketing', poGroup: 'Marketing', partyName: 'Jiya', facility: 'Delhi Bijwasan', facilityId: null });
    expect(await po(103)).toMatchObject({ channel: OTHERS_CHANNEL.NAME, poGroup: 'Others', partyName: 'IIT BOMBAY' });
    expect(await po(104)).toMatchObject({ channel: OTHERS_CHANNEL.NAME, poGroup: 'Internal Transfer', partyName: 'Warehouse' });
    expect(await po(105)).toBeUndefined();

    expect(await count('pepims_sync_links')).toBe(4);
    expect(await count('pepims_sync_line_links')).toBe(2);
    const hist = await rows<{ action: string; remark: string; user_id: number | null }>('SELECT action, remark, user_id FROM shipment_logs WHERE shipment_uid = 101 ORDER BY id');
    expect(hist[0]).toMatchObject({ action: 'created' });
    expect(hist[0].remark).toContain('imported from PEPIMS (uid 101)');
    expect(hist[0].remark).toContain('appointmentRequestedDate "2152-11-25"');
    expect(hist.map((h) => h.remark).join(' | ')).toContain('PEPIMS: Appointment Date changed from null to 2026-11-05 (by Admin Person)');
    expect(hist.find((h) => h.remark.includes('Admin Person'))?.user_id).toBe(admin.userId); // PEPIMS user = our user by email
    expect(hist.find((h) => h.remark.includes('Warehouse Person'))?.user_id).toBeNull(); // not one of ours: name only

    // PO Overview shows them (no Uniware mark needed for imported POs)
    const list = await api().get('/api/v1/po-overview/shipments').set('Cookie', admin.cookie).expect(200);
    expect(list.body.meta.total).toBe(4);
    expect(await count('app_state', 'state_key = ?', [PEPIMS_SYNC_STATE_KEY])).toBe(1);
  });
});

describe('PEPIMS sync (later runs)', () => {
  it('a second run with nothing changed writes nothing (rows of the watermark second are read again, on purpose)', async () => {
    await sync();
    const logs = await count('shipment_logs');
    const r = await sync();
    expect(r).toMatchObject({ inserted: 0, linked: 0, updated: 0, unchanged: r.read - r.skipped.length, linesInserted: 0, logsAdded: 0, fieldChanges: 0 });
    expect(await count('shipment_logs')).toBe(logs);
  });

  it('takes what PEPIMS changed; a field ours changed later stays ours; new PEPIMS lines and log lines come too', async () => {
    await sync();
    // ours changed the dispatch date AFTER PEPIMS's change below
    await rows("UPDATE master_purchase_orders SET dispatchDate = '2026-11-09', updatedAt = '2026-11-20 10:00:00' WHERE uid = 101");
    await pep.query("UPDATE shipment_orders SET statusLogistics = 'Dispatched', dispatchDate = '2026-11-08', updatedAt = '2026-11-10 10:00:00' WHERE uid = 101");
    await pepLine(9003, 101, { srNo: '3', skuCode: 'NEW_SKU', poNumber: 'BB-1', qty: 2, updatedAt: '2026-11-10 10:00:00' });
    await pep.query("INSERT INTO logs (id, messages, createdBy, shipmentOrderId, createdAt, updatedAt) VALUES (3, CAST(? AS JSON), 56, 101, '2026-11-10 10:00:00', '2026-11-10 10:00:00')",
      [JSON.stringify([{ change: 'Status (Logistics) changed from Delivered to Dispatched' }])]);
    const r = await sync();
    expect(r).toMatchObject({ inserted: 0, updated: 1, linesInserted: 1, logsAdded: 1 });
    expect(r.conflictsKeptOurs).toEqual([{ uid: '101', field: 'dispatchDate', pepims: '2026-11-08', ours: '2026-11-09' }]);
    const bb = await po(101);
    expect(bb.statusLogistics).toBe('Dispatched');
    expect(String(bb.dispatchDate).slice(0, 10) === '2026-11-09' || (bb.dispatchDate as Date).toISOString?.().slice(0, 10) === '2026-11-09').toBe(true);
    expect(await count('details_purchase_orders', 'shipmentOrderId = 101')).toBe(3);
    expect(await count('shipment_logs', "shipment_uid = 101 AND field_name = 'statusLogistics' AND remark LIKE 'sync from PEPIMS%'")).toBe(1);
  });

  it('a PO we already have (same channel + PO number) is linked, not copied: PEPIMS values win, lines matched by SKU', async () => {
    const ours = await runPo(bigBasketPo(m, { po_number: 'BB-1' })); // our pipeline saved the same PO
    const r = await sync();
    expect(r).toMatchObject({ linked: 1, inserted: 3, linesLinked: 1, linesInserted: 1 });
    expect(await count('master_purchase_orders', "poNumber = 'BB-1'")).toBe(1);
    const row = await po(ours.po_uid!);
    expect(row).toMatchObject({ orderNo1: 'sf_20261101001', statusWarehouse: 'Dispatched', importedFrom: null });
    expect(await count('pepims_sync_links', 'po_uid = ? AND pepims_uid = 101', [ours.po_uid])).toBe(1);
    expect(await count('shipment_logs', "shipment_uid = ? AND remark = 'linked to PEPIMS uid 101'", [ours.po_uid])).toBe(1);
  });
});

describe('PEPIMS never damages a PO we already have (2026-12-28)', () => {
  const invoice = { invoiceChallanNumber: 'PEP/2627/MH/16170', invoiceValue: 1500 };
  const fillInvoice = (uid: string) => rows("UPDATE master_purchase_orders SET invoiceChallanNumber = ?, invoiceDate = '2026-11-06', invoiceValue = ? WHERE uid = ?", [invoice.invoiceChallanNumber, invoice.invoiceValue, uid]);
  const invoiceKept = async (uid: string) => {
    const row = await po(uid);
    expect(row.invoiceChallanNumber).toBe(invoice.invoiceChallanNumber);
    expect(row.invoiceDate).not.toBeNull();
    expect(Number(row.invoiceValue)).toBe(invoice.invoiceValue);
    return row;
  };

  it('first link: a field empty in PEPIMS keeps ours (sale order code, warehouse, invoice), a filled one still wins', async () => {
    const uid = (await runPo(bigBasketPo(m, { po_number: 'BB-1' }))).po_uid!;
    const before = await po(uid);
    await fillInvoice(uid);
    await pep.query('UPDATE shipment_orders SET orderNo1 = NULL, facility = NULL, invoiceValue = NULL WHERE uid = 101');
    const r = await sync();
    expect(r.linked).toBe(1);
    expect(r.emptyKeptOurs).toBeGreaterThanOrEqual(5);
    const row = await invoiceKept(uid);
    expect(before.orderNo1).toBeTruthy();
    expect(row).toMatchObject({ orderNo1: before.orderNo1, facility: before.facility, facilityId: before.facilityId, statusWarehouse: 'Dispatched' });
    expect(await count('shipment_logs', "shipment_uid = ? AND source = 'script' AND field_name IS NOT NULL AND new_value IS NULL", [uid])).toBe(0);
  });

  it('later runs: PEPIMS clearing the code / invoice changes nothing; another field it cleared is cleared, unless ours changed it', async () => {
    await sync();
    await fillInvoice('101');
    await rows("UPDATE master_purchase_orders SET deliveryType = 'Pickup' WHERE uid = 101");
    await pep.query("UPDATE shipment_orders SET orderNo1 = NULL, invoiceValue = NULL, dispatchDate = NULL, deliveryType = NULL, updatedAt = '2030-01-01 10:00:00' WHERE uid = 101");
    await sync();
    expect(await invoiceKept('101')).toMatchObject({ orderNo1: 'sf_20261101001', dispatchDate: null, deliveryType: 'Pickup' });
  });

  it('a text that is no sale order code never replaces ours; a re-made order (_1, with a space before it) does', async () => {
    const uid = (await runPo(bigBasketPo(m, { po_number: 'BB-1' }))).po_uid!;
    const code = (await po(uid)).orderNo1 as string;
    await pep.query("UPDATE shipment_orders SET orderNo1 = 'MUM_WAREHOUSE2' WHERE uid = 101");
    const r = await sync();
    expect(r.conflictsKeptOurs).toContainEqual({ uid: String(uid), field: 'orderNo1', pepims: 'MUM_WAREHOUSE2', ours: code });
    expect((await po(uid)).orderNo1).toBe(code);
    await pep.query("UPDATE shipment_orders SET orderNo1 = ?, updatedAt = '2030-01-01 10:00:00' WHERE uid = 101", [` ${code}_1`]);
    await sync();
    expect((await po(uid)).orderNo1).toBe(`${code}_1`);
  });

  it('the same item under its twin code (same channel SKU + quantity) is matched, not added; ours keeps its SKU', async () => {
    const uid = (await runPo(bigBasketPo(m, { po_number: 'BB-1' }))).po_uid!;
    const [line] = await rows<{ id: string; skuCode: string; channelSkuCode: string; qty: number }>('SELECT id, skuCode, channelSkuCode, qty FROM details_purchase_orders WHERE shipmentOrderId = ?', [uid]);
    expect(line.channelSkuCode).toBeTruthy();
    await pep.query('DELETE FROM sku_orders WHERE id = 9002');
    await pep.query('UPDATE sku_orders SET skuCode = ?, channelSkuCode = ?, qty = ? WHERE id = 9001', [`${line.skuCode}_S`, line.channelSkuCode, line.qty]);
    expect(await sync()).toMatchObject({ linked: 1, linesLinked: 1, linesInserted: 0 });
    await sync();
    const after = await rows<{ id: string; skuCode: string }>('SELECT id, skuCode FROM details_purchase_orders WHERE shipmentOrderId = ?', [uid]);
    expect(after.map((l) => [String(l.id), l.skuCode])).toEqual([[String(line.id), line.skuCode]]);
  });

  it('matchLines: SKU code first, then channel SKU + quantity, each of our lines once; no channel SKU or another quantity = no match', () => {
    const ours = [{ id: 1, skuCode: 'A', channelSkuCode: 'c1', qty: 5 }, { id: 2, skuCode: 'A_S', channelSkuCode: 'c1', qty: 5 }, { id: 3, skuCode: 'B', channelSkuCode: 'c2', qty: 7 }];
    const line = (skuCode: string, channelSkuCode: string | null, qty: string) => ({ skuCode, channelSkuCode, qty });
    const ids = (p: ReturnType<typeof line>[]) => matchLines(p, ours).matched.map((x) => x && [x.line.id, x.twin]);
    expect(ids([line('A_F', 'c1', '5'), line('a', 'c1', '5')])).toEqual([[2, true], [1, false]]);
    expect(ids([line('B_F', 'c2', '6'), line('B_F', null, '7')])).toEqual([null, null]);
    expect(matchLines([line('B', 'c2', '7')], ours).rest.map((o) => o.id)).toEqual([1, 2]);
  });

  it('isSaleOrderCode: every shape the teams use; not a warehouse, a PO number or an invoice', () => {
    for (const c of ['erp_b2b_20261208127_25', 'erp_20261127020_1', 'erp_ins_20261203074', 'erp_it_20261126011', 'sf_20261121008', '202611260014', '20262311191']) expect(isSaleOrderCode(c, 'PO-1'), c).toBe(true);
    for (const c of ['MUM_WAREHOUSE2', 'KOL27095', '205309820', '5000511809', 'PEP/2627/MH/16170', 'GP/MWH22374']) expect(isSaleOrderCode(c, 'PO-1'), c).toBe(false);
    expect(isSaleOrderCode('202611260014', '202611260014')).toBe(false);
  });
});

describe('Admin > Data sync (GET /admin/data-sync, POST /admin/data-sync/pepims, PUT /admin/data-sync/nightly)', () => {
  const waitDone = async (who: TestLogin) => {
    let status: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      status = (await api().get('/api/v1/admin/data-sync').set('Cookie', who.cookie).expect(200)).body.data as Record<string, unknown>;
      if (!status.running) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return status;
  };

  it('developers only; Sync from PEPIMS imports and is recorded; a second start while one runs = 409', async () => {
    const dev = await loginAs('developer');
    expect((await api().get('/api/v1/admin/data-sync').set('Cookie', admin.cookie)).body.error.code).toBe('DEVELOPER_ONLY');
    expect((await api().post('/api/v1/admin/data-sync/pepims').set('Cookie', admin.cookie).send({})).status).toBe(403);
    const before = await api().get('/api/v1/admin/data-sync').set('Cookie', dev.cookie).expect(200);
    expect(before.body.data).toMatchObject({ allowed: true, running: null, pepims: { ok: null }, devCopy: { ok: null }, nightly: { enabled: true, atIst: '01:00', lastDate: null } });

    const started = await api().post('/api/v1/admin/data-sync/pepims').set('Cookie', dev.cookie).send({}).expect(202);
    expect(started.body.data.state).toBe('started');
    const busy = await api().post('/api/v1/admin/data-sync/dev-copy').set('Cookie', dev.cookie).send({});
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('DATA_SYNC_RUNNING');
    const done = await waitDone(dev);
    expect(done.pepims).toMatchObject({ ok: true, error: null, by: dev.email, summary: { read: 5, inserted: 4 } });
    expect(await count('master_purchase_orders', "importedFrom = 'pepims'")).toBe(4);
  });

  it('a sync that changed POs asks for new Open PO Working recommendations once; one that changed nothing does not', async () => {
    const dev = await loginAs('developer');
    const run = async () => {
      engineRuns.length = 0;
      await api().post('/api/v1/admin/data-sync/pepims').set('Cookie', dev.cookie).send({}).expect(202);
      await waitDone(dev);
      return [...engineRuns];
    };
    expect(await run()).toEqual(['pepims_sync']);
    expect(await run()).toEqual([]);
  });

  it('refuses on a server whose database is not the target (dev server / laptop): nothing runs', async () => {
    const dev = await loginAs('developer');
    const target = env.pepimsSync.targetDb;
    env.pepimsSync.targetDb = 'mcaff_postfg_prod';
    try {
      const r = await api().post('/api/v1/admin/data-sync/pepims').set('Cookie', dev.cookie).send({});
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('DATA_SYNC_NOT_HERE');
      expect(await runNightlyIfDue(new Date('2026-11-17T19:45:00Z'))).toBe(false);
      expect(await count('master_purchase_orders')).toBe(0);
    } finally {
      env.pepimsSync.targetDb = target;
    }
  });

  it('nightly: runs once per IST night from 01:00 (catch-up until 07:00), PEPIMS then dev; OFF = never', async () => {
    const dev = await loginAs('developer');
    // 00:59 IST = 19:29 UTC the day before: not yet
    expect(await runNightlyIfDue(new Date('2026-11-17T19:29:00Z'))).toBe(false);
    // 01:15 IST on 18 Nov: runs (the dev copy fails here: no dev database in this file, recorded, not thrown)
    expect(await runNightlyIfDue(new Date('2026-11-17T19:45:00Z'))).toBe(true);
    const s = await waitDone(dev);
    expect(s.pepims).toMatchObject({ ok: true, by: 'nightly' });
    expect(s.devCopy).toMatchObject({ by: 'nightly' });
    expect(s.nightly).toMatchObject({ lastDate: '2026-11-18' });
    // same night again: no; 08:00 IST the next day (missed night window): no; 01:05 IST next night: yes
    expect(await runNightlyIfDue(new Date('2026-11-17T21:00:00Z'))).toBe(false);
    expect(await runNightlyIfDue(new Date('2026-11-19T02:30:00Z'))).toBe(false);
    // switched OFF in the tab: the next night does nothing
    const bad = await api().put('/api/v1/admin/data-sync/nightly').set('Cookie', dev.cookie).send({ enabled: 'no' });
    expect(bad.status).toBe(400);
    const off = await api().put('/api/v1/admin/data-sync/nightly').set('Cookie', dev.cookie).send({ enabled: false }).expect(200);
    expect(off.body.data.nightly).toMatchObject({ enabled: false, changedBy: dev.email, lastDate: '2026-11-18' });
    expect(await runNightlyIfDue(new Date('2026-11-18T19:35:00Z'))).toBe(false);
    await api().put('/api/v1/admin/data-sync/nightly').set('Cookie', dev.cookie).send({ enabled: true }).expect(200);
    expect(await runNightlyIfDue(new Date('2026-11-18T19:35:00Z'))).toBe(true);
    await waitDone(dev);
  });
});

describe('ONE WAY: nothing is ever written into PEPIMS (user 2026-11-17)', () => {
  it('our change and our own PO stay ours; PEPIMS is unchanged after any number of syncs', async () => {
    const pepRow = async (sql: string) => ((await pep.query(sql)) as [Record<string, unknown>[]])[0];
    await sync();
    await rows("UPDATE master_purchase_orders SET statusLogistics = 'Dispatched', updatedAt = '2030-01-01 00:00:00' WHERE uid = 101");
    await runPo(bigBasketPo(m, { po_number: 'OWN-1' }));
    const pepBefore = JSON.stringify([await pepRow('SELECT * FROM shipment_orders ORDER BY uid'), await pepRow('SELECT * FROM sku_orders ORDER BY id'), await pepRow('SELECT * FROM logs ORDER BY id')]);
    await sync();
    await sync();
    expect(JSON.stringify([await pepRow('SELECT * FROM shipment_orders ORDER BY uid'), await pepRow('SELECT * FROM sku_orders ORDER BY id'), await pepRow('SELECT * FROM logs ORDER BY id')])).toBe(pepBefore);
    expect((await pepRow("SELECT COUNT(*) n FROM shipment_orders WHERE poNumber = 'OWN-1'"))[0].n).toBe(0);
  });
});
