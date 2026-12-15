import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { COMMON_SKU_ACTIVITY, MASTER_LOG_ACTION, MASTER_LOG_SOURCE, MASTER_LOG_TYPE, TABLES, UNIWARE_SKU_SYNC } from '../../constants';
import { getItemDto, type UniwareApi, type UniwareItemDto } from '../intransit/sources/uniware';
import { updateMany } from '../intransit/masters-db';
import { logMasterChanges, MasterLogEntry } from '../masters/master-log';
import { writeActivity } from './activity';
import { forgetMasters } from '../masters/masters.cache';
import type { FieldChange, ReportList, SyncPlan } from './plan';

/*
 * Item details step of the Uniware SKU sync (2026-12-09, owner: "Uniware owns them"). After an APPLY run:
 *   1. which SKUs: the ones the run added or changed, registry SKUs with no details yet, and REFRESH_PER_RUN of the
 *      oldest (so every SKU is re-read about weekly);
 *   2. catalog/itemType/get for each (CONCURRENCY at a time; one SKU failing is listed, never stops the step);
 *   3. ONE transaction: the full item into common_sku_uniware_details (pep_erp on a linked schema), and master_skus'
 *      length / width / height / weight / shelf life / expiry rule set to Uniware's value when it differs. A blank or
 *      zero Uniware value never clears ours (as in the Item Master step). Changes go to the Masters History.
 * Report mode does not run it (nothing is written in report mode).
 */

const T = TABLES;
/** Rows per INSERT ... ON DUPLICATE KEY UPDATE (44 columns each). */
const UPSERT_ROWS = 200;
const lc = (s: string): string => s.trim().toLowerCase();

export type DetailsFetcher = (codes: string[]) => Promise<{ items: Map<string, UniwareItemDto | null>; failed: { code: string; error: string }[] }>;

/** catalog/itemType/get for each code through one logged-in client; null = Uniware does not know the code. */
export const uniwareDetailsFetcher = (api: UniwareApi): DetailsFetcher => async (codes) => {
  const items = new Map<string, UniwareItemDto | null>();
  const failed: { code: string; error: string }[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: UNIWARE_SKU_SYNC.DETAILS.CONCURRENCY }, async () => {
    while (next < codes.length) {
      const code = codes[next++];
      try {
        items.set(code, await getItemDto(api, code));
      } catch (e) {
        failed.push({ code, error: (e instanceof Error ? e.message : String(e)).slice(0, 200) });
      }
    }
  }));
  return { items, failed };
};

/** master_skus column <- itemTypeDTO field (Uniware units: mm, g, days). */
export const DETAIL_FIELDS: readonly { col: string; field: string; dto: string; text?: boolean }[] = [
  { col: 'length_mm', field: 'lengthMm', dto: 'length' },
  { col: 'width_mm', field: 'widthMm', dto: 'width' },
  { col: 'height_mm', field: 'heightMm', dto: 'height' },
  { col: 'weight_g', field: 'weightG', dto: 'weight' },
  { col: 'shelf_life', field: 'shelfLife', dto: 'shelfLife' },
  { col: 'determine_expiry_from', field: 'determineExpiryFrom', dto: 'determineExpiryFrom', text: true },
];

const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const pos = (v: unknown): number | null => { const n = num(v); return n !== null && n > 0 ? n : null; };
const text = (v: unknown): string | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const t = String(v).trim();
  return t === '' ? null : t;
};
const bool = (v: unknown): number | null => (v === null || v === undefined ? null : v ? 1 : 0);
const json = (v: unknown): string | null => (v === null || v === undefined ? null : JSON.stringify(v));

/** Uniware's value for one master_skus detail column; null = blank (never clears ours). */
export const uniwareValue = (dto: UniwareItemDto, f: (typeof DETAIL_FIELDS)[number]): number | string | null => (f.text ? text(dto[f.dto]) : pos(dto[f.dto]));

const same = (a: unknown, b: number | string): boolean => (typeof b === 'number' ? num(a) !== null && Math.abs(Number(a) - b) < 1e-6 : text(a) === b);

