import { COMMON_LEN, MASTER_ADD, PREFG_SKU_CLASS, UNIWARE_SKU_SYNC } from '../../constants';
import { brandOfCode } from '../masters/brand-code-rule';
import { isExcludedSkuCode } from '../common/registry';
import { partsText, uniwareBundleParts, type Part } from '../intransit/masters-import';
import type { ItemMasterItem } from './item-master';
import { prefgClass } from './prefg-rule';

/*
 * What one Uniware Item Master run changes (2026-12-02, owner's rules), worked out WITHOUT the database (the service
 * reads the state, this plans, the service writes the plan in one transaction - or only stores the report):
 *   a) common_skus: EVERY Uniware item (excluded test codes skipped): name, MRP, EAN, HSN, GST rate, enabled, type,
 *      category, brand (uniware_brand, canonical as in b; blank / unknown = kept); new ones created_by_app 'uniware'.
 *      brand_id (Pre-FG's) stays NULL here.
 *   b) master_skus: existing codes get name, MRP, EAN, HSN, gst_tax_type (the mapped rate as text, e.g. "2.5"), brand (canonical, by
 *      common_brand_aliases), is_active (disabled = 0, enabled = 1) and common_sku_id; new codes are added only when
 *      ENABLED (all types, bundles too), active.
 *   c) A BLANK NEVER CLEARS: a blank Uniware value never overwrites a value we have; it is listed in the report.
 *   d) EAN: only a valid one (MASTER_ADD.EAN) not held by another SKU goes into common_skus.ean_code (unique); else the registry
 *      keeps what it had (NULL for a new row) and the item is listed. master_skus.ean_code is not unique: Uniware's value.
 *      An EAN freed in this run is not given to another SKU until the next run (one UPDATE may not swap unique values).
 *   e) GST: "GST Tax Type Code" -> rate by common_tax_class_map; blank / unknown = the rate is kept, listed.
 *   f) brand: by common_brand_aliases (compared ignoring case and accents, as utf8mb4_0900_ai_ci); blank / unknown =
 *      kept, listed.
 *   g) combos: a BUNDLE that is a Split1 combo here gets Uniware's parts when they differ (masters-import
 *      uniwareBundleParts), old -> new listed; a part missing from master_skus = the combo is left as it is, listed;
 *      a bundle that is not a Split1 combo is only listed (added from the in-transit combo check, as before); combos
 *      Uniware does not know keep their parts.
 *   h) nothing is ever deleted; SKUs of ours missing from the export are listed only.
 *   i) Pre-FG (report only, nothing written to Pre-FG): enabled items of the Pre-FG rule that Pre-FG lacks, and enabled
 *      items of an unknown code shape (review).
 */

export interface RegistrySku {
  id: number;
  code: string;
  productName: string | null;
  mrp: number | null;
  ean: string | null;
  hsn: string | null;
  gstRate: number | null;
  enabled: boolean | null;
  type: string | null;
  category: string | null;
  brand: string | null;
  postfgHas: boolean;
}

export interface PostfgSku {
  id: string;
  code: string;
  productName: string | null;
  mrp: number | null;
  ean: string | null;
  hsn: string | null;
  gstTaxType: string | null;
  brand: string | null;
  isActive: boolean | null;
  commonSkuId: number | null;
}

export interface PlanInput {
  items: ItemMasterItem[];
  registry: RegistrySku[];
  skus: PostfgSku[];
  /** common_tax_class_map, keyed by taxKey(). */
  taxMap: Map<string, number>;
  /** common_brand_aliases, keyed by brandKey(). */
  brandMap: Map<string, string>;
  /** Split1 combos of master_sku_components, keyed by lower-case combo code (parts in position order). */
  split1: Map<string, Part[]>;
  /** Pre-FG's master_skus codes, lower-case (null = no Pre-FG database given: no Pre-FG report). */
  prefgCodes: Set<string> | null;
}

/** common_skus columns the sync writes (uniware_seen_at and postfg_has are written apart). */
export interface RegistryValues {
  product_name: string | null;
  mrp: number | null;
  ean_code: string | null;
  hsn_code: string | null;
  gst_rate: number | null;
  uniware_enabled: number;
  uniware_type: string | null;
  uniware_category: string | null;
  uniware_brand: string | null;
}

