import { DataSource } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { TABLES } from '../../constants/db';
import { D2C_REPUNCH_COPY as C, REPUNCH_ORIGIN, REPUNCH_SOURCE, REPUNCH_TARGETS } from '../../constants/d2c-repunch';
import { LOG_SOURCE } from '../../constants/logging';
import { logError } from '../../utils/classify-error';
import { log } from '../../utils/logger';
import { istClock, readKey, saveKey } from '../pepims-sync/sync-runner';
import { refundBlocks, refundKeyForms } from './refunds';
import { bestSheetByCode, cleanCode, flattenShipments, isTargetChannel, splitReasonEmail, toDbDate, type TrackRow } from './copy-rows';
import { suffixOf } from './rules';
import { checkCopyHealth, type CopyHealth } from './health';

/*
 * D2C Repunching night copy (2026-12-17, user: the warehouse data goes into OUR DB; port of his etl.py +
 * backfill_from_sheet.py). READ ONLY on the warehouse (same RDS host + our DB login, needs SELECT on the 4 tables),
 * writes only the d2c_repunch_* copies. Incremental (his rebuilt from 1 Jul every time): repunches with an order date
 * from (newest copied - 3 days); courier rows for those + every repunch of the last 45 days; refunds + courier groups in
 * full (refunds has no index; one scan a night, never per order). Every warehouse query filters on an indexed column.
 * + 18 Dec (Kunal: rows are never deleted but change / get added long after): older repunches whose sale-order rows
 * changed since the last run (`Time_stamp`, indexed) are read again, and courier rows are picked by `last_updated`
 * (any age) once that column is indexed; until then the 45-day rule stays (never a scan of the 45 GB table).
 * Dry run = the same reads, nothing written. Never two at once.
 */

type Row = Record<string, unknown>;
interface CopyState {
  lastRunAt?: string | null; lastDay?: string | null; newestOrderDate?: string | null; last?: CopyReport | null; error?: string | null; health?: CopyHealth | null;
  /** Newest sale-order `Time_stamp` seen at the start of the last applied run (warehouse wall clock, as text). */
  soChangedMark?: string | null;
  /** Newest courier `last_updated` seen at the start of the last applied run; null while that column has no index. */
  trackingChangedMark?: string | null;
}

export interface CopyReport {
  apply: boolean; since: string; ms: number;
  repunchesRead: number; recovered: number; ordersWritten: number;
  /** Repunches older than the order-date window whose sale-order rows changed since the last run (read again). */
  changedLater: number;
  /** How the courier codes were chosen: rows changed since the last run (indexed) or the last-45-days rule. */
  trackingBy: 'changed' | 'recent';
  /** The courier table's index on last_updated: none (45-day rule), plain (works, reads each changed row from the table)
   *  or covering = (last_updated, uni_Display_Order_Code) (the changed codes come from the index alone). */
  trackingIndex: 'none' | 'plain' | 'covering';
  /** Milliseconds per step (reads on the warehouse, writes in our DB): where a slow night spent its time. */
  steps: Record<string, number>;
  trackingCodes: number; trackingRows: number; flattened: number;
  refunds: number; refundKeys: number; refundsBlocking: number; courierGroups: number;
  unmappedCouriers: string[]; reasons: number; requesters: number; invertedFixed: number;
}

const DAY_MS = 86_400_000;
const chunk = <T>(a: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const s = (v: unknown, max = 255): string | null => {
  const t = cleanCode(v);
  return t ? t.slice(0, max) : null;
};
const n = (v: unknown): number | null => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

/** schema.table only (letters, digits, _): the names come from settings, never from a person. */
const qualified = (name: string): string => {
  if (!/^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/.test(name)) throw new Error(`D2C repunch copy: source table '${name}' must be schema.table`);
  return name.split('.').map((p) => `\`${p}\``).join('.');
};

/** schema.table -> [schema, table] (already checked by `qualified`). */
const parts = (name: string): [string, string] => {
  qualified(name);
  const [schema, table] = name.split('.');
  return [schema, table];
};

/** A DATETIME as the text MySQL prints ('YYYY-MM-DD HH:MM:SS'); the source connection returns dates as strings. */
const dbText = (v: unknown): string | null => {
  const t = cleanCode(v);
  return t && !t.startsWith('0000') ? t.slice(0, 19) : null;
};

/** An ISO time (our lastRunAt, UTC) as DATETIME text. UTC is behind the warehouse's IST clock = reads a little more, never less. */
const isoToDbText = (iso: string | null | undefined): string | null => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
};

