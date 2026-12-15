import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runDevCopy } from '../../src/modules/pepims-sync/dev-copy.service';
import { api, loginAs } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo } from '../helpers/po-flow';

/*
 * Dev -> prod copy (2026-11-16, step 2b). "Dev" here = postfg_test_dev (env DEV_COPY_SOURCE_DB), made from the test
 * database itself after a PO went through the real chain; then the test database plays prod: its PO work is removed
 * and the same PO comes back as PEPIMS's import (other uid, PEPIMS's sale order code). The copy must put dev's work on
 * prod's PO, add dev's missing user, keep the sale order counter ahead, write the code note once, and run again safely.
 */

const DEV = 'postfg_test_dev';
const T = 'mcaff_postfg_test';
type Conn = { query: (sql: string, params?: unknown[]) => Promise<[unknown[], unknown]>; end: () => Promise<void> };
let c: Conn;
let m: Masters;

const connect = async (): Promise<Conn> => {
  const mysql = (await import('mysql2/promise')).default;
  return mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD });
};
const PO_WORK = ['shipment_logs', 'po_issue_actions', 'po_issues', 'po_verifications', 'po_review_submissions', 'po_price_differences', 'po_uploads', 'details_purchase_orders', 'master_purchase_orders', 'sale_order_code_counter'];

beforeAll(async () => {
  c = await connect();
});
afterAll(async () => {
  await c.query(`DROP DATABASE IF EXISTS \`${DEV}\``);
  await c.end();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  await loginAs('admin');
  // 1. dev's work: a PO through the real chain (PO, line, upload, History, sale order code)
  await runPo(bigBasketPo(m, { po_number: 'BB-DEV-1' }));
  // 2. dev = a copy of everything now + one person only dev has
  await c.query(`DROP DATABASE IF EXISTS \`${DEV}\``);
  await c.query(`CREATE DATABASE \`${DEV}\``);
  const [tables] = await c.query(`SELECT table_name t FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE'`, [T]);
  for (const { t } of tables as { t: string }[]) {
    await c.query(`CREATE TABLE \`${DEV}\`.\`${t}\` LIKE \`${T}\`.\`${t}\``);
    await c.query(`INSERT INTO \`${DEV}\`.\`${t}\` SELECT * FROM \`${T}\`.\`${t}\``);
  }
  await c.query(`INSERT INTO \`${DEV}\`.users (id, email, name) VALUES (9901, 'only.dev@example.com', 'Only Dev')`);
  await c.query(`INSERT INTO \`${DEV}\`.user_roles (user_id, role) VALUES (9901, 'viewer')`);
  // 3. the test database plays prod: its PO work removed, the PO back as PEPIMS's import (other uid + code)
  await c.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of PO_WORK) await c.query(`DELETE FROM \`${T}\`.\`${t}\``);
  await c.query('SET FOREIGN_KEY_CHECKS = 1');
  await insert('master_purchase_orders', {
    uid: 7001, channel: 'BigBasket', poNumber: 'BB-DEV-1', poGroup: 'Channel', importedFrom: 'pepims', orderNo1: 'sf_20261101009',
    poDate: '2026-11-01', statusActive: 'Active', statusPlanning: 'Confirmed', createdAt: new Date(), updatedAt: new Date(),
  });
  await insert('details_purchase_orders', { id: 88001, shipmentOrderId: 7001, srNo: '1', skuCode: m.pepCode, qty: 10, poNumber: 'BB-DEV-1', createdAt: new Date(), updatedAt: new Date() });
});

