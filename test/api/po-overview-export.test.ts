import ExcelJS from 'exceljs';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PO_OVERVIEW_EXPORT } from '../../src/constants';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, db, insert, resetDb } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo, type Upload } from '../helpers/po-flow';
import { covers } from '../helpers/routes';

/*
 * PO Overview download (2026-12-07, user: "I got 400 rows only, I want all 34,224 rows after the filter, both tabs; even
 * if it takes time, no load on the server or DB"): every filtered row, read BATCH at a time by key with a pause between
 * batches, written as CSV / Excel while it is read; same filters, same items and hidden groups as the lists; one download
 * per person, MAX_RUNNING at once; check=1 answers the row count (and the refusals) before the real download.
 */
covers(['GET /po-overview/shipments/export', 'GET /po-overview/lines/export']);

const V = '/api/v1';
const E = PO_OVERVIEW_EXPORT as unknown as { BATCH: number; PAUSE_MS: number; MAX_RUNNING: number; XLSX_MAX_ROWS: number };
const KEEP = { ...E };
let m: Masters;
let admin: TestLogin;

const onOverview = async (poNumber: string): Promise<Upload> => {
  const u = await runPo(bigBasketPo(m, { po_number: poNumber }));
  await api().post(`${V}/po-verify/${u.id}/verify`).set('Cookie', admin.cookie).send({}).expect(200);
  await api().get(`${V}/po-review/${u.id}/uniware-csv`).set('Cookie', admin.cookie).expect(200);
  await api().post(`${V}/po-review/uniware-uploaded`).set('Cookie', admin.cookie).send({ uploadIds: [u.id] }).expect(200);
  return u;
};
/** Copies of a PO's first line, so a PO has several lines (a batch boundary can fall inside it). */
const extraLines = async (uid: string, n: number) => {
  const ds = await db();
  const cols = (await ds.query<{ c: string }[]>("SELECT column_name c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'details_purchase_orders' AND column_name <> 'id' ORDER BY ordinal_position"))
    .map((r) => `\`${r.c}\``).join(', ');
  for (let i = 0; i < n; i++) await ds.query(`INSERT INTO details_purchase_orders (${cols}) SELECT ${cols} FROM details_purchase_orders WHERE shipmentOrderId = ? ORDER BY id LIMIT 1`, [uid]);
};

const SHIP_COLS = ['uid|mono|UID', 'poNumber|mono|PO Number', 'channel|text|Channel', 'updatedQty|num|Updated Qty', 'invoiceValue|money|Invoice Value'];
const qs = (cols: string[], extra: Record<string, string> = {}) => {
  const s = new URLSearchParams();
  for (const c of cols) s.append('col', c);
  for (const [k, v] of Object.entries(extra)) s.append(k, v);
  return s.toString();
};
/** The CSV as rows of cells (no quotes in our test values). */
const BOM = String.fromCharCode(0xfeff);
const csvRows = (text: string) => text.replace(BOM, '').trim().split('\r\n').map((l) => l.split(','));
const binary = (res: import('superagent').Response, cb: (err: Error | null, body: Buffer) => void) => {
  const parts: Buffer[] = [];
  res.on('data', (c: Buffer) => parts.push(c));
  res.on('end', () => cb(null, Buffer.concat(parts)));
};

beforeEach(async () => {
  Object.assign(E, KEEP, { PAUSE_MS: 0 });
  await resetDb();
  m = await seedMasters();
  admin = await loginAs('admin');
});
afterEach(() => { Object.assign(E, KEEP); });
afterAll(closeDb);