const openSource = async () => {
  const src = new DataSource({ type: 'mysql', host: env.db.host, port: env.db.port, username: env.db.username, password: env.db.password, synchronize: false, entities: [], dateStrings: true });
  await src.initialize();
  return src;
};

const insertRows = async (q: (sql: string, p?: unknown[]) => Promise<unknown>, sql: string, rows: unknown[][]) => {
  for (const b of chunk(rows, C.WRITE_BATCH)) if (b.length) await q(sql, [b]);
};

const ORDER_COLS = ['sale_order_code', 'display_order_code', 'channel', 'created_at', 'order_date', 'wh_reason', 'wh_requested_by', 'so_status', 'facility',
  'state', 'city', 'suffix', 'items', 'value', 'was_inverted', 'source', 'gift_raw', 'origin'];
const TRACK_COLS = ['awb', 'display_order_code', 'sale_order_code', 'channel', 'brand', 'courier', 'courier_detail', 'cp_courier', 'final_status', 'courier_status',
  'package_status', 'so_status', 'order_date', 'dispatch_date', 'delivery_time', 'return_date', 'cp_delivered_at', 'cp_rto_at', 'cp_first_attempt', 'ndr_attempts',
  'ndr_reason', 'cancellation_reason', 'return_reason', 'facility', 'city', 'state', 'pincode', 'is_repunch', 'courier_group', 'service_type'];
const FLAT_COLS = ['rp_awb', 'rp_courier', 'rp_courier_group', 'rp_service_type', 'rp_status', 'rp_courier_status', 'rp_dispatch', 'rp_delivered', 'rp_returned',
  'rp_ndr_attempts', 'rp_ndr_reason', 'orig_so', 'orig_channel', 'orig_courier', 'orig_courier_group', 'orig_service_type', 'orig_status', 'orig_courier_status',
  'orig_ndr_reason', 'orig_order_date', 'orig_delivered', 'reason', 'requested_by', 'source'];

/**
 * Re-work the flattened columns of every repunch of these display codes from OUR copies: latest repunch / original
 * shipment, and reason / requester = the warehouse's, else the sheet's, else our own attempt log (gaps only; the
 * warehouse is never overwritten). Used by the copy and after a sheet / log import.
 */