export interface FieldChange {
  code: string;
  field: string;
  old: unknown;
  new: unknown;
}

export interface ComboChange {
  combo: string;
  old: Part[];
  new: Part[];
}

/** A list in the report: the exact count, the first UNIWARE_SKU_SYNC.REPORT_LIST_MAX entries. */
export interface ReportList<T> {
  count: number;
  items: T[];
}

export interface SyncReport {
  items: number;
  excluded: ReportList<string>;
  /** A blank Uniware value where we had one: ours kept. */
  blankKept: ReportList<{ code: string; field: string; kept: unknown; where: 'registry' | 'postfg' }>;
  mrpInvalid: ReportList<{ code: string; mrp: string }>;
  eanRejected: ReportList<{ code: string; ean: string; why: 'invalid' | 'taken'; heldBy?: string }>;
  gstUnmapped: ReportList<{ code: string; gstCode: string }>;
  brandUnmapped: ReportList<{ code: string; brand: string }>;
  registryAdded: ReportList<string>;
  registryChanged: ReportList<FieldChange>;
  skusAdded: ReportList<string>;
  skusChanged: ReportList<FieldChange>;
  skusDeactivated: ReportList<string>;
  skusActivated: ReportList<string>;
  /** New in Uniware but disabled there: not added to master_skus. */
  notAddedDisabled: ReportList<string>;
  combosChanged: ReportList<{ combo: string; old: string; new: string }>;
  combosLeft: ReportList<{ combo: string; why: string }>;
  bundlesNotInSplit1: ReportList<string>;
  missingFromExport: ReportList<string>;
  prefg: { missing: ReportList<{ code: string; name: string }>; review: ReportList<{ code: string; name: string }> } | null;
}

export interface SyncPlan {
  registryInserts: { code: string; values: RegistryValues }[];
  registryUpdates: { id: number; code: string; set: Partial<RegistryValues> }[];
  /** Every Uniware code written to the registry (uniware_seen_at), excluded ones not. */
  seenCodes: string[];
  /** master_skus rows to add (enabled new items). */
  skuInserts: { code: string; row: Record<string, unknown> }[];
  /** master_skus rows to change (column -> value), with their changes for the History. */
  skuUpdates: { id: string; code: string; set: Record<string, unknown>; changes: FieldChange[] }[];
  /** Codes whose master_skus row must point at its common_skus row (existing + added; resolved when written). */
  linkCodes: string[];
  combos: ComboChange[];
  /** Every registry field change, NOT capped like report.registryChanged (the SKU history writes them all; 2026-12-15). */
  registryChanges: FieldChange[];
  report: SyncReport;
}

// ---- small rules (exported for the unit tests) -------------------------------------------------------------------

const isBlank = (v: string | null | undefined): boolean => !v || !v.trim();

/** MRP as a number; null when blank or not a number >= 0. */
export const parseMrp = (v: string): number | null => {
  const t = v.replace(/,/g, '').trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};

/** A valid EAN for common_skus.ean_code: the Masters Add form's rule (MASTER_ADD.EAN: 8, 12, 13 or 14 digits). */
export const validEan = (v: string): boolean => MASTER_ADD.EAN.re.test(v.trim());

/** common_tax_class_map.code as its collation compares it (ignoring case). */
export const taxKey = (v: string): string => v.trim().toLowerCase();

/** common_brand_aliases.alias as utf8mb4_0900_ai_ci compares it (ignoring case and accents). */
export const brandKey = (v: string): string => v.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();

/** The GST rate of a Uniware code: blank -> 'blank', unknown -> 'unmapped'. */
export const gstRateOf = (code: string, taxMap: Map<string, number>): number | 'blank' | 'unmapped' => {
  if (isBlank(code)) return 'blank';
  const r = taxMap.get(taxKey(code));
  return r === undefined ? 'unmapped' : r;
};

/** A rate as master_skus.gst_tax_type stores it (one of MASTER_ADD.GST_RATES): 18 -> "18", 2.5 -> "2.5". */
const gstText = (rate: number): string => String(Number(rate));

/** The canonical brand of a Uniware brand ({ brand }); blank -> 'blank', unknown -> 'unmapped'. */
export const brandOf = (brand: string, brandMap: Map<string, string>): { brand: string } | 'blank' | 'unmapped' => {
  if (isBlank(brand)) return 'blank';
  const hit = brandMap.get(brandKey(brand));
  return hit === undefined ? 'unmapped' : { brand: hit };
};

