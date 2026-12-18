import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { D2C_REPUNCH_COPY } from '../../src/constants/d2c-repunch';
import { bestSheetByCode, flattenShipments, looksLikeReason, parseSheetDate, readSheetRows, splitReasonEmail, type TrackRow } from '../../src/modules/d2c-repunch/copy-rows';
import { runCopyIfDue, runD2cRepunchCopy } from '../../src/modules/d2c-repunch/copy.service';
import { importConsoleLog, importSheet } from '../../src/modules/d2c-repunch/import.service';
import { closeDb, count, resetDb, rows } from '../helpers/db';

/*
 * D2C Repunching night copy + history import (2026-12-17). The warehouse here = a small copy of the 4 tables in the test
 * MySQL (postfg_test_rpsrc), with the columns the copy reads (names with spaces, as the warehouse has them). Checks: dry
 * run writes nothing; apply = repunches from the export UNION tracking, courier rows, flattened shipments, refunds per
 * key form, courier groups; a re-run takes changes and duplicates nothing; the sheet fills gaps only; the console log
 * import replaces only its own rows. Plus his etl / backfill helpers.
 */

const SRC = 'postfg_test_rpsrc';
type Conn = { query: (sql: string, params?: unknown[]) => Promise<unknown>; end: () => Promise<void> };
let src: Conn;

const connect = async (database?: string): Promise<Conn> => {
  const mysql = (await import('mysql2/promise')).default;
  return mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD,
    ...(database ? { database } : {}),
  });
};

const so = (soc: string, doc: string, o: Record<string, unknown> = {}) => src.query(
  'INSERT INTO so (`Sale Order Code`, `Display Order Code`, `Channel Name`, `Created`, `Order Date`, `Gift Message`, `Voucher Code`, `Sale Order Status`, `Facility`, `Shipping Address State`, `Shipping Address City`, `Total Price`, `Time_stamp`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  [soc, doc, o.channel ?? 'MCAFFEINE_D2C', o.created ?? '2026-11-20 10:15:00', o.orderDate ?? '2026-11-20 10:00:00', o.gift ?? null, o.voucher ?? null,
    o.status ?? 'PROCESSING', 'mCaff_Mumbai2', 'MH', 'Mumbai', o.price ?? 499, o.stamp ?? o.orderDate ?? '2026-11-20 10:00:00'],
);
const tr = (awb: string, doc: string, soc: string, o: Record<string, unknown> = {}) => src.query(
  'INSERT INTO tr (awb_number, uni_Display_Order_Code, uni_Sale_Order_Code, uni_Channel_Name, uni_Shipping_Provider, uni_Shipping_Courier, courier_final_status, uni_Order_Date, uni_Delivery_Time, cp_ndr_reason, uni_Facility) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  [awb, doc, soc, o.channel ?? 'SHOPIFY', 'M_SHIPROCKET', o.courier ?? 'Delhivery Surface', o.status ?? 'RTO_DELIVERED', o.orderDate ?? '2026-11-10 09:00:00', o.delivered ?? null, o.ndr ?? null, 'mCaff_Mumbai2'],
);
const order = async (soc: string) => (await rows<Record<string, unknown>>('SELECT * FROM d2c_repunch_orders WHERE sale_order_code = ?', [soc]))[0];
const copy = (apply = true, since?: string) => runD2cRepunchCopy({ apply, since });