export const reflattenOrders = async (displayCodes: readonly string[]): Promise<number> => {
  let done = 0;
  for (const docs of chunk([...new Set(displayCodes)], C.CHUNK)) {
    if (!docs.length) continue;
    const orders = await AppDataSource.query<{ soc: string; doc: string; origin: string; whReason: string | null; whRequestedBy: string | null; source: string }[]>(
      `SELECT sale_order_code soc, display_order_code doc, origin, wh_reason whReason, wh_requested_by whRequestedBy, source FROM ${TABLES.D2C_REPUNCH_ORDERS} WHERE display_order_code IN (?)`, [docs]);
    if (!orders.length) continue;
    const tracking = await AppDataSource.query<TrackRow[]>(
      `SELECT awb, display_order_code displayOrderCode, sale_order_code saleOrderCode, channel, courier, final_status finalStatus, courier_status courierStatus,
              DATE_FORMAT(order_date, '%Y-%m-%d %H:%i:%s') orderDate, DATE_FORMAT(dispatch_date, '%Y-%m-%d %H:%i:%s') dispatchDate,
              DATE_FORMAT(delivery_time, '%Y-%m-%d %H:%i:%s') deliveryTime, DATE_FORMAT(return_date, '%Y-%m-%d %H:%i:%s') returnDate,
              ndr_attempts ndrAttempts, ndr_reason ndrReason, is_repunch isRepunch, courier_group courierGroup, service_type serviceType
         FROM ${TABLES.D2C_REPUNCH_TRACKING} WHERE display_order_code IN (?)`, [docs]);
    tracking.forEach((t) => { t.isRepunch = Boolean(Number(t.isRepunch)); });
    const sheet = bestSheetByCode(await AppDataSource.query<{ displayOrderCode: string; reason: string | null; requestedBy: string | null }[]>(
      `SELECT display_order_code displayOrderCode, reason, requested_by requestedBy FROM ${TABLES.D2C_REPUNCH_SHEET_LOG} WHERE display_order_code IN (?)`, [docs]));
    const logged = bestSheetByCode(await AppDataSource.query<{ displayOrderCode: string; reason: string | null; requestedBy: string | null }[]>(
      `SELECT display_order_code displayOrderCode, reason, requested_by requestedBy FROM ${TABLES.D2C_REPUNCH_LOG} WHERE display_order_code IN (?) ORDER BY id DESC`, [docs]));
    const byDoc = new Map<string, TrackRow[]>();
    for (const t of tracking) byDoc.set(t.displayOrderCode, [...(byDoc.get(t.displayOrderCode) ?? []), t]);
    const values = orders.map((o) => {
      const f = flattenShipments(o.soc, o.doc, byDoc.get(o.doc) ?? []);
      const sh = sheet.get(o.doc);
      const lg = logged.get(o.doc);
      const reason = o.whReason ?? sh?.reason ?? lg?.reason ?? null;
      const requestedBy = o.whRequestedBy ?? sh?.requestedBy ?? lg?.requestedBy ?? null;
      const source = sh?.reason || sh?.requestedBy || lg?.reason || lg?.requestedBy || reason || requestedBy ? REPUNCH_SOURCE.PIPELINE : o.source;
      return [o.soc, o.doc, o.origin, f.rpAwb, f.rpCourier, f.rpCourierGroup, f.rpServiceType, f.rpStatus, f.rpCourierStatus, f.rpDispatch, f.rpDelivered, f.rpReturned,
        f.rpNdrAttempts, f.rpNdrReason, f.origSo, f.origChannel, f.origCourier, f.origCourierGroup, f.origServiceType, f.origStatus, f.origCourierStatus,
        f.origNdrReason, f.origOrderDate, f.origDelivered, reason?.slice(0, 100) ?? null, requestedBy?.slice(0, 150) ?? null, source];
    });
    await insertRows((sql, p) => AppDataSource.query(sql, p),
      `INSERT INTO ${TABLES.D2C_REPUNCH_ORDERS} (sale_order_code, display_order_code, origin, ${FLAT_COLS.join(', ')}) VALUES ?
       ON DUPLICATE KEY UPDATE ${FLAT_COLS.map((c) => `${c} = VALUES(${c})`).join(', ')}`, values);
    done += orders.length;
  }
  return done;
};

let running = false;