const cut = (v: string, max: number): string => v.trim().slice(0, max);
const sameNum = (a: number | null, b: number | null): boolean => (a === null || b === null ? a === b : Math.abs(a - b) < 0.005);
const lc = (s: string): string => s.trim().toLowerCase();

const list = <T>(): ReportList<T> => ({ count: 0, items: [] });
const add = <T>(l: ReportList<T>, v: T): void => {
  l.count++;
  if (l.items.length < UNIWARE_SKU_SYNC.REPORT_LIST_MAX) l.items.push(v);
};

// ---- the plan ----------------------------------------------------------------------------------------------------

export const planSync = (input: PlanInput): SyncPlan => {
  const report: SyncReport = {
    items: input.items.length, excluded: list(), blankKept: list(), mrpInvalid: list(), eanRejected: list(), gstUnmapped: list(), brandUnmapped: list(),
    registryAdded: list(), registryChanged: list(), skusAdded: list(), skusChanged: list(), skusDeactivated: list(), skusActivated: list(),
    notAddedDisabled: list(), combosChanged: list(), combosLeft: list(), bundlesNotInSplit1: list(), missingFromExport: list(),
    prefg: input.prefgCodes ? { missing: list(), review: list() } : null,
  };
  const plan: SyncPlan = { registryInserts: [], registryUpdates: [], seenCodes: [], skuInserts: [], skuUpdates: [], linkCodes: [], combos: [], registryChanges: [], report };
  const registry = new Map(input.registry.map((r) => [lc(r.code), r]));
  const skus = new Map(input.skus.map((s) => [lc(s.code), s]));
  // who holds each EAN in the registry now (an EAN freed in this run stays held until the next run, rule d)
  const eanHolder = new Map<string, string>();
  for (const r of input.registry) if (r.ean) eanHolder.set(r.ean, lc(r.code));
  const inExport = new Set<string>();

  for (const it of input.items) {
    const key = lc(it.code);
    inExport.add(key);
    if (isExcludedSkuCode(it.code)) { add(report.excluded, it.code); continue; }
    const reg = registry.get(key) ?? null;
    const sku = skus.get(key) ?? null;
    const blank = (field: string, kept: unknown, where: 'registry' | 'postfg') => {
      if (kept !== null && kept !== undefined && kept !== '') add(report.blankKept, { code: it.code, field, kept, where });
    };

    // shared checks of this item
    const mrp = parseMrp(it.mrp);
    if (mrp === null && !isBlank(it.mrp)) add(report.mrpInvalid, { code: it.code, mrp: it.mrp });
    const gst = gstRateOf(it.gstCode, input.taxMap);
    if (gst === 'blank' || gst === 'unmapped') add(report.gstUnmapped, { code: it.code, gstCode: it.gstCode });
    const brand = brandOf(it.brand, input.brandMap);
    if (brand === 'blank' || brand === 'unmapped') add(report.brandUnmapped, { code: it.code, brand: it.brand });

    // ---- a) the registry
    let ean: string | null = reg?.ean ?? null;
    if (!isBlank(it.ean)) {
      const e = it.ean.trim();
      const holder = eanHolder.get(e);
      if (!validEan(e)) add(report.eanRejected, { code: it.code, ean: e, why: 'invalid' });
      else if (holder !== undefined && holder !== key) add(report.eanRejected, { code: it.code, ean: e, why: 'taken', heldBy: holder });
      else {
        ean = e;
        eanHolder.set(e, key);
      }
    } else if (reg) blank('ean', reg.ean, 'registry');
    const want: RegistryValues = {
      product_name: !isBlank(it.name) ? cut(it.name, COMMON_LEN.SKU_NAME) : reg?.productName ?? null,
      mrp: mrp ?? reg?.mrp ?? null,
      ean_code: ean,
      hsn_code: !isBlank(it.hsn) ? cut(it.hsn, 50) : reg?.hsn ?? null,
      gst_rate: typeof gst === 'number' ? gst : reg?.gstRate ?? null,
      uniware_enabled: it.enabled ? 1 : 0,
      uniware_type: !isBlank(it.type) ? cut(it.type, 20) : reg?.type ?? null,
      uniware_category: !isBlank(it.category) ? cut(it.category, 100) : reg?.category ?? null,
      uniware_brand: typeof brand === 'string' ? reg?.brand ?? null : brand.brand,
    };
    if (reg) {
      if (isBlank(it.name)) blank('product_name', reg.productName, 'registry');
      if (isBlank(it.mrp)) blank('mrp', reg.mrp, 'registry');
      if (isBlank(it.hsn)) blank('hsn_code', reg.hsn, 'registry');
      if (gst === 'blank') blank('gst_rate', reg.gstRate, 'registry');
      const now: RegistryValues = {
        product_name: reg.productName, mrp: reg.mrp, ean_code: reg.ean, hsn_code: reg.hsn, gst_rate: reg.gstRate,
        uniware_enabled: reg.enabled === null ? -1 : reg.enabled ? 1 : 0, uniware_type: reg.type, uniware_category: reg.category,
        uniware_brand: reg.brand,
      };
      const set: Partial<RegistryValues> = {};
      for (const k of Object.keys(want) as (keyof RegistryValues)[]) {
        const a = now[k];
        const b = want[k];
        const same = typeof a === 'number' || typeof b === 'number' ? sameNum(a as number | null, b as number | null) : a === b;
        if (!same) {
          (set as Record<string, unknown>)[k] = b;
          const change = { code: it.code, field: k, old: k === 'uniware_enabled' && a === -1 ? null : a, new: b };
          add(report.registryChanged, change);
          plan.registryChanges.push(change);
        }
      }
      if (Object.keys(set).length) plan.registryUpdates.push({ id: reg.id, code: reg.code, set });
    } else {
      plan.registryInserts.push({ code: it.code, values: want });
      add(report.registryAdded, it.code);
    }
    plan.seenCodes.push(it.code);

    // ---- b) master_skus
    if (sku) {
      const set: Record<string, unknown> = {};
      const changes: FieldChange[] = [];
      const put = (col: string, field: string, old: unknown, next: unknown, same: boolean) => {
        if (same) return;
        set[col] = next;
        changes.push({ code: sku.code, field, old, new: next });
      };
      if (isBlank(it.name)) blank('product_name', sku.productName, 'postfg');
      else put('product_name', 'productName', sku.productName, cut(it.name, COMMON_LEN.SKU_NAME), sku.productName === cut(it.name, COMMON_LEN.SKU_NAME));
      if (mrp === null) { if (isBlank(it.mrp)) blank('mrp', sku.mrp, 'postfg'); } else put('mrp', 'mrp', sku.mrp, mrp, sameNum(sku.mrp, mrp));
      if (isBlank(it.ean)) blank('ean_code', sku.ean, 'postfg');
      else put('ean_code', 'eanCode', sku.ean, cut(it.ean, 50), sku.ean === cut(it.ean, 50));
      if (isBlank(it.hsn)) blank('hsn_code', sku.hsn, 'postfg');
      else put('hsn_code', 'hsnCode', sku.hsn, cut(it.hsn, 50), sku.hsn === cut(it.hsn, 50));
      // The mapped rate ("18", "2.5"), not Uniware's code: validate-po reads this column as a number. Unmapped = kept.
      if (typeof gst === 'number') put('gst_tax_type', 'gstTaxType', sku.gstTaxType, gstText(gst), sku.gstTaxType === gstText(gst));
      else blank('gst_tax_type', sku.gstTaxType, 'postfg');
      // 2026-12-17 (owner): the tool's brand is the code rule (HYP Hyphen, DND DND, else mCaffeine), not Uniware's;
      // Uniware's brand is kept in the shared list (uniware_brand) for reference
      // 2026-12-21: a SKU Uniware calls Fien stays Fien (Uniware's brand now, else what the registry keeps)
      const toolBrand = brandOfCode(it.code, typeof brand !== 'string' ? brand.brand : reg?.brand ?? null);
      put('brand_name', 'brand', sku.brand, toolBrand, sku.brand === toolBrand);
      const active = it.enabled;
      if ((sku.isActive ?? true) !== active) {
        set.is_active = active ? 1 : 0;
        changes.push({ code: sku.code, field: 'isActive', old: sku.isActive, new: active });
        add(active ? report.skusActivated : report.skusDeactivated, sku.code);
      }
      for (const ch of changes) if (ch.field !== 'isActive') add(report.skusChanged, ch);
      if (Object.keys(set).length) plan.skuUpdates.push({ id: sku.id, code: sku.code, set, changes });
      plan.linkCodes.push(sku.code);
    } else if (it.enabled) {
      plan.skuInserts.push({
        code: it.code,
        row: {
          pep_code: it.code,
          product_name: isBlank(it.name) ? null : cut(it.name, COMMON_LEN.SKU_NAME),
          mrp,
          ean_code: isBlank(it.ean) ? null : cut(it.ean, 50),
          brand_name: brandOfCode(it.code, typeof brand !== 'string' ? brand.brand : reg?.brand ?? null),
          hsn_code: isBlank(it.hsn) ? null : cut(it.hsn, 50),
          is_active: 1,
          product_type: it.type === UNIWARE_SKU_SYNC.BUNDLE ? UNIWARE_SKU_SYNC.COMBO_PRODUCT_TYPE : null,
          gst_tax_type: typeof gst === 'number' ? gstText(gst) : null,
        },
      });
      add(report.skusAdded, it.code);
      plan.linkCodes.push(it.code);
    } else add(report.notAddedDisabled, it.code);
  }

  // ---- g) combos (after the adds: a part may be a SKU added by this run)
  const willHave = new Map(input.skus.map((s) => [lc(s.code), s.code]));
  for (const s of plan.skuInserts) willHave.set(lc(s.code), s.code);
  for (const it of input.items) {
    if (it.type !== UNIWARE_SKU_SYNC.BUNDLE || isExcludedSkuCode(it.code)) continue;
    const ours = input.split1.get(lc(it.code));
    if (!ours) { add(report.bundlesNotInSplit1, it.code); continue; }
    const parts = uniwareBundleParts(ours, it);
    if (!parts) continue;
    const missing = parts.filter((p) => !willHave.has(lc(p.sku))).map((p) => p.sku);
    const combo = willHave.get(lc(it.code));
    if (!combo || missing.length) {
      add(report.combosLeft, { combo: it.code, why: `not in master_skus: ${[...(combo ? [] : [it.code]), ...missing].join(', ')}` });
      continue;
    }
    const next = parts.map((p) => ({ sku: willHave.get(lc(p.sku))!, qty: p.qty }));
    plan.combos.push({ combo, old: ours, new: next });
    add(report.combosChanged, { combo, old: partsText(ours), new: partsText(next) });
  }

  // ---- h) ours, not in the export (listed only)
  for (const s of input.skus) if (!inExport.has(lc(s.code)) && !isExcludedSkuCode(s.code)) add(report.missingFromExport, s.code);

  // ---- i) Pre-FG (report only)
  if (input.prefgCodes && report.prefg) {
    for (const it of input.items) {
      if (!it.enabled || input.prefgCodes.has(lc(it.code))) continue;
      const cls = prefgClass(it);
      if (cls === PREFG_SKU_CLASS.IN) add(report.prefg.missing, { code: it.code, name: it.name });
      else if (cls === PREFG_SKU_CLASS.REVIEW) add(report.prefg.review, { code: it.code, name: it.name });
    }
  }
  return plan;
};

/** The run's counts (uniware_sku_sync_runs.summary). */
export const summaryOf = (p: SyncPlan): Record<string, number> => {
  const r = p.report;
  return {
    items: r.items, excluded: r.excluded.count, registryAdded: r.registryAdded.count, registryUpdated: p.registryUpdates.length,
    skusAdded: r.skusAdded.count, skusUpdated: p.skuUpdates.length, skusDeactivated: r.skusDeactivated.count, skusActivated: r.skusActivated.count,
    notAddedDisabled: r.notAddedDisabled.count, blankKept: r.blankKept.count, mrpInvalid: r.mrpInvalid.count, eanRejected: r.eanRejected.count,
    gstUnmapped: r.gstUnmapped.count, brandUnmapped: r.brandUnmapped.count, combosChanged: r.combosChanged.count, combosLeft: r.combosLeft.count,
    bundlesNotInSplit1: r.bundlesNotInSplit1.count, missingFromExport: r.missingFromExport.count,
    ...(r.prefg ? { prefgMissing: r.prefg.missing.count, prefgReview: r.prefg.review.count } : {}),
  };
};