beforeAll(async () => {
  const root = await connect();
  await root.query(`DROP DATABASE IF EXISTS \`${SRC}\``);
  await root.query(`CREATE DATABASE \`${SRC}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await root.end();
  src = await connect(SRC);
  await src.query('CREATE TABLE so (`Sale Order Code` varchar(80), `Display Order Code` varchar(80), `Channel Name` varchar(40), `Created` datetime, `Order Date` datetime, `Gift Message` varchar(500), `Voucher Code` varchar(200), `Sale Order Status` varchar(40), `Facility` varchar(60), `Shipping Address State` varchar(80), `Shipping Address City` varchar(80), `Total Price` decimal(12,2), `Time_stamp` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)');
  await src.query('CREATE TABLE tr (awb_number varchar(60), uni_Display_Order_Code varchar(80), uni_Sale_Order_Code varchar(80), uni_Channel_Name varchar(40), uni_brand_name varchar(40), uni_Shipping_Provider varchar(80), uni_Shipping_Courier varchar(80), cp_courier_name varchar(80), courier_final_status varchar(60), uni_Shipping_Courier_Status varchar(60), uni_Shipping_Package_Status varchar(40), uni_Sale_Order_Status varchar(40), uni_Order_Date datetime, uni_Dispatch_Date datetime, uni_Delivery_Time datetime, uni_Return_Date datetime, cp_delivered_datetime datetime, cp_rto_initiated_datetime datetime, cp_first_attempt_datetime datetime, cp_ndr_attempts int, cp_ndr_reason varchar(200), uni_Cancellation_Reason varchar(200), uni_Return_Reason varchar(200), uni_Facility varchar(60), uni_Shipping_City varchar(80), uni_Shipping_State varchar(80), uni_Shipping_Pincode varchar(12), last_updated datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)');
  await src.query('CREATE TABLE cg (uni_Shipping_Courier varchar(120), courier_group varchar(40), service_type varchar(40))');
  await src.query('CREATE TABLE rf (platform_order_number varchar(80), status varchar(30), refund_type varchar(30), amount decimal(12,2), refunded_at varchar(40), is_chargeback varchar(10), source varchar(40), refund_id varchar(80))');
  env.d2cRepunch.sources = { saleOrders: `${SRC}.so`, tracking: `${SRC}.tr`, courierGroups: `${SRC}.cg`, refunds: `${SRC}.rf` };
});

beforeEach(async () => {
  await resetDb();
  for (const t of ['so', 'tr', 'cg', 'rf']) await src.query(`DELETE FROM ${t}`);
  // repunch 1: reason + email (swapped by an old script), padded display code; repunch 2: only in courier tracking
  await so('7001', ' 7001 ', { gift: 'ops.person@mcaffeine.com', voucher: 'Intransit_delay' });
  await so('HYP8002_1', 'HYP8002', { channel: 'HYPHEN_D2C', gift: 'bundle_offer:,bundle_price:249' });
  await tr('AWB-O1', '7001', 'SO-ORIG-1', { status: 'RTO_DELIVERED', ndr: 'Customer not available' });
  await tr('AWB-R1', '7001', '7001', { channel: 'MCAFFEINE_D2C', status: 'IN_TRANSIT', orderDate: '2026-11-20 10:00:00', courier: 'SHADOWFAX_DIRECT_DND' });
  await tr('AWB-R9', '9009', '9009_1', { channel: 'DND_D2C', status: 'DELIVERED', orderDate: '2026-11-21 08:00:00', delivered: '2026-11-24 12:00:00' });
  await src.query("INSERT INTO cg VALUES ('Delhivery Surface', 'Delhivery', 'Surface'), ('SHADOWFAX_DIRECT_DND', 'Shadowfax', 'Express')");
  await src.query("INSERT INTO rf VALUES ('MCaff7001', 'Completed', 'Full', 628, '06-08-2026 11:04', 'FALSE', 'shopify', 'R1'), ('HYP5005', 'Failed', 'Full', 100, null, null, null, 'R2')");
});

afterAll(async () => {
  await src?.end();
  await closeDb();
});

describe('his etl / backfill helpers', () => {
  it('reason vs email (swapped pairs put back; cart metadata is not a reason)', () => {
    expect(splitReasonEmail('ops@mcaffeine.com', 'NDR_delay')).toEqual({ reason: 'NDR_delay', email: 'ops@mcaffeine.com', source: 'pipeline', wasInverted: true });
    expect(splitReasonEmail('Lost', 'ops@mcaffeine.com')).toEqual({ reason: 'Lost', email: 'ops@mcaffeine.com', source: 'pipeline', wasInverted: false });
    expect(splitReasonEmail('_gk_line_key:4418:bce73', null)).toEqual({ reason: null, email: null, source: 'other', wasInverted: false });
    expect(looksLikeReason('bundle_offer:,bundle_price:249')).toBe(false);
    expect(looksLikeReason('product<:es#>-<:es#>specific:true')).toBe(false);
    expect(looksLikeReason('CX_Escalation')).toBe(true);
    expect(looksLikeReason('x'.repeat(41))).toBe(false);
  });
  it('sheet rows: header names, two Status columns (the last = verdict), DD.MM.YYYY dates', () => {
    const entries = readSheetRows([
      ['Display_Order_Code', 'Reason', 'Refund_Already', 'Status', 'Email ID', 'Status', 'Date'],
      ['7001', 'Intransit_delay', '', 'Repunched as 7001 on MCAFFEINE_D2C', 'a@mcaffeine.com', 'SUCCESS', '20.11.2026'],
      ['', 'x', '', '', '', '', ''],
      ['7002', '', '', 'Skipped: delivered', '', 'DELIVERED', '31.02.2026'],
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ displayOrderCode: '7001', reason: 'Intransit_delay', requestedBy: 'a@mcaffeine.com', outcome: 'SUCCESS', statusDetail: 'Repunched as 7001 on MCAFFEINE_D2C', requestedOn: '2026-11-20' });
    expect(entries[1]).toMatchObject({ outcome: 'DELIVERED', requestedOn: null, rawDate: '31.02.2026' });
    expect(parseSheetDate('5-1-2026')).toBe('2026-01-05');
    expect(parseSheetDate('2026-01-05')).toBeNull();
    expect(bestSheetByCode([{ displayOrderCode: 'A', reason: 'R', requestedBy: null }, { displayOrderCode: 'A', reason: 'R', requestedBy: 'e@x' }]).get('A')?.requestedBy).toBe('e@x');
  });
  it('flatten: latest repunch shipment by sale order code, latest original by display code', () => {
    const t = (o: Partial<TrackRow>): TrackRow => ({ awb: null, displayOrderCode: 'D', saleOrderCode: 'D', channel: null, courier: null, finalStatus: null, courierStatus: null,
      orderDate: null, dispatchDate: null, deliveryTime: null, returnDate: null, ndrAttempts: null, ndrReason: null, isRepunch: false, courierGroup: null, serviceType: null, ...o });
    const f = flattenShipments('D_1', 'D', [
      t({ awb: 'old', saleOrderCode: 'D_1', isRepunch: true, orderDate: '2026-11-01 00:00:00' }),
      t({ awb: 'new', saleOrderCode: 'D_1', isRepunch: true, orderDate: '2026-11-05 00:00:00' }),
      t({ awb: 'other-repunch', saleOrderCode: 'D_2', isRepunch: true, orderDate: '2026-11-09 00:00:00' }),
      t({ awb: 'orig', saleOrderCode: 'SO-O', finalStatus: 'RTO_DELIVERED' }),
    ]);
    expect(f.rpAwb).toBe('new');
    expect(f.origSo).toBe('SO-O');
    expect(f.origStatus).toBe('RTO_DELIVERED');
    expect(flattenShipments('X', 'X', []).rpAwb).toBeNull();
  });
});

describe('night copy', () => {
  it('a dry run reads everything and writes nothing', async () => {
    const r = await copy(false);
    expect(r).toMatchObject({ apply: false, repunchesRead: 2, recovered: 1, refunds: 2, courierGroups: 2 });
    expect(await count('d2c_repunch_orders')).toBe(0);
    expect(await count('d2c_repunch_refunds')).toBe(0);
    expect(await count('app_state', 'state_key = ?', [D2C_REPUNCH_COPY.KEY])).toBe(0);
  });

  it('copies repunches (export UNION tracking), courier rows, flattened shipments, refunds per key form, courier groups', async () => {
    const r = await copy();
    expect(r).toMatchObject({ repunchesRead: 2, recovered: 1, ordersWritten: 3, refundKeys: 4, refundsBlocking: 1, invertedFixed: 1 });
    const one = await order('7001');
    expect(one).toMatchObject({ display_order_code: '7001', reason: 'Intransit_delay', requested_by: 'ops.person@mcaffeine.com', source: 'pipeline', suffix: 0, origin: 'sale_orders' });
    expect(Number(one.was_inverted)).toBe(1);
    expect(one).toMatchObject({ rp_awb: 'AWB-R1', rp_status: 'IN_TRANSIT', rp_courier_group: 'Shadowfax', orig_so: 'SO-ORIG-1', orig_status: 'RTO_DELIVERED', orig_ndr_reason: 'Customer not available', orig_courier_group: 'Delhivery' });
    expect(await order('HYP8002_1')).toMatchObject({ reason: null, source: 'other', suffix: 1, gift_raw: 'bundle_offer:,bundle_price:249' });
    expect(await order('9009_1')).toMatchObject({ origin: 'tracking', channel: 'DND_D2C', source: 'other', rp_status: 'DELIVERED' });
    expect(await count('d2c_repunch_tracking')).toBe(3);
    expect((await rows<{ k: string }>('SELECT lookup_key k FROM d2c_repunch_refunds ORDER BY 1')).map((x) => x.k)).toEqual(['5005', '7001', 'HYP5005', 'MCaff7001']);
    expect(await count('d2c_repunch_courier_groups')).toBe(2);
    const [state] = await rows<{ value: string | Record<string, unknown> }>('SELECT value FROM app_state WHERE state_key = ?', [D2C_REPUNCH_COPY.KEY]);
    const v = typeof state.value === 'string' ? JSON.parse(state.value) as Record<string, unknown> : state.value;
    // The read-from date moves only on export rows (9009_1 of 21 Nov came from tracking: the export is read incrementally).
    expect(String(v.newestOrderDate)).toContain('2026-11-20');
  });

  it('a re-run takes changes (new status, new courier row) and duplicates nothing', async () => {
    await copy();
    await src.query("UPDATE tr SET courier_final_status = 'DELIVERED', uni_Delivery_Time = '2026-11-25 11:00:00' WHERE awb_number = 'AWB-R1'");
    await src.query("UPDATE so SET `Sale Order Status` = 'COMPLETE' WHERE `Sale Order Code` = '7001'");
    await copy();
    expect(await count('d2c_repunch_orders')).toBe(3);
    expect(await count('d2c_repunch_tracking')).toBe(3);
    expect(await count('d2c_repunch_refunds')).toBe(4);
    expect(await order('7001')).toMatchObject({ so_status: 'COMPLETE', rp_status: 'DELIVERED' });
  });

  it('a row once recovered from tracking is replaced when the export has it; the export row is never replaced by tracking', async () => {
    await copy();
    await so('9009_1', '9009', { channel: 'DND_D2C', gift: 'Lost', voucher: 'x@mcaffeine.com', orderDate: '2026-11-21 08:00:00' });
    await copy();
    expect(await order('9009_1')).toMatchObject({ origin: 'sale_orders', reason: 'Lost', requested_by: 'x@mcaffeine.com' });
  });

  it('an older repunch whose sale-order rows changed later (Time_stamp) is read again; an unchanged one is not', async () => {
    await so('6001', '6001', { orderDate: '2026-11-01 10:00:00', status: 'PROCESSING' });
    await so('6002', '6002', { orderDate: '2026-11-02 10:00:00', status: 'PROCESSING' });
    await copy();
    // Both are now older than the order-date window (newest 20 Nov - 3 days). 6001 changes (Time_stamp moves by
    // itself); 6002 is changed with its old Time_stamp kept, so the copy must NOT see it (proves the column is used).
    await src.query("UPDATE so SET `Sale Order Status` = 'CANCELLED' WHERE `Sale Order Code` = '6001'");
    await src.query("UPDATE so SET `Sale Order Status` = 'COMPLETE', `Time_stamp` = '2026-11-02 10:00:00' WHERE `Sale Order Code` = '6002'");
    const r = await copy();
    expect(r).toMatchObject({ changedLater: 1 });
    expect(await order('6001')).toMatchObject({ so_status: 'CANCELLED' });
    expect(await order('6002')).toMatchObject({ so_status: 'PROCESSING' });
  });

  it('courier rows of an old repunch: 45-day rule without an index on last_updated, every changed row once it is indexed', async () => {
    await so('5001', '5001', { orderDate: '2026-09-01 10:00:00', created: '2026-09-01 10:15:00' });
    await tr('AWB-R5', '5001', '5001', { channel: 'MCAFFEINE_D2C', status: 'IN_TRANSIT', orderDate: '2026-09-01 10:00:00' });
    await copy();
    await src.query("UPDATE tr SET courier_final_status = 'DELIVERED' WHERE awb_number = 'AWB-R5'");
    expect(await copy()).toMatchObject({ trackingBy: 'recent', trackingIndex: 'none' });
    expect(await order('5001')).toMatchObject({ rp_status: 'IN_TRANSIT' });
    await src.query('CREATE INDEX idx_lu ON tr (last_updated)');
    try {
      const r = await copy();
      expect(r).toMatchObject({ trackingBy: 'changed', trackingIndex: 'plain' });
      expect(Object.keys(r!.steps)).toEqual(['marks', 'saleOrders', 'trackingRecover', 'refundsRead', 'ordersWrite', 'trackingPick', 'courierRows', 'refundsWrite']);
      expect(await order('5001')).toMatchObject({ rp_status: 'DELIVERED' });
    } finally {
      await src.query('DROP INDEX idx_lu ON tr');
    }
    // The index asked of Kunal: (last_updated, display code) = the changed codes come from the index alone.
    await src.query('CREATE INDEX idx_lu_doc ON tr (last_updated, uni_Display_Order_Code)');
    try {
      await src.query("UPDATE tr SET courier_final_status = 'RTO_DELIVERED' WHERE awb_number = 'AWB-R5'");
      expect(await copy()).toMatchObject({ trackingBy: 'changed', trackingIndex: 'covering' });
      expect(await order('5001')).toMatchObject({ rp_status: 'RTO_DELIVERED' });
    } finally {
      await src.query('DROP INDEX idx_lu_doc ON tr');
    }
  });

  it('the night timer does nothing while the switch is off', async () => {
    const was = env.d2cRepunch.copyEnabled;
    env.d2cRepunch.copyEnabled = false;
    expect(await runCopyIfDue(new Date('2026-12-17T22:00:00Z'))).toBeNull(); // 03:30 IST
    env.d2cRepunch.copyEnabled = was;
    expect(await count('d2c_repunch_orders')).toBe(0);
  });

  it('a source name that is not schema.table is refused before any read', async () => {
    const was = env.d2cRepunch.sources.refunds;
    env.d2cRepunch.sources.refunds = 'x; DROP TABLE y';
    await expect(copy(false)).rejects.toThrow(/schema\.table/);
    env.d2cRepunch.sources.refunds = was;
  });
});

describe('history import', () => {
  const SHEET = [
    ['display_order_code', 'reason', 'refund_already', 'status', 'email id', 'status', 'date'],
    ['HYP8002', 'NDR_delay', '', 'Repunched', 'sheet.person@mcaffeine.com', 'SUCCESS', '19.11.2026'],
    ['7001', 'Damaged', '', 'Repunched', 'other@mcaffeine.com', 'SUCCESS', '19.11.2026'],
    ['5555', 'Lost', '', 'Skipped: refunded', 'a@mcaffeine.com', 'REFUNDED', '18.11.2026'],
  ];

  it('the sheet fills only gaps (the warehouse wins) and keeps the attempts Uniware never saw; a re-import replaces it', async () => {
    await copy();
    expect((await importSheet(SHEET, false)).rows).toBe(3);
    expect(await count('d2c_repunch_sheet_log')).toBe(0);
    const r = await importSheet(SHEET, true);
    expect(r).toMatchObject({ rows: 3, codes: 3, byOutcome: { SUCCESS: 2, REFUNDED: 1 } });
    expect(await order('HYP8002_1')).toMatchObject({ reason: 'NDR_delay', requested_by: 'sheet.person@mcaffeine.com', source: 'pipeline' });
    expect(await order('7001')).toMatchObject({ reason: 'Intransit_delay', requested_by: 'ops.person@mcaffeine.com' });
    await importSheet(SHEET, true);
    expect(await count('d2c_repunch_sheet_log')).toBe(3);
    await copy(); // the night copy keeps the sheet's fills
    expect(await order('HYP8002_1')).toMatchObject({ reason: 'NDR_delay' });
  });

  it('the console log import: its own rows only, re-runnable, one row per new sale order code', async () => {
    const LOG = [
      ['id', 'run_id', 'display_order_code', 'original_so_code', 'attempted_so_code', 'new_so_code', 'suffix', 'channel_from', 'channel_to', 'reason', 'requested_by', 'source', 'outcome', 'outcome_detail', 'evidence', 'requested_at', 'completed_at'],
      ['1', 'abc123def456', '7001', 'SO-ORIG-1', '7001', '7001', '0', 'SHOPIFY', 'MCAFFEINE_D2C', 'Intransit_delay', 'abhiraj@mcaffeine.com', 'web', 'SUCCESS', '', '', '2026-11-20 10:14:00', '2026-11-20 10:15:00'],
      ['2', 'abc123def456', '7002', 'SO-2', '', '', '', 'SHOPIFY', '', 'Intransit_delay', 'abhiraj@mcaffeine.com', 'web', 'SKIPPED_DELIVERED', 'delivered', 'item[0].package[0].courierStatus=DELIVERED', '2026-11-20 10:14:00', '2026-11-20 10:14:05'],
      ['3', 'zzz', '7003', '', '', '7001', '', '', '', '', 'abhiraj@mcaffeine.com', 'web', 'SUCCESS', '', '', '2026-11-20 10:20:00', ''],
      ['4', 'zzz', '', '', '', '', '', '', '', '', 'x', 'web', 'FAILED', '', '', 'not a date', ''],
    ];
    const RUNS = [
      ['run_id', 'requested_by', 'reason', 'started_at', 'finished_at', 'state', 'total', 'done', 'succeeded', 'skipped', 'failed', 'note', 'codes'],
      ['abc123def456', 'abhiraj@mcaffeine.com', 'Intransit_delay', '2026-11-20 10:14:00', '2026-11-20 10:15:00', 'done', '2', '2', '1', '1', '0', '', '["7001","7002"]'],
    ];
    await insertOwnAttempt();
    const dry = await importConsoleLog(LOG, RUNS, false);
    expect(dry).toMatchObject({ attempts: 3, skipped: 1, runs: 1 });
    expect(await count('d2c_repunch_log')).toBe(1);
    await importConsoleLog(LOG, RUNS, true);
    await importConsoleLog(LOG, RUNS, true);
    expect(await count('d2c_repunch_log', 'origin = ?', ['console'])).toBe(2); // the 3rd repeats new code 7001: never twice
    expect(await count('d2c_repunch_log', 'origin = ?', ['postfg'])).toBe(1);
    expect(await count('d2c_repunch_runs', 'origin = ?', ['console'])).toBe(1);
  });
});

const insertOwnAttempt = () => rows(
  "INSERT INTO d2c_repunch_log (run_id, display_order_code, requested_by, outcome, requested_at, origin) VALUES ('ours', '8888', 'shahid.khan@mcaffeine.com', 'SKIPPED_COOLDOWN', '2026-12-17 10:00:00', 'postfg')",
);
