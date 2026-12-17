import { AppDataSource } from '../../config/data-source';
import {
  COMMON_SKU_ACTIVITY, ERROR_CODES, MASTER_LOG_ACTION, MASTER_LOG_SOURCE, MASTER_LOG_TYPE, SKU_LIFECYCLE, SKU_SHARED_FIELDS,
  SKU_SHARED_FIELDS_CHECK_MS, SkuLifecycle, TABLES,
} from '../../constants';
import { appError } from '../../utils/AppError';
import { csvCell } from '../../utils/csv';
import { logMasterChanges } from './master-log';

/*
 * Shared SKU fields (owner, 2026-12-17) on common_skus: category / subcategory (Pre-FG owns them; read-only here) and
 * lifecycle_status (continue / discontinued: either app sets it; a LABEL only: a discontinued SKU stays active, nothing
 * is blocked). Prod gets the columns from erp-common-db/14_add_sku_fields.cjs, possibly after this code is deployed:
 * until then every read answers "no values" and the lifecycle change answers 409 (never a broken query).
 */

let ready: { at: number; ok: boolean } | null = null;

/** Do common_skus' shared columns exist here yet (kept SKU_SHARED_FIELDS_CHECK_MS)? */
export const sharedFieldsReady = async (): Promise<boolean> => {
  if (ready && Date.now() - ready.at < SKU_SHARED_FIELDS_CHECK_MS) return ready.ok;
  const rows = await AppDataSource.query<{ c: string }[]>(
    `SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [TABLES.COMMON_SKUS],
  );
  const have = new Set(rows.map((r) => r.c.toLowerCase()));
  ready = { at: Date.now(), ok: SKU_SHARED_FIELDS.every((f) => have.has(f)) };
  return ready.ok;
};
/** Tests: forget the cached answer. */
export const forgetSharedFieldsReady = (): void => {
  ready = null;
};

export interface SharedFields { category: string | null; subcategory: string | null; lifecycleStatus: SkuLifecycle }

/** common_sku_id -> Uniware's brand as the shared list keeps it (uniware_brand; the tools use the code's brand). */
export const uniwareBrandById = async (): Promise<Map<number, string | null>> => {
  const rows = await AppDataSource.query<{ id: string | number; uniware_brand: string | null }[]>(`SELECT id, uniware_brand FROM ${TABLES.COMMON_SKUS}`);
  return new Map(rows.map((r) => [Number(r.id), r.uniware_brand]));
};

/** common_sku_id -> its shared fields (empty map until the columns exist). */
export const sharedFieldsById = async (): Promise<Map<number, SharedFields>> => {
  if (!(await sharedFieldsReady())) return new Map();
  const rows = await AppDataSource.query<{ id: string | number; category: string | null; subcategory: string | null; lifecycle_status: string }[]>(
    `SELECT id, category, subcategory, lifecycle_status FROM ${TABLES.COMMON_SKUS}`,
  );
  return new Map(rows.map((r) => [Number(r.id), {
    category: r.category, subcategory: r.subcategory,
    lifecycleStatus: r.lifecycle_status === SKU_LIFECYCLE.DISCONTINUED ? SKU_LIFECYCLE.DISCONTINUED : SKU_LIFECYCLE.CONTINUE,
  }]));
};

/** PEP codes (lower case) whose shared status is discontinued (empty until the columns exist). */
export const discontinuedCodes = async (): Promise<Set<string>> => {
  if (!(await sharedFieldsReady())) return new Set();
  const rows = await AppDataSource.query<{ c: string }[]>(
    `SELECT s.pep_code c FROM ${TABLES.MASTER_SKUS} s JOIN ${TABLES.COMMON_SKUS} k ON k.id = s.common_sku_id WHERE k.lifecycle_status = ?`, [SKU_LIFECYCLE.DISCONTINUED],
  );
  return new Set(rows.map((r) => r.c.toLowerCase()));
};

const STATUSES: readonly string[] = Object.values(SKU_LIFECYCLE);

/**
 * POST /masters/pep-skus/:id/lifecycle { status } (id = master_skus.id): the shared lifecycle_status of its SKU, one
 * history_details_skus row (source postfg) and one Masters history row (who). Unchanged = nothing written.
 */
export const setLifecycle = async (rawId: unknown, body: unknown, by: { id: number | null }) => {
  const raw = (body as { status?: unknown } | null)?.status;
  const status = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!STATUSES.includes(status)) throw appError(ERROR_CODES.FIELD_NOT_ONE_OF, 'status', STATUSES.join(', '));
  const id = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : '';
  if (!/^\d+$/.test(id)) throw appError(ERROR_CODES.MASTER_ROW_NOT_FOUND, MASTER_LOG_TYPE.PEP_SKU, id);
  if (!(await sharedFieldsReady())) throw appError(ERROR_CODES.SKU_SHARED_FIELDS_NOT_READY);
  return AppDataSource.transaction(async (m) => {
    const [sku] = await m.query<{ pep_code: string; common_sku_id: string | number | null }[]>(
      `SELECT pep_code, common_sku_id FROM ${TABLES.MASTER_SKUS} WHERE id = ? FOR UPDATE`, [id],
    );
    if (!sku) throw appError(ERROR_CODES.MASTER_ROW_NOT_FOUND, MASTER_LOG_TYPE.PEP_SKU, id);
    if (sku.common_sku_id === null) throw appError(ERROR_CODES.SKU_NOT_LINKED, sku.pep_code);
    const cid = Number(sku.common_sku_id);
    const [cur] = await m.query<{ lifecycle_status: string }[]>(`SELECT lifecycle_status FROM ${TABLES.COMMON_SKUS} WHERE id = ? FOR UPDATE`, [cid]);
    const old = cur?.lifecycle_status ?? SKU_LIFECYCLE.CONTINUE;
    if (old === status) return { pepCode: sku.pep_code, lifecycleStatus: status, changed: false };
    await m.query(`UPDATE ${TABLES.COMMON_SKUS} SET lifecycle_status = ? WHERE id = ?`, [status, cid]);
    await m.query(
      `INSERT INTO ${TABLES.HISTORY_DETAILS_SKUS} (sku_code, common_sku_id, happened_at, source, run_id, target, action, field, old_value, new_value)
       VALUES (?, ?, ?, ?, NULL, ?, ?, 'lifecycle_status', ?, ?)`,
      [sku.pep_code, cid, new Date(), COMMON_SKU_ACTIVITY.SOURCE.POSTFG, COMMON_SKU_ACTIVITY.TARGET.SHARED, COMMON_SKU_ACTIVITY.ACTION.CHANGED, old, status],
    );
    await logMasterChanges(m, [{
      type: MASTER_LOG_TYPE.PEP_SKU, recordId: id, rowKey: sku.pep_code, action: MASTER_LOG_ACTION.FIELD_CHANGED, field: 'lifecycleStatus', oldValue: old, newValue: status,
    }], by, MASTER_LOG_SOURCE.SCREEN);
    return { pepCode: sku.pep_code, lifecycleStatus: status, changed: true };
  });
};

// ---- discontinued SKUs on channel POs ---------------------------------------------------------------------------------

export interface DiscontinuedRow {
  pepCode: string; productName: string | null; brand: string | null; category: string | null; subcategory: string | null;
  pos: number; channels: number; orderedUnits: number; orderedValue: number; dispatchedUnits: number; openUnits: number; lastPoDate: string | null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayOf = (v: unknown, field: string): string | null => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return null;
  if (!DAY.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) throw appError(ERROR_CODES.FIELD_BAD_FORMAT, field, 'YYYY-MM-DD');
  return s;
};

/**
 * GET /masters/pep-skus/discontinued-orders?from=&to= (PO date, both optional): per discontinued SKU, its channel POs
 * (D2C transfers and cancelled POs left out): POs, channels, units ordered (the updated qty when there is one), value,
 * dispatched, still open. Empty until the shared columns exist.
 */
export const discontinuedOrders = async (query: Record<string, unknown>): Promise<{ from: string | null; to: string | null; rows: DiscontinuedRow[] }> => {
  const from = dayOf(query.from, 'from');
  const to = dayOf(query.to, 'to');
  if (!(await sharedFieldsReady())) return { from, to, rows: [] };
  const where = [`c.lifecycle_status = '${SKU_LIFECYCLE.DISCONTINUED}'`, 'p.transferCode IS NULL', "COALESCE(p.statusPlanning, '') NOT LIKE 'Cancelled%'"];
  const params: unknown[] = [];
  if (from) { where.push('p.poDate >= ?'); params.push(from); }
  if (to) { where.push('p.poDate <= ?'); params.push(to); }
  const rows = await AppDataSource.query<Record<string, unknown>[]>(
    `SELECT s.pep_code, s.product_name, s.brand_name, c.category, c.subcategory,
            COUNT(DISTINCT p.uid) pos, COUNT(DISTINCT p.channel) channels,
            SUM(COALESCE(d.updatedQty, d.qty, 0)) ordered_units, SUM(COALESCE(d.updatedPoValue, d.poValue, 0)) ordered_value,
            SUM(COALESCE(d.dispatchedQty, 0)) dispatched_units,
            SUM(GREATEST(COALESCE(d.updatedQty, d.qty, 0) - COALESCE(d.dispatchedQty, 0), 0)) open_units, MAX(p.poDate) last_po_date
       FROM ${TABLES.DETAILS_PURCHASE_ORDERS} d
       JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = d.shipmentOrderId
       JOIN ${TABLES.MASTER_SKUS} s ON s.pep_code = d.skuCode
       JOIN ${TABLES.COMMON_SKUS} c ON c.id = s.common_sku_id
      WHERE ${where.join(' AND ')}
      GROUP BY s.pep_code, s.product_name, s.brand_name, c.category, c.subcategory
      ORDER BY open_units DESC, ordered_units DESC, s.pep_code`, params,
  );
  const n = (v: unknown) => Number(v ?? 0);
  const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'string' ? v.slice(0, 10) : null);
  return {
    from, to,
    rows: rows.map((r) => ({
      pepCode: String(r.pep_code), productName: (r.product_name as string | null) ?? null, brand: (r.brand_name as string | null) ?? null,
      category: (r.category as string | null) ?? null, subcategory: (r.subcategory as string | null) ?? null,
      pos: n(r.pos), channels: n(r.channels), orderedUnits: n(r.ordered_units), orderedValue: Math.round(n(r.ordered_value) * 100) / 100,
      dispatchedUnits: n(r.dispatched_units), openUnits: n(r.open_units), lastPoDate: day(r.last_po_date),
    })),
  };
};

const CSV_HEAD = ['PEP code', 'Product', 'Brand', 'Category', 'Subcategory', 'POs', 'Channels', 'Units ordered', 'Value ordered', 'Units dispatched', 'Units open', 'Last PO date'];
export const discontinuedCsv = (rows: DiscontinuedRow[]): string =>
  [CSV_HEAD, ...rows.map((r) => [r.pepCode, r.productName, r.brand, r.category, r.subcategory, r.pos, r.channels, r.orderedUnits, r.orderedValue, r.dispatchedUnits, r.openUnits, r.lastPoDate])]
    .map((r) => r.map((v) => csvCell(v === null || v === undefined ? '' : String(v))).join(',')).join('\r\n') + '\r\n';
