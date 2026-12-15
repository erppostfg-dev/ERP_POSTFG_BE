import { AppDataSource } from '../../config/data-source';
import { cached } from '../cache/cache.service';
import { CACHE_NS } from '../../constants/cache';
import {
  ANALYTICS_LIST_LIMITS,
  BULK_ORDER_STATUS,
  IST_OFFSET_MS,
  PO_ACTIVE_STATUS,
  PoGroup,
  TABLES,
  UNIWARE_CREATE_STATUS,
  UNIWARE_HOW,
  UNIWARE_HOWS,
  UniwareHow,
} from '../../constants';
import { TRANSFER_OK } from '../po-overview/po-overview.queries';
import { cacheSecondsFor } from './po-received';

/*
 * Operations Analytics, tabs 2 + 3 (2026-12-15, user): the PO list (screen + Excel, with how each PO reached Uniware)
 * and what was made from Bulk Orders. Read only, shared cache per filter set (cacheSecondsFor: 60 s, past periods 1 h).
 */

type Raw = Record<string, unknown>;
/** A DB value as text (strings / numbers / dates as given, anything else empty). */
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : v instanceof Date ? v.toISOString() : '');
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};
const str = (v: unknown): string | null => (v == null || v === '' ? null : text(v));
const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (v: unknown): string | null => {
  if (v == null) return null;
  if (v instanceof Date) return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  return text(v).slice(0, 10);
};
/** A stored UTC time as IST text 'yyyy-mm-dd hh:mm'. */
const istTime = (v: unknown): string | null => {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(`${text(v).replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
};
const inList = (where: string[], params: unknown[], sql: string, values: readonly string[]) => {
  if (!values.length) return;
  where.push(`${sql} IN (${values.map(() => '?').join(', ')})`);
  params.push(...values);
};

// ---- PO list ------------------------------------------------------------------------------------------------------

export interface PoListFilters {
  from: string; to: string; poGroup: PoGroup[]; channel: string[]; how: UniwareHow[]; lines: boolean;
  /** Counts per way only (rows left empty): the Overview card. */
  summary: boolean;
}
export interface PoListRow {
  uid: number; poNumber: string | null; poDate: string | null; channel: string | null; poGroup: string; saleOrderCode: string | null;
  how: UniwareHow; createdAt: string | null; createdBy: string | null; downloadedAt: string | null; downloadedBy: string | null;
  uploadedAt: string | null; uploadedBy: string | null; statusWarehouse: string | null; statusLogistics: string | null;
  lines: number; qty: number; poValue: number; gmv: number;
}
export interface PoListLine {
  uid: number; poNumber: string | null; poDate: string | null; channel: string | null; saleOrderCode: string | null;
  skuCode: string | null; skuName: string | null; brand: string | null; qty: number; poValue: number; gmv: number; dispatchedQty: number;
}
export interface HowCount { how: UniwareHow; pos: number; qty: number; poValue: number; gmv: number }
export interface PoListAnswer {
  rows: PoListRow[]; truncated: boolean; lines: PoListLine[] | null; linesTruncated: boolean;
  /** Same filters except `how`: POs per way into Uniware (the Overview card + the chips). */
  byHow: HowCount[];
}

/* Per PO, by index (po_uploads.po_uid / uniware_creates.po_uid): a GROUP BY over the whole upload table took ~3 s on dev. */
const UPQ = (col: string) => `(SELECT MAX(u.${col}) FROM ${TABLES.PO_UPLOADS} u WHERE u.po_uid = po.uid)`;
const UC_AT = `(SELECT MAX(c.finished_at) FROM ${TABLES.UNIWARE_CREATES} c WHERE c.po_uid = po.uid AND c.status = '${UNIWARE_CREATE_STATUS.CREATED}')`;
const UC_BY = `(SELECT MAX(c.requested_by) FROM ${TABLES.UNIWARE_CREATES} c WHERE c.po_uid = po.uid AND c.status = '${UNIWARE_CREATE_STATUS.CREATED}')`;
const EMAIL = (idSql: string) => `(SELECT x.email FROM ${TABLES.USERS} x WHERE x.id = ${idSql})`;
const HOW_SQL = `(CASE WHEN po.importedFrom IS NOT NULL THEN '${UNIWARE_HOW.OUTSIDE}'
  WHEN po.transferCode IS NOT NULL THEN '${UNIWARE_HOW.D2C}'
  WHEN ${UC_AT} IS NOT NULL THEN '${UNIWARE_HOW.CREATED}'
  WHEN ${UPQ('uniware_uploaded_at')} IS NOT NULL THEN '${UNIWARE_HOW.UPLOADED}'
  ELSE '${UNIWARE_HOW.WAITING}' END)`;

const poWhere = (f: PoListFilters) => {
  const params: unknown[] = [f.from, f.to, PO_ACTIVE_STATUS.INACTIVE];
  const where = ['po.poDate BETWEEN ? AND ?', '(po.statusActive IS NULL OR po.statusActive <> ?)', TRANSFER_OK('po')];
  inList(where, params, 'po.poGroup', f.poGroup);
  inList(where, params, 'po.channel', f.channel);
  return { where: `WHERE ${where.join(' AND ')}`, params };
};

/** Line ids in chunks (index on shipmentOrderId): sums per PO and the Lines sheet without joining the whole period. */
const CHUNK = 2000;
const chunks = <T,>(a: T[]): T[][] => Array.from({ length: Math.ceil(a.length / CHUNK) }, (_, i) => a.slice(i * CHUNK, (i + 1) * CHUNK));

type PoHead = Omit<PoListRow, 'lines' | 'qty' | 'poValue' | 'gmv'>;

/** Every PO of the period with how it reached Uniware and its sums (no `how` filter: byHow counts them all). */
const loadPoRows = async (f: PoListFilters): Promise<PoListRow[]> => {
  const w = poWhere(f);
  const raw = await AppDataSource.query<Raw[]>(
    `SELECT po.uid AS uid, po.poNumber AS poNumber, po.poDate AS poDate, po.channel AS channel, po.poGroup AS poGroup,
       po.orderNo1 AS saleOrderCode, ${HOW_SQL} AS how, ${UC_AT} AS createdAt, ${EMAIL(UC_BY)} AS createdBy,
       ${UPQ('csv_downloaded_at')} AS downloadedAt, ${EMAIL(UPQ('csv_downloaded_by'))} AS downloadedBy,
       ${UPQ('uniware_uploaded_at')} AS uploadedAt, ${EMAIL(UPQ('uniware_uploaded_by'))} AS uploadedBy,
       po.statusWarehouse AS statusWarehouse, po.statusLogistics AS statusLogistics
     FROM ${TABLES.MASTER_PURCHASE_ORDERS} po
     ${w.where}
     ORDER BY po.poDate DESC, po.uid DESC`, w.params,
  );
  const heads: PoHead[] = raw.map((r) => ({
    uid: num(r.uid), poNumber: str(r.poNumber), poDate: dayOf(r.poDate), channel: str(r.channel), poGroup: text(r.poGroup),
    saleOrderCode: str(r.saleOrderCode),
    how: (UNIWARE_HOWS as readonly string[]).includes(text(r.how)) ? (r.how as UniwareHow) : UNIWARE_HOW.WAITING,
    createdAt: istTime(r.createdAt), createdBy: str(r.createdBy), downloadedAt: istTime(r.downloadedAt), downloadedBy: str(r.downloadedBy),
    uploadedAt: istTime(r.uploadedAt), uploadedBy: str(r.uploadedBy), statusWarehouse: str(r.statusWarehouse), statusLogistics: str(r.statusLogistics),
  }));
  const sums = new Map<number, { lines: number; qty: number; poValue: number; gmv: number }>();
  for (const ids of chunks(heads.map((h) => h.uid))) {
    const rows = await AppDataSource.query<Raw[]>(
      `SELECT shipmentOrderId AS uid, COUNT(*) AS n, COALESCE(SUM(qty), 0) AS qty, COALESCE(SUM(poValue), 0) AS poValue, COALESCE(SUM(gmv), 0) AS gmv
       FROM ${TABLES.DETAILS_PURCHASE_ORDERS} WHERE shipmentOrderId IN (${ids.map(() => '?').join(', ')}) GROUP BY shipmentOrderId`, ids,
    );
    for (const r of rows) sums.set(num(r.uid), { lines: num(r.n), qty: num(r.qty), poValue: num(r.poValue), gmv: num(r.gmv) });
  }
  return heads.map((h) => ({ ...h, ...(sums.get(h.uid) ?? { lines: 0, qty: 0, poValue: 0, gmv: 0 }) }));
};

const poRowsCached = (f: PoListFilters) =>
  cached(CACHE_NS.ANALYTICS, `po-list:${JSON.stringify({ ...f, how: [], lines: false, summary: false })}`, () => loadPoRows(f), cacheSecondsFor(f.to));

const loadLines = async (rows: PoListRow[]): Promise<{ lines: PoListLine[]; truncated: boolean }> => {
  const byUid = new Map(rows.map((r) => [r.uid, r]));
  const out: PoListLine[] = [];
  for (const ids of chunks(rows.map((r) => r.uid))) {
    if (out.length > ANALYTICS_LIST_LIMITS.MAX_LINES) break;
    const lr = await AppDataSource.query<Raw[]>(
      `SELECT shipmentOrderId AS uid, skuCode, skuName, brandName, qty, poValue, gmv, dispatchedQty FROM ${TABLES.DETAILS_PURCHASE_ORDERS}
       WHERE shipmentOrderId IN (${ids.map(() => '?').join(', ')}) ORDER BY shipmentOrderId DESC, id`, ids,
    );
    for (const r of lr) {
      const po = byUid.get(num(r.uid));
      out.push({
        uid: num(r.uid), poNumber: po?.poNumber ?? null, poDate: po?.poDate ?? null, channel: po?.channel ?? null, saleOrderCode: po?.saleOrderCode ?? null,
        skuCode: str(r.skuCode), skuName: str(r.skuName), brand: str(r.brandName), qty: num(r.qty), poValue: num(r.poValue), gmv: num(r.gmv),
        dispatchedQty: num(r.dispatchedQty),
      });
    }
  }
  return { lines: out.slice(0, ANALYTICS_LIST_LIMITS.MAX_LINES), truncated: out.length > ANALYTICS_LIST_LIMITS.MAX_LINES };
};

/** The list (cached per filter set, without lines); lines=1 reads the lines of the listed POs fresh (Excel only). */
export const poList = async (f: PoListFilters): Promise<PoListAnswer> => {
  const all = await poRowsCached(f);
  const byHow: HowCount[] = UNIWARE_HOWS.map((how) => {
    const rs = all.filter((r) => r.how === how);
    return { how, pos: rs.length, qty: rs.reduce((s, r) => s + r.qty, 0), poValue: num(rs.reduce((s, r) => s + r.poValue, 0)), gmv: num(rs.reduce((s, r) => s + r.gmv, 0)) };
  });
  const matched = f.how.length ? all.filter((r) => f.how.includes(r.how)) : all;
  const rows = f.summary ? [] : matched.slice(0, ANALYTICS_LIST_LIMITS.MAX_POS);
  const l = f.lines ? await loadLines(rows) : null;
  return { rows, truncated: matched.length > ANALYTICS_LIST_LIMITS.MAX_POS, lines: l?.lines ?? null, linesTruncated: l?.truncated ?? false, byHow };
};

// ---- Bulk orders --------------------------------------------------------------------------------------------------

export interface BulkFilters { from: string; to: string; type: string[]; id: number | null; lines: boolean }
export interface BulkTypeRow {
  type: string; orders: number; byStatus: Record<string, number>; withSaleOrder: number; units: number; value: number; mrp: number;
}
export interface BulkOrderRow {
  id: number; poNumber: string; type: string; status: string; orderedBy: string; institution: string | null; brand: string | null;
  city: string | null; createdAt: string | null; decidedAt: string | null; processedAt: string | null; dispatchedAt: string | null;
  deliveredAt: string | null; lines: number; units: number; mrp: number; value: number; saleOrderCode: string | null; saleOrders: number;
}
export interface BulkLine { orderId: number; poNumber: string; lineNo: number; pepCode: string; productName: string | null; mrp: number; requestedQty: number; qty: number; unitPrice: number; lineTotal: number }
export interface BulkAnswer {
  totals: { orders: number; approved: number; closed: number; withSaleOrder: number; units: number; value: number };
  byType: BulkTypeRow[]; orders: BulkOrderRow[]; truncated: boolean; lines: BulkLine[] | null;
}

/** IST day -> stored UTC time: 'from' 00:00 IST and the day after 'to'. */
const utcStart = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

const APPROVED_LIKE: readonly string[] = [BULK_ORDER_STATUS.APPROVED, BULK_ORDER_STATUS.SUBMITTED, BULK_ORDER_STATUS.PROCESSING, BULK_ORDER_STATUS.DISPATCHED, BULK_ORDER_STATUS.DELIVERED];
const CLOSED: readonly string[] = [BULK_ORDER_STATUS.REJECTED, BULK_ORDER_STATUS.CANCELLED];

const loadBulk = async (f: BulkFilters): Promise<BulkAnswer> => {
  // the date the order was placed (user default 2026-12-15); drafts are not orders yet
  const params: unknown[] = [utcStart(f.from), utcStart(nextDay(f.to)), BULK_ORDER_STATUS.DRAFT];
  const where = ['o.created_at >= ?', 'o.created_at < ?', 'o.status <> ?'];
  inList(where, params, 'o.order_type', f.type);
  if (f.id !== null) { where.push('o.id = ?'); params.push(f.id); }
  const raw = await AppDataSource.query<Raw[]>(
    `SELECT o.id, o.po_number, o.order_type, o.status, o.ordered_by, o.institution_name, o.brand, o.city, o.created_at, o.decided_at,
       o.processed_at, o.dispatched_at, o.delivered_at, o.line_count, o.total_units, o.total_mrp, o.total_value, o.sale_order_code,
       o.sale_order_count
     FROM ${TABLES.BULK_ORDERS} o WHERE ${where.join(' AND ')}
     ORDER BY o.created_at DESC LIMIT ${ANALYTICS_LIST_LIMITS.MAX_BULK_ORDERS + 1}`, params,
  );
  const orders: BulkOrderRow[] = raw.slice(0, ANALYTICS_LIST_LIMITS.MAX_BULK_ORDERS).map((r) => ({
    id: num(r.id), poNumber: text(r.po_number), type: text(r.order_type), status: text(r.status), orderedBy: text(r.ordered_by),
    institution: str(r.institution_name), brand: str(r.brand), city: str(r.city), createdAt: istTime(r.created_at),
    decidedAt: istTime(r.decided_at), processedAt: istTime(r.processed_at), dispatchedAt: istTime(r.dispatched_at),
    deliveredAt: istTime(r.delivered_at), lines: num(r.line_count), units: num(r.total_units), mrp: num(r.total_mrp),
    value: num(r.total_value), saleOrderCode: str(r.sale_order_code), saleOrders: num(r.sale_order_count),
  }));
  const madeSo = (o: BulkOrderRow) => o.saleOrderCode !== null || o.saleOrders > 0;
  const types = [...new Set(orders.map((o) => o.type))].sort();
  const byType: BulkTypeRow[] = types.map((type) => {
    const os = orders.filter((o) => o.type === type);
    const byStatus: Record<string, number> = {};
    for (const o of os) byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
    return {
      type, orders: os.length, byStatus, withSaleOrder: os.filter(madeSo).length,
      units: os.reduce((s, o) => s + o.units, 0), value: num(os.reduce((s, o) => s + o.value, 0)), mrp: num(os.reduce((s, o) => s + o.mrp, 0)),
    };
  });
  const totals = {
    orders: orders.length,
    approved: orders.filter((o) => APPROVED_LIKE.includes(o.status)).length,
    closed: orders.filter((o) => CLOSED.includes(o.status)).length,
    withSaleOrder: orders.filter(madeSo).length,
    units: orders.reduce((s, o) => s + o.units, 0),
    value: num(orders.reduce((s, o) => s + o.value, 0)),
  };
  let lines: BulkLine[] | null = null;
  if (f.lines && orders.length) {
    const ids = orders.map((o) => o.id);
    const byId = new Map(orders.map((o) => [o.id, o.poNumber]));
    const lr = await AppDataSource.query<Raw[]>(
      `SELECT order_id, line_no, pep_code, product_name, mrp, requested_qty, qty, unit_price, line_total FROM ${TABLES.BULK_ORDER_LINES}
       WHERE order_id IN (${ids.map(() => '?').join(', ')}) ORDER BY order_id DESC, line_no`, ids,
    );
    lines = lr.map((r) => ({
      orderId: num(r.order_id), poNumber: byId.get(num(r.order_id)) ?? '', lineNo: num(r.line_no), pepCode: text(r.pep_code),
      productName: str(r.product_name), mrp: num(r.mrp), requestedQty: num(r.requested_qty), qty: num(r.qty),
      unitPrice: num(r.unit_price), lineTotal: num(r.line_total),
    }));
  }
  return { totals, byType, orders, truncated: raw.length > ANALYTICS_LIST_LIMITS.MAX_BULK_ORDERS, lines };
};

export const bulkSummary = (f: BulkFilters): Promise<BulkAnswer> =>
  cached(CACHE_NS.ANALYTICS, `bulk:${JSON.stringify(f)}`, () => loadBulk(f), cacheSecondsFor(f.to));