describe('PO Overview download (2026-12-07)', () => {
  it('401 / 403; a page viewer downloads; bad format / columns / name = 400 with the field', async () => {
    const url = `${V}/po-overview/shipments/export?${qs(SHIP_COLS)}`;
    expect((await api().get(url)).status).toBe(401);
    expect((await api().get(url).set('Cookie', (await loginAs(null)).cookie)).status).toBe(403);
    expect((await api().get(url).set('Cookie', (await loginAs('viewer')).cookie)).status).toBe(200);
    const bad = async (q: string) => (await api().get(`${V}/po-overview/shipments/export?${q}`).set('Cookie', admin.cookie).expect(400)).body.error;
    expect((await bad(qs([]))).details).toEqual([expect.objectContaining({ field: 'col', code: 'EXPORT_NO_COLUMNS' })]);
    expect((await bad(qs(['poNumber|weird|PO']))).details[0]).toMatchObject({ field: 'col' });
    expect((await bad(qs(['po-number|text|PO']))).details[0]).toMatchObject({ field: 'col' });
    expect((await bad(qs(SHIP_COLS, { format: 'pdf' }))).details[0]).toMatchObject({ field: 'format' });
    expect((await bad(qs(SHIP_COLS, { name: '../x' }))).details[0]).toMatchObject({ field: 'name' });
    // the list's own filters are checked the same way
    expect((await bad(qs(SHIP_COLS, { poDateFrom: '2026-13-01' }))).details[0]).toMatchObject({ field: 'poDateFrom' });
  });

  it('shipments CSV: every filtered row across batches, newest first, the asked columns in order, numbers as written', async () => {
    E.BATCH = 2;
    const a = await onOverview('IRA93000001');
    const b = await onOverview('IRA93000002');
    const c = await onOverview('IRA93000003');
    const res = await api().get(`${V}/po-overview/shipments/export?${qs(SHIP_COLS, { channel: 'BigBasket' })}`).set('Cookie', admin.cookie).expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="shipment_status_\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers['x-total-rows']).toBe('3');
    expect(res.text.startsWith(BOM)).toBe(true);
    const r = csvRows(res.text);
    expect(r[0]).toEqual(['UID', 'PO Number', 'Channel', 'Updated Qty', 'Invoice Value']);
    expect(r.slice(1).map((x) => x[1])).toEqual(['IRA93000003', 'IRA93000002', 'IRA93000001']);
    expect(r.slice(1).map((x) => x[0])).toEqual([c.po_uid, b.po_uid, a.po_uid].map(String));
    // same filters as the list: a search keeps one, another channel none (header only)
    const one = csvRows((await api().get(`${V}/po-overview/shipments/export?${qs(SHIP_COLS, { q: 'IRA93000002' })}`).set('Cookie', admin.cookie).expect(200)).text);
    expect(one.slice(1).map((x) => x[1])).toEqual(['IRA93000002']);
    const none = csvRows((await api().get(`${V}/po-overview/shipments/export?${qs(SHIP_COLS, { channel: 'Zepto' })}`).set('Cookie', admin.cookie).expect(200)).text);
    expect(none).toHaveLength(1);
  });

  it('lines CSV: every line once, in the list order (newest PO first, lines in order), a PO never split by a batch', async () => {
    E.BATCH = 2;
    const a = await onOverview('IRA93000011');
    const b = await onOverview('IRA93000012');
    await extraLines(String(a.po_uid), 3); // the older PO has 4+ lines: more than a batch
    const ds = await db();
    const order = await ds.query<{ id: string }[]>('SELECT id FROM details_purchase_orders WHERE shipmentOrderId IN (?, ?) ORDER BY shipmentOrderId DESC, id ASC', [a.po_uid, b.po_uid]);
    const res = await api().get(`${V}/po-overview/lines/export?${qs(['id|mono|Line', 'shipmentUid|mono|Shipment UID', 'skuCode|mono|SKU Code', 'qty|num|Quantity'])}`).set('Cookie', admin.cookie).expect(200);
    expect(res.headers['content-disposition']).toContain('po_format_data_');
    const r = csvRows(res.text);
    expect(r[0]).toEqual(['Line', 'Shipment UID', 'SKU Code', 'Quantity']);
    expect(r.slice(1).map((x) => x[0])).toEqual(order.map((o) => String(o.id)));
    // the list (one big page) gives the same rows in the same order
    const list = (await api().get(`${V}/po-overview/lines?pageSize=500`).set('Cookie', admin.cookie).expect(200)).body.data as { id: string | number }[];
    expect(r.slice(1).map((x) => x[0])).toEqual(list.map((l) => String(l.id)));
    // a line filter works the same way
    const sku = csvRows((await api().get(`${V}/po-overview/lines/export?${qs(['id|mono|Line'], { skuCode: m.pepCode })}`).set('Cookie', admin.cookie).expect(200)).text);
    expect(sku.length - 1).toBe(order.length);
  });

  it('Excel: a real .xlsx, numbers stay numbers, text stays text', async () => {
    E.BATCH = 1;
    await onOverview('IRA93000021');
    await onOverview('IRA93000022');
    const res = await api().get(`${V}/po-overview/shipments/export?${qs(SHIP_COLS, { format: 'xlsx', name: 'shipment_status_overview' })}`)
      .set('Cookie', admin.cookie).buffer(true).parse(binary).expect(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.headers['content-disposition']).toContain('shipment_status_overview_');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as ExcelJS.Buffer);
    const ws = wb.worksheets[0];
    expect(ws.rowCount).toBe(3);
    expect(ws.getRow(1).values).toEqual([undefined, 'UID', 'PO Number', 'Channel', 'Updated Qty', 'Invoice Value']);
    expect(ws.getRow(2).getCell(2).value).toBe('IRA93000022');
    expect(typeof ws.getRow(2).getCell(4).value).toBe('number');
  });

  it('hidden column groups never reach the file (a warehouse person: no accounts columns)', async () => {
    await onOverview('IRA93000031');
    const wh = await loginAs('operations-executive');
    await (await db()).query("UPDATE users SET po_team = 'warehouse' WHERE id = ?", [wh.userId]);
    await insert('user_facilities', { user_id: wh.userId, facility_id: m.facilityId });
    const r = csvRows((await api().get(`${V}/po-overview/shipments/export?${qs(SHIP_COLS)}`).set('Cookie', wh.cookie).expect(200)).text);
    expect(r[0]).toEqual(['UID', 'PO Number', 'Channel', 'Updated Qty']);
    expect(r[1]).toHaveLength(4);
  });

  it('check=1 gives the row count; Excel too big = 400; one download per person (409), MAX_RUNNING at once (409)', async () => {
    await onOverview('IRA93000041');
    await onOverview('IRA93000042');
    const check = (who: TestLogin, extra: Record<string, string> = {}) => api().get(`${V}/po-overview/shipments/export?${qs(SHIP_COLS, { check: '1', ...extra })}`).set('Cookie', who.cookie);
    expect((await check(admin).expect(200)).body.data).toEqual({ rows: 2 });
    expect((await check(admin, { channel: 'Zepto' }).expect(200)).body.data).toEqual({ rows: 0 });
    E.XLSX_MAX_ROWS = 1;
    expect((await check(admin, { format: 'xlsx' }).expect(400)).body.error.code).toBe('EXPORT_TOO_BIG_FOR_EXCEL');
    expect((await check(admin, { format: 'csv' }).expect(200)).body.data).toEqual({ rows: 2 });
    E.XLSX_MAX_ROWS = KEEP.XLSX_MAX_ROWS;
    // a slow download (1 row per batch, a pause after each) is still being written ...
    Object.assign(E, { BATCH: 1, PAUSE_MS: 400, MAX_RUNNING: 1 });
    const slow = api().get(`${V}/po-overview/shipments/export?${qs(SHIP_COLS)}`).set('Cookie', admin.cookie).then((r) => r);
    await new Promise((r) => setTimeout(r, 250));
    // ... so the same person waits, and with MAX_RUNNING = 1 so does everyone else
    expect((await check(admin).expect(409)).body.error.code).toBe('EXPORT_RUNNING');
    expect((await check(await loginAs('viewer')).expect(409)).body.error.code).toBe('EXPORT_BUSY');
    const done = await slow;
    expect(done.status).toBe(200);
    expect(csvRows(done.text)).toHaveLength(3);
    // finished: free again
    expect((await check(admin).expect(200)).body.data).toEqual({ rows: 2 });
  });
});