export const DETAIL_COLS = [
  'common_sku_id', 'sku_code', 'uniware_item_id', 'name', 'description', 'brand', 'category_code', 'sku_category', 'type', 'sku_type', 'scan_type',
  'enabled', 'mrp', 'base_price', 'cost_price', 'ean', 'upc', 'isbn', 'scan_identifier', 'hsn_code', 'gst_tax_type_code', 'tax_type_code',
  'length_mm', 'width_mm', 'height_mm', 'weight_g', 'color', 'size', 'shelf_life_days', 'expirable', 'determine_expiry_from',
  'grn_expiry_tolerance', 'dispatch_expiry_tolerance', 'return_expiry_tolerance', 'batch_group_code', 'min_order_size',
  'fragile', 'dangerous_good', 'kit_sku', 'components', 'custom_fields', 'tags', 'item_json', 'fetched_at',
] as const;

/** One common_sku_uniware_details row (DETAIL_COLS order). */
export const detailRow = (commonSkuId: number, code: string, d: UniwareItemDto, at: Date): unknown[] => {
  const cat = (Array.isArray(d.customFieldValues) ? d.customFieldValues : []).find((f: { fieldName?: string }) => f?.fieldName === 'SKU_Category') as { fieldValue?: unknown } | undefined;
  return [
    commonSkuId, text(d.skuCode) ?? code, num(d.id), text(d.name), text(d.description), text(d.brand), text(d.categoryCode), text(cat?.fieldValue),
    text(d.type), text(d.skuType), text(d.scanType), bool(d.enabled), num(d.maxRetailPrice), num(d.basePrice), num(d.costPrice),
    text(d.ean), text(d.upc), text(d.isbn), text(d.scanIdentifier), text(d.hsnCode), text(d.gstTaxTypeCode), text(d.taxTypeCode),
    pos(d.length), pos(d.width), pos(d.height), pos(d.weight), text(d.color), text(d.size),
    pos(d.shelfLife), bool(d.expirable), text(d.determineExpiryFrom),
    num(d.grnExpiryTolerance), num(d.dispatchExpiryTolerance), num(d.returnExpiryTolerance), text(d.batchGroupCode), num(d.minOrderSize),
    bool(d.fragile), bool(d.dangerousGood), bool(d.kitSku),
    json(d.componentItemTypes), json(d.customFieldValues), json(d.tags), JSON.stringify(d), at,
  ];
};

export interface DetailSku { id: string; code: string; values: Record<string, unknown> }

/** master_skus changes: Uniware's value wherever it is given and differs (pure; exported for the unit tests). */
export const planDetailUpdates = (items: Map<string, UniwareItemDto | null>, skus: DetailSku[]) => {
  const byCode = new Map([...items].map(([k, v]) => [lc(k), v]));
  const updates: { id: string; code: string; set: Record<string, unknown>; changes: FieldChange[] }[] = [];
  for (const s of skus) {
    const d = byCode.get(lc(s.code));
    if (!d) continue;
    const set: Record<string, unknown> = {};
    const changes: FieldChange[] = [];
    for (const f of DETAIL_FIELDS) {
      const u = uniwareValue(d, f);
      if (u === null || same(s.values[f.col], u)) continue;
      set[f.col] = u;
      changes.push({ code: s.code, field: f.field, old: s.values[f.col] ?? null, new: u });
    }
    if (changes.length) updates.push({ id: s.id, code: s.code, set, changes });
  }
  return updates;
};

export interface DetailsResult {
  summary: { detailsRead: number; detailsFailed: number; detailsUnknown: number; skusDetailsUpdated: number };
  report: { detailsChanged: ReportList<FieldChange>; detailsFailed: ReportList<{ code: string; error: string }>; detailsUnknown: ReportList<string> };
}

const toList = <V>(all: V[]): ReportList<V> => ({ count: all.length, items: all.slice(0, UNIWARE_SKU_SYNC.REPORT_LIST_MAX) });

/** Codes to read: added / changed by this run, registry SKUs without details, then the oldest REFRESH_PER_RUN. */
const pickCodes = async (m: EntityManager, plan: SyncPlan): Promise<string[]> => {
  const out = new Map<string, string>();
  const put = (c: string) => { if (!out.has(lc(c))) out.set(lc(c), c); };
  for (const r of plan.registryInserts) put(r.code);
  for (const r of plan.registryUpdates) put(r.code);
  for (const s of plan.skuInserts) put(s.code);
  for (const s of plan.skuUpdates) put(s.code);
  const missing = await m.query<{ sku_code: string }[]>(
    `SELECT cs.sku_code FROM ${T.COMMON_SKUS} cs LEFT JOIN ${T.COMMON_SKU_UNIWARE_DETAILS} d ON d.common_sku_id = cs.id
     WHERE cs.uniware_seen_at IS NOT NULL AND d.common_sku_id IS NULL`,
  );
  for (const r of missing) put(r.sku_code);
  const oldest = await m.query<{ sku_code: string }[]>(
    `SELECT d.sku_code FROM ${T.COMMON_SKU_UNIWARE_DETAILS} d JOIN ${T.COMMON_SKUS} cs ON cs.id = d.common_sku_id
     WHERE cs.uniware_seen_at IS NOT NULL ORDER BY d.fetched_at, d.common_sku_id LIMIT ?`, [UNIWARE_SKU_SYNC.DETAILS.REFRESH_PER_RUN],
  );
  for (const r of oldest) put(r.sku_code);
  return [...out.values()];
};