describe('dev -> prod copy', () => {
  it('a dry run does the whole copy and keeps nothing', async () => {
    const r = await runDevCopy({ apply: false });
    expect(r).toMatchObject({ apply: false, posLinked: 1, posAdded: 0, saleCodeNotes: 1 });
    expect(r.usersAdded).toEqual(['only.dev@example.com']);
    expect(await count('po_uploads')).toBe(0);
    expect(await count('users', "email = 'only.dev@example.com'")).toBe(0);
  });

  it('--apply: dev work on prod\'s PO, the missing user + role, counter ahead, the code note; a second run adds nothing', async () => {
    const devCode = (await rows<{ c: string }>(`SELECT orderNo1 c FROM \`${DEV}\`.master_purchase_orders`))[0].c;
    const r = await runDevCopy({ apply: true });
    expect(r).toMatchObject({ posLinked: 1, posAdded: 0, saleCodeNotes: 1 });
    // the upload now points at prod's PO (the PEPIMS import), not at dev's uid
    const [u] = await rows<{ po_uid: string; status: string }>('SELECT po_uid, status FROM po_uploads');
    expect(u).toEqual({ po_uid: '7001', status: 'completed' });
    // dev's History moved onto it, plus the sale order code note
    expect(await count('shipment_logs', 'shipment_uid = 7001')).toBeGreaterThan(1);
    const notes = await rows<{ remark: string }>("SELECT remark FROM shipment_logs WHERE shipment_uid = 7001 AND remark LIKE 'dev (POST_FG) gave sale order code%'");
    expect(notes).toHaveLength(1);
    expect(notes[0].remark).toContain(devCode);
    expect(notes[0].remark).toContain('sf_20261101009');
    // the person only dev had, with their role
    const [added] = await rows<{ id: number }>("SELECT id FROM users WHERE email = 'only.dev@example.com'");
    expect(await count('user_roles', 'user_id = ? AND role = ?', [added.id, 'viewer'])).toBe(1);
    // the counter: prod never gives a code dev already gave
    const [dev] = await rows<{ s: number }>(`SELECT MAX(last_serial) s FROM \`${DEV}\`.sale_order_code_counter`);
    const [prod] = await rows<{ s: number }>('SELECT MAX(last_serial) s FROM sale_order_code_counter');
    expect(Number(prod.s)).toBeGreaterThanOrEqual(Number(dev.s));

    const logs = await count('shipment_logs');
    const again = await runDevCopy({ apply: true });
    expect(again.usersAdded).toEqual([]);
    // nothing changed on dev = nothing written to prod (user: never more load than needed)
    expect(Object.values(again.tables).reduce((n, v) => n + v, 0)).toBe(0);
    expect(await count('po_uploads')).toBe(1);
    expect(await count('shipment_logs')).toBe(logs);

    // ONE WAY, nightly (2026-11-17): a row changed on dev after the copy is changed on prod too; prod's change never goes to dev
    await c.query(`UPDATE \`${DEV}\`.po_uploads SET status = 'rejected'`);
    await rows("UPDATE master_purchase_orders SET statusLogistics = 'Delivered' WHERE uid = 7001");
    const changed = await runDevCopy({ apply: true });
    expect((await rows<{ status: string }>('SELECT status FROM po_uploads'))[0].status).toBe('rejected');
    // only the changed row was written
    expect(Object.entries(changed.tables).filter(([, n]) => n > 0)).toEqual([['po_uploads', 1]]);
    // prod's OWN row under the same id (another created time) is never overwritten: kept + reported
    await rows("UPDATE po_uploads SET created_at = '2030-01-01 00:00:00'");
    await c.query(`UPDATE \`${DEV}\`.po_uploads SET status = 'failed'`);
    const guarded = await runDevCopy({ apply: true });
    expect((await rows<{ status: string }>('SELECT status FROM po_uploads'))[0].status).toBe('rejected');
    expect(guarded.prodOwnKept).toEqual({ po_uploads: 1 });
    const [devPo] = (await c.query(`SELECT statusLogistics s FROM \`${DEV}\`.master_purchase_orders`))[0] as { s: string | null }[];
    expect(devPo.s).not.toBe('Delivered');
  });

  // Shared registry, Release A (2026-12-02, owner): masters are edited in prod, so dev's masters are never copied; a
  // copied row's master ids are re-pointed to prod's BY CODE, a row whose master prod lacks is skipped and reported.
  it('masters are not copied; a dev-only PO is re-pointed to prod\'s masters by code; one prod lacks is skipped and reported', async () => {
    // dev's ids differ from prod's for the same codes (as once masters are edited on each side)
    await c.query(`UPDATE \`${DEV}\`.master_facilities SET id = 5555 WHERE code = ?`, [m.facilityCode]);
    await c.query(`UPDATE \`${DEV}\`.details_channels SET id = 7777, facility_id = 5555 WHERE id = ?`, [m.locationId]);
    // a master changed / added on dev only
    await c.query(`UPDATE \`${DEV}\`.master_skus SET product_name = 'Renamed on dev' WHERE pep_code = ?`, [m.pepCode]);
    await c.query(`INSERT INTO \`${DEV}\`.master_facilities (id, code, name, is_active, source) VALUES (6666, 'DEV_ONLY_WH', 'Dev only', 1, 'manual')`);
    // two dev-only POs: one on prod's warehouse (other id on dev), one on the dev-only warehouse
    const po = (uid: number, poNumber: string, facilityId: number) => c.query(
      `INSERT INTO \`${DEV}\`.master_purchase_orders (uid, channel, poNumber, poGroup, facilityId, locationId, poDate, statusActive, createdAt, updatedAt)
       VALUES (?, 'BigBasket', ?, 'Channel', ?, 7777, '2026-11-20', 'Active', NOW(), NOW())`, [uid, poNumber, facilityId]);
    await po(9101, 'BB-DEV-MAPPED', 5555);
    await po(9102, 'BB-DEV-LOST', 6666);
    await c.query(`INSERT INTO \`${DEV}\`.details_purchase_orders (shipmentOrderId, srNo, skuCode, qty, poNumber, createdAt, updatedAt) VALUES
      (9101, '1', ?, 5, 'BB-DEV-MAPPED', NOW(), NOW()), (9101, '2', 'NOT_IN_PROD_SKU', 1, 'BB-DEV-MAPPED', NOW(), NOW())`, [m.pepCode]);

    const r = await runDevCopy({ apply: true });
    // masters untouched
    expect(await rows('SELECT product_name FROM master_skus WHERE pep_code = ?', [m.pepCode])).toEqual([{ product_name: 'Test Coffee Body Scrub 100g' }]);
    expect(await count('master_facilities', "code = 'DEV_ONLY_WH'")).toBe(0);
    // the mapped PO: prod's warehouse and location ids
    expect(await rows("SELECT facilityId, locationId FROM master_purchase_orders WHERE poNumber = 'BB-DEV-MAPPED'")).toEqual([{ facilityId: m.facilityId, locationId: String(m.locationId) }]);
    expect(r.unknownSkuLines).toEqual([expect.objectContaining({ devPoUid: '9101', skuCode: 'NOT_IN_PROD_SKU' })]);
    expect(await count('details_purchase_orders', "skuCode = 'NOT_IN_PROD_SKU'")).toBe(1);
    // the PO on a warehouse prod lacks: skipped and listed, the rest of the night went on
    expect(await count('master_purchase_orders', "poNumber = 'BB-DEV-LOST'")).toBe(0);
    expect(r.skipped).toEqual([{ table: 'master_purchase_orders', devId: '9102', column: 'facilityId', devValue: '6666' }]);
    expect(r.skippedCount).toBe(1);
    expect(r.posAdded).toBe(1);
  });

  it('an upload on a channel prod lacks is skipped together with every row pointing at it; the night still finishes', async () => {
    await c.query(`UPDATE \`${DEV}\`.po_uploads SET channel = 'DevOnlyChannel'`);
    const r = await runDevCopy({ apply: true });
    expect(await count('po_uploads')).toBe(0);
    for (const t of ['po_issues', 'po_issue_actions', 'po_review_submissions', 'po_verifications', 'po_price_differences']) expect(await count(t)).toBe(0);
    expect(r.skipped.some((s) => s.table === 'po_uploads' && s.column === 'channel' && s.devValue === 'DevOnlyChannel')).toBe(true);
  });

  it('a person only dev has is registered in the shared registry', async () => {
    await runDevCopy({ apply: true });
    const [added] = await rows<{ id: number }>("SELECT id FROM users WHERE email = 'only.dev@example.com'");
    expect(await rows("SELECT u.email, u.name FROM common_users u JOIN common_user_app_map mp ON mp.user_id = u.id WHERE mp.app = 'postfg' AND mp.app_user_id = ?", [added.id]))
      .toEqual([{ email: 'only.dev@example.com', name: 'Only Dev' }]);
  });

  it('Admin > Data sync "Copy from dev" (POST /admin/data-sync/dev-copy): developers only, runs and is recorded', async () => {
    expect((await api().post('/api/v1/admin/data-sync/dev-copy').set('Cookie', (await loginAs('admin')).cookie).send({})).status).toBe(403);
    const dev = await loginAs('developer');
    await api().post('/api/v1/admin/data-sync/dev-copy').set('Cookie', dev.cookie).send({}).expect(202);
    let s: { running: string | null; devCopy: { ok: boolean | null; summary: Record<string, number> | null } } = { running: 'devCopy', devCopy: { ok: null, summary: null } };
    for (let i = 0; i < 100 && s.running; i++) {
      await new Promise((r) => setTimeout(r, 100));
      s = (await api().get('/api/v1/admin/data-sync').set('Cookie', dev.cookie).expect(200)).body.data as typeof s;
    }
    expect(s.devCopy).toMatchObject({ ok: true, summary: { posLinked: 1, uploads: 1 } });
    expect(await count('po_uploads', 'po_uid = 7001')).toBe(1);
  });
});