export const runD2cRepunchCopy = async (o: { apply: boolean; since?: string; log?: (msg: string) => void }): Promise<CopyReport | null> => {
  if (running) return null;
  running = true;
  const t0 = Date.now();
  const say = o.log ?? (() => undefined);
  const state = await readKey<CopyState>(C.KEY);
  const sinceMs = state.newestOrderDate ? Date.parse(`${state.newestOrderDate.slice(0, 10)}T00:00:00Z`) - C.OVERLAP_DAYS * DAY_MS : null;
  const since = o.since ?? (sinceMs !== null ? new Date(sinceMs).toISOString().slice(0, 10) : env.d2cRepunch.since);
  const r: CopyReport = {
    apply: o.apply, since, ms: 0, repunchesRead: 0, recovered: 0, ordersWritten: 0, changedLater: 0, trackingBy: 'recent', trackingIndex: 'none', steps: {}, trackingCodes: 0, trackingRows: 0, flattened: 0,
    refunds: 0, refundKeys: 0, refundsBlocking: 0, courierGroups: 0, unmappedCouriers: [], reasons: 0, requesters: 0, invertedFixed: 0,
  };
  const src = await openSource();
  const qr = src.createQueryRunner();
  const q = async <T>(sql: string, p: unknown[] = []) => (await qr.query(sql, p)) as T;
  let mark = Date.now();
  const lap = (step: string) => { const now = Date.now(); r.steps[step] = (r.steps[step] ?? 0) + now - mark; mark = now; };
  try {
    await qr.query('SET SESSION TRANSACTION READ ONLY');
    const SO = qualified(env.d2cRepunch.sources.saleOrders);
    const TR = qualified(env.d2cRepunch.sources.tracking);
    const targets = [...REPUNCH_TARGETS];
    say(`[d2c-repunch-copy] repunches with an order date from ${since} (${o.apply ? 'apply' : 'dry run'})`);

    // ── "changed since" marks, taken FIRST: a row that changes while we read is caught next night ──
    const SO_CH = `\`${C.SO_CHANGED_COLUMN}\``;
    const TR_CH = `\`${C.TRACKING_CHANGED_COLUMN}\``;
    const soMark = dbText((await q<Row[]>(`SELECT MAX(${SO_CH}) m FROM ${SO}`))[0]?.m);
    const [trSchema, trTable] = parts(env.d2cRepunch.sources.tracking);
    // Without an index a "changed since" read would scan the whole courier table (45 GB): then keep the 45-day rule.
    const trIndexed = Number((await q<Row[]>(
      `SELECT COUNT(*) n FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? AND column_name = ? AND seq_in_index = 1`,
      [trSchema, trTable, C.TRACKING_CHANGED_COLUMN]))[0]?.n ?? 0) > 0;
    const trMark = trIndexed ? dbText((await q<Row[]>(`SELECT MAX(${TR_CH}) m FROM ${TR}`))[0]?.m) : null;
    // Covering = the same index has the display code right after last_updated (asked of Kunal 18 Dec).
    const trCovering = trIndexed && Number((await q<Row[]>(
      `SELECT COUNT(*) n FROM information_schema.statistics a JOIN information_schema.statistics b
          ON b.table_schema = a.table_schema AND b.table_name = a.table_name AND b.index_name = a.index_name
        WHERE a.table_schema = ? AND a.table_name = ? AND a.column_name = ? AND a.seq_in_index = 1 AND b.column_name = ? AND b.seq_in_index = 2`,
      [trSchema, trTable, C.TRACKING_CHANGED_COLUMN, C.TRACKING_CODE_COLUMN]))[0]?.n ?? 0) > 0;
    r.trackingIndex = trCovering ? 'covering' : trIndexed ? 'plain' : 'none';
    lap('marks');

    // ── the repunch list: sale-order export UNION courier tracking (the export lost ~36%) ──
    const AGG = `SELECT \`Sale Order Code\` soc, MIN(\`Display Order Code\`) doc, MIN(\`Channel Name\`) channel, MIN(\`Created\`) created, MIN(\`Order Date\`) orderDate,
              MAX(\`Gift Message\`) gift, MAX(\`Voucher Code\`) voucher, MIN(\`Sale Order Status\`) soStatus, MIN(\`Facility\`) facility,
              MIN(\`Shipping Address State\`) state, MIN(\`Shipping Address City\`) city, COUNT(*) items, ROUND(SUM(\`Total Price\`), 2) value
         FROM ${SO}`;
    let raw = await q<Row[]>(`${AGG} WHERE \`Channel Name\` IN (?) AND \`Order Date\` >= ? GROUP BY \`Sale Order Code\``, [targets, since]);
    // Older repunches whose rows changed since the last run (status, cancel, invoice ...): read again, whole sale order.
    if (state.soChangedMark) {
      const known = new Set(raw.map((x) => cleanCode(x.soc)));
      const changed = [...new Set((await q<Row[]>(
        `SELECT DISTINCT \`Sale Order Code\` soc FROM ${SO}
          WHERE ${SO_CH} >= (CAST(? AS DATETIME) - INTERVAL ${C.CHANGED_OVERLAP_HOURS} HOUR) AND \`Channel Name\` IN (?) AND \`Order Date\` >= ?`,
        [state.soChangedMark, targets, env.d2cRepunch.since])).map((x) => cleanCode(x.soc)))].filter((c) => c && !known.has(c));
      for (const b of chunk(changed, C.CHUNK)) {
        raw = raw.concat(await q<Row[]>(`${AGG} WHERE \`Sale Order Code\` IN (?) AND \`Channel Name\` IN (?) GROUP BY \`Sale Order Code\``, [b, targets]));
      }
      r.changedLater = changed.length;
    }
    lap('saleOrders');
    const d2cTracking = await q<Row[]>(
      `SELECT DISTINCT uni_Display_Order_Code doc, uni_Sale_Order_Code soc, uni_Channel_Name channel, uni_Order_Date orderDate, uni_Facility facility,
              uni_Shipping_State state, uni_Shipping_City city
         FROM ${TR} WHERE uni_Channel_Name IN (?) AND uni_Order_Date >= ? AND uni_Display_Order_Code IS NOT NULL AND uni_Sale_Order_Code IS NOT NULL`, [targets, since]);
    lap('trackingRecover');
    const groups = new Map((await q<Row[]>(`SELECT uni_Shipping_Courier courier, courier_group grp, service_type svc FROM ${qualified(env.d2cRepunch.sources.courierGroups)}`))
      .filter((g) => cleanCode(g.courier)).map((g) => [cleanCode(g.courier).toLowerCase(), { grp: s(g.grp, 40), svc: s(g.svc, 40) }]));
    r.courierGroups = groups.size;
    const refundsRaw = await q<Row[]>(
      `SELECT platform_order_number pon, status, refund_type rtype, amount, refunded_at refundedAt, is_chargeback chargeback, source, refund_id refundId
         FROM ${qualified(env.d2cRepunch.sources.refunds)} WHERE platform_order_number IS NOT NULL AND platform_order_number <> ''`);
    r.refunds = refundsRaw.length;
    lap('refundsRead');
    r.repunchesRead = raw.length;

    let newest = state.newestOrderDate ?? null;
    const saleRows: unknown[][] = [];
    const seen = new Set<string>();
    for (const x of raw) {
      const soc = cleanCode(x.soc);
      const doc = cleanCode(x.doc);
      if (!soc || !doc) continue;
      seen.add(soc);
      const re = splitReasonEmail(s(x.gift, 2000), s(x.voucher, 2000));
      if (re.reason) r.reasons++;
      if (re.email) r.requesters++;
      if (re.wasInverted) r.invertedFixed++;
      const od = toDbDate(x.orderDate);
      if (od && (!newest || od > newest)) newest = od;
      saleRows.push([soc, doc, s(x.channel, 40), toDbDate(x.created) ?? od, od, re.reason?.slice(0, 60) ?? null, re.email?.slice(0, 150) ?? null,
        s(x.soStatus, 40), s(x.facility, 60), s(x.state, 80), s(x.city, 80), suffixOf(soc, doc), n(x.items), n(x.value), re.wasInverted ? 1 : 0,
        re.source, s(x.gift, 500), REPUNCH_ORIGIN.SALE_ORDERS]);
    }
    const recoveredRows: unknown[][] = [];
    for (const x of d2cTracking) {
      const soc = cleanCode(x.soc);
      const doc = cleanCode(x.doc);
      if (!soc || !doc || seen.has(soc)) continue;
      seen.add(soc);
      const od = toDbDate(x.orderDate);
      // No reason / requester in tracking; created = the batch-stamped order date (coarser by design).
      recoveredRows.push([soc, doc, s(x.channel, 40), od, od, null, null, null, s(x.facility, 60), s(x.state, 80), s(x.city, 80), suffixOf(soc, doc),
        null, null, 0, REPUNCH_SOURCE.OTHER, null, REPUNCH_ORIGIN.TRACKING]);
    }
    r.recovered = recoveredRows.length;
    if (o.apply) {
      const cols = ORDER_COLS.join(', ');
      // The warehouse columns follow the export; reason / requester / shipments are worked out by reflattenOrders.
      await insertRows((sql, p) => AppDataSource.query(sql, p), `INSERT INTO ${TABLES.D2C_REPUNCH_ORDERS} (${cols}) VALUES ?
        ON DUPLICATE KEY UPDATE ${ORDER_COLS.slice(1).map((c) => `${c} = VALUES(${c})`).join(', ')}`, saleRows);
      // A recovered row never replaces one the export has (or had).
      await insertRows((sql, p) => AppDataSource.query(sql, p), `INSERT IGNORE INTO ${TABLES.D2C_REPUNCH_ORDERS} (${cols}) VALUES ?`, recoveredRows);
      r.ordersWritten = saleRows.length + recoveredRows.length;
    }
    lap('ordersWrite');

    // ── courier rows: this run's repunches + every repunch whose courier rows changed since the last run (any age; needs
    //    the index), else every repunch still moving (last 45 days) ──
    const fresh = new Set([...saleRows, ...recoveredRows].map((x) => x[1] as string));
    const trackingSince = state.trackingChangedMark ?? isoToDbText(state.lastRunAt);
    if (trIndexed && trackingSince) {
      r.trackingBy = 'changed';
      const changedDocs = [...new Set((await q<Row[]>(
        `SELECT DISTINCT uni_Display_Order_Code doc FROM ${TR}
          WHERE ${TR_CH} >= (CAST(? AS DATETIME) - INTERVAL ${C.CHANGED_OVERLAP_HOURS} HOUR) AND uni_Display_Order_Code IS NOT NULL`,
        [trackingSince])).map((x) => cleanCode(x.doc)))].filter(Boolean);
      // Only codes we hold a repunch for (the table changes for every order of every channel).
      for (const b of chunk(changedDocs, C.CHUNK)) {
        (await AppDataSource.query<{ doc: string }[]>(
          `SELECT DISTINCT display_order_code doc FROM ${TABLES.D2C_REPUNCH_ORDERS} WHERE display_order_code IN (?)`, [b])).forEach((m) => fresh.add(m.doc));
      }
    } else {
      const moving = await AppDataSource.query<{ doc: string }[]>(
        `SELECT DISTINCT display_order_code doc FROM ${TABLES.D2C_REPUNCH_ORDERS} WHERE created_at >= ?`, [new Date(Date.now() - C.TRACKING_REFRESH_DAYS * DAY_MS)]);
      moving.forEach((m) => fresh.add(m.doc));
    }
    lap('trackingPick');
    if (r.trackingIndex === 'plain') {
      log.warn(LOG_SOURCE.APP, '[d2c-repunch-copy] courier "changed since" read opens every changed row of the big table', {
        fix: `ask the warehouse owner for the index (${C.TRACKING_CHANGED_COLUMN}, ${C.TRACKING_CODE_COLUMN}) on ${env.d2cRepunch.sources.tracking}`, ms: r.steps.trackingPick,
      });
    }
    const docs = [...fresh].sort();
    r.trackingCodes = docs.length;
    const unmapped = new Set<string>();
    for (const [i, batch] of chunk(docs, C.CHUNK).entries()) {
      const rows = await q<Row[]>(
        `SELECT awb_number, uni_Display_Order_Code doc, uni_Sale_Order_Code soc, uni_Channel_Name channel, uni_brand_name brand, uni_Shipping_Provider provider,
                uni_Shipping_Courier courier, cp_courier_name cpCourier, courier_final_status finalStatus, uni_Shipping_Courier_Status courierStatus,
                uni_Shipping_Package_Status packageStatus, uni_Sale_Order_Status soStatus, uni_Order_Date orderDate, uni_Dispatch_Date dispatchDate,
                uni_Delivery_Time deliveryTime, uni_Return_Date returnDate, cp_delivered_datetime cpDelivered, cp_rto_initiated_datetime cpRto,
                cp_first_attempt_datetime cpFirst, cp_ndr_attempts ndrAttempts, cp_ndr_reason ndrReason, uni_Cancellation_Reason cancelReason,
                uni_Return_Reason returnReason, uni_Facility facility, uni_Shipping_City city, uni_Shipping_State state, uni_Shipping_Pincode pincode
           FROM ${TR} WHERE uni_Display_Order_Code IN (?)`, [batch]);
      const values = rows.filter((x) => cleanCode(x.doc) && cleanCode(x.soc)).map((x) => {
        const courier = cleanCode(x.courier).toLowerCase();
        const g = groups.get(courier);
        if (courier && !g) unmapped.add(cleanCode(x.courier));
        return [s(x.awb_number, 60), cleanCode(x.doc), cleanCode(x.soc), s(x.channel, 40), s(x.brand, 40), s(x.provider, 80), s(x.courier, 80), s(x.cpCourier, 80),
          s(x.finalStatus, 60), s(x.courierStatus, 60), s(x.packageStatus, 40), s(x.soStatus, 40), toDbDate(x.orderDate), toDbDate(x.dispatchDate),
          toDbDate(x.deliveryTime), toDbDate(x.returnDate), toDbDate(x.cpDelivered), toDbDate(x.cpRto), toDbDate(x.cpFirst), n(x.ndrAttempts), s(x.ndrReason, 200),
          s(x.cancelReason, 200), s(x.returnReason, 200), s(x.facility, 60), s(x.city, 80), s(x.state, 80), s(x.pincode, 12), isTargetChannel(x.channel) ? 1 : 0,
          g?.grp ?? C.UNMAPPED_GROUP, g?.svc ?? null];
      });
      r.trackingRows += values.length;
      if (o.apply) {
        await AppDataSource.transaction(async (m) => {
          const mq = (sql: string, p?: unknown[]) => m.query(sql, p);
          await mq(`DELETE FROM ${TABLES.D2C_REPUNCH_TRACKING} WHERE display_order_code IN (?)`, [batch]);
          await insertRows(mq, `INSERT INTO ${TABLES.D2C_REPUNCH_TRACKING} (${TRACK_COLS.join(', ')}) VALUES ?`, values);
        });
        r.flattened += await reflattenOrders(batch);
      }
      if ((i + 1) % 20 === 0) say(`[d2c-repunch-copy] courier rows: ${Math.min((i + 1) * C.CHUNK, docs.length)} / ${docs.length} display codes`);
    }
    r.unmappedCouriers = [...unmapped].sort().slice(0, 20);
    lap('courierRows');

    // ── refunds (one row per key form) + courier groups: replaced whole ──
    const refundRows: unknown[][] = [];
    for (const x of refundsRaw) {
      if (refundBlocks(s(x.status))) r.refundsBlocking++;
      for (const key of refundKeyForms(cleanCode(x.pon))) {
        refundRows.push([key.slice(0, 80), s(x.pon, 80), s(x.status, 30), s(x.rtype, 30), n(x.amount), s(x.refundedAt, 40), s(x.chargeback, 10), s(x.source, 40), s(x.refundId, 80)]);
      }
    }
    r.refundKeys = refundRows.length;
    if (o.apply) {
      await AppDataSource.transaction(async (m) => {
        const mq = (sql: string, p?: unknown[]) => m.query(sql, p);
        await mq(`DELETE FROM ${TABLES.D2C_REPUNCH_REFUNDS}`);
        await insertRows(mq, `INSERT INTO ${TABLES.D2C_REPUNCH_REFUNDS} (lookup_key, platform_order_number, status, refund_type, amount, refunded_at, is_chargeback, source, refund_id) VALUES ?`, refundRows);
        await mq(`DELETE FROM ${TABLES.D2C_REPUNCH_COURIER_GROUPS}`);
        await insertRows(mq, `INSERT INTO ${TABLES.D2C_REPUNCH_COURIER_GROUPS} (courier, courier_group, service_type) VALUES ?`,
          [...groups].map(([courier, g]) => [courier.slice(0, 120), g.grp, g.svc]));
      });
    }

    lap('refundsWrite');
    r.ms = Date.now() - t0;
    // His verify_snapshot checks on what was just written (a failed check = a warning + a note on the pages, the copy stays).
    const health = o.apply ? await checkCopyHealth().catch((e: unknown) => { logError(LOG_SOURCE.APP, '[d2c-repunch-copy] checks could not run', e); return null; }) : null;
    if (health && !health.ok) log.warn(LOG_SOURCE.APP, '[d2c-repunch-copy] checks failed', { failed: health.checks.filter((c) => !c.ok).map((c) => `${c.label}: ${c.detail}`), fix: 'look at the warehouse source tables / the copy rules before trusting the pages' });
    if (o.apply) {
      await saveKey(C.KEY, {
        ...state, lastRunAt: new Date().toISOString(), newestOrderDate: newest, last: r, error: null, health,
        soChangedMark: soMark ?? state.soChangedMark ?? null,
        // No index = no mark: the first run after the index is added starts from lastRunAt.
        trackingChangedMark: trIndexed ? (trMark ?? state.trackingChangedMark ?? null) : null,
      });
    }
    say(`[d2c-repunch-copy] read ${r.repunchesRead} (${r.changedLater} changed later) + recovered ${r.recovered} repunches, courier codes by ${r.trackingBy} (index ${r.trackingIndex}), ${r.trackingRows} courier rows for ${r.trackingCodes} codes, ${r.refunds} refunds -> ${r.refundKeys} keys, ${r.courierGroups} couriers in ${r.ms} ms; steps ${Object.entries(r.steps).map(([k, v]) => `${k} ${Math.round(v / 1000)} s`).join(', ')}`);
    log.info(LOG_SOURCE.APP, '[d2c-repunch-copy] done', { ...r, unmappedCouriers: r.unmappedCouriers.length, steps: JSON.stringify(r.steps) });
    return r;
  } catch (err) {
    logError(LOG_SOURCE.APP, '[d2c-repunch-copy] failed (the pages keep the last good copy)', err, {
      since, fix: 'check our DB login can SELECT the 4 warehouse tables (D2C_REPUNCH_SRC_*) and the d2c_repunch_* tables exist (migration D2cRepunchData)',
    });
    if (o.apply) await saveKey(C.KEY, { ...state, error: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
    throw err;
  } finally {
    await qr.release().catch(() => undefined);
    await src.destroy().catch(() => undefined);
    running = false;
  }
};


/** Due = switch on, 03:00-07:00 IST, not done this IST day. The day is marked first (no re-run loop after a crash). */
export const runCopyIfDue = async (now = new Date()): Promise<CopyReport | null> => {
  if (!env.d2cRepunch.copyEnabled || running) return null;
  const c = istClock(now);
  if (c.minutes < C.START_IST.HOUR * 60 + C.START_IST.MINUTE || c.minutes >= C.END_HOUR_IST * 60) return null;
  const prev = await readKey<CopyState>(C.KEY);
  if (prev.lastDay === c.date) return null;
  await saveKey(C.KEY, { ...prev, lastDay: c.date });
  return runD2cRepunchCopy({ apply: true });
};

let timer: NodeJS.Timeout | null = null;
export const startD2cRepunchCopyTimer = () => {
  if (timer) return;
  const tick = () => void runCopyIfDue().catch((err: unknown) => logError(LOG_SOURCE.APP, '[d2c-repunch-copy] night check failed', err));
  timer = setInterval(tick, C.CHECK_MS);
  timer.unref();
};