/** The details step after an apply run (see the header). */
export const runDetailsStep = async (o: { runId: number; plan: SyncPlan; fetcher: DetailsFetcher }): Promise<DetailsResult> => {
  const codes = await pickCodes(AppDataSource.manager, o.plan);
  const { items, failed } = codes.length ? await o.fetcher(codes) : { items: new Map<string, UniwareItemDto | null>(), failed: [] };
  const unknown = [...items].filter(([, d]) => d === null).map(([c]) => c);
  const changed = await AppDataSource.transaction(async (m) => {
    const now = new Date();
    const ids = new Map((await m.query<{ id: number | string; sku_code: string }[]>(`SELECT id, sku_code FROM ${T.COMMON_SKUS} FOR SHARE`))
      .map((r) => [lc(r.sku_code), Number(r.id)]));
    const rows = [...items].flatMap(([code, d]) => {
      const id = ids.get(lc(code));
      return d && id !== undefined ? [detailRow(id, code, d, now)] : [];
    });
    const upd = DETAIL_COLS.filter((c) => c !== 'common_sku_id').map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(', ');
    const one = `(${DETAIL_COLS.map(() => '?').join(', ')})`;
    for (let i = 0; i < rows.length; i += UPSERT_ROWS) {
      const part = rows.slice(i, i + UPSERT_ROWS);
      await m.query(`INSERT INTO ${T.COMMON_SKU_UNIWARE_DETAILS} (${DETAIL_COLS.map((c) => `\`${c}\``).join(', ')}) VALUES ${part.map(() => one).join(', ')} ON DUPLICATE KEY UPDATE ${upd}`, part.flat());
    }

    const skus = (await m.query<Record<string, unknown>[]>(
      `SELECT id, pep_code, ${DETAIL_FIELDS.map((f) => f.col).join(', ')} FROM ${T.MASTER_SKUS} WHERE pep_code IN (?)`,
      [items.size ? [...items.keys()] : ['']],
    )).map((r): DetailSku => ({ id: String(r.id), code: String(r.pep_code), values: r }));
    const updates = planDetailUpdates(items, skus);
    if (updates.length) {
      await updateMany(m, T.MASTER_SKUS, 'id', updates.map((u) => ({ key: u.id, set: { ...u.set, updated_at: now } })));
      const history: MasterLogEntry[] = updates.flatMap((u) => u.changes.map((c) => ({
        type: MASTER_LOG_TYPE.PEP_SKU, recordId: u.id, rowKey: u.code, action: MASTER_LOG_ACTION.FIELD_CHANGED, field: c.field, oldValue: c.old, newValue: c.new,
      })));
      await logMasterChanges(m, history, { id: null }, MASTER_LOG_SOURCE.SCRIPT, `Uniware item details, run #${o.runId}`);
      await writeActivity(m, updates.flatMap((u) => u.changes.map((c) => ({
        code: u.code, commonSkuId: ids.get(lc(u.code)) ?? null, source: COMMON_SKU_ACTIVITY.SOURCE.UNIWARE_DETAILS, runId: o.runId,
        target: COMMON_SKU_ACTIVITY.TARGET.POSTFG, action: COMMON_SKU_ACTIVITY.ACTION.CHANGED, field: c.field, old: c.old, new: c.new,
      }))), now);
    }
    return updates;
  });
  if (changed.length) void forgetMasters();
  return {
    summary: { detailsRead: items.size - unknown.length, detailsFailed: failed.length, detailsUnknown: unknown.length, skusDetailsUpdated: changed.length },
    report: { detailsChanged: toList(changed.flatMap((u) => u.changes)), detailsFailed: toList(failed), detailsUnknown: toList(unknown) },
  };
};
