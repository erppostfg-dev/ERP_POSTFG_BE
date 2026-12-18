import { AppDataSource } from '../../config/data-source';
import { MasterSku } from '../../entities';
import { brandMismatch } from './brand-code-rule';
import { sharedFieldsById, uniwareBrandById } from './sku-shared-fields';

/*
 * GET /masters/pep-skus: every row of master_skus (about 900), sorted by pep_code. The page searches and filters in
 * the browser, so no paging yet. Values are sent as stored (no clean-up): an empty column comes back as null.
 * Category / subcategory (Pre-FG's, read-only here) and Continue / Discontinued come from the shared SKU list (common_skus,
 * 2026-12-17; null / continue until its columns exist). Filling is not sent (2026-12-17, user: not needed in Post-FG).
 * Since 2026-10-28 every other column with data is sent too (user: "if data is present, show it"): the base SKU of a
 * variant, what expiry is counted from, and the In-transit report's fields.
 */

export interface PepSkuItem {
  /** master_skus.id (the History button's row id). */
  id: string;
  pepCode: string;
  productName: string | null;
  brand: string | null;
  productType: string | null;
  mrp: number | null;
  /** master_skus.gst_tax_type as stored: the GST rate in percent as text ("18", "5", "0", "12"). */
  gstTaxType: string | null;
  eanCode: string | null;
  hsnCode: string | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  weightG: number | null;
  shelfLife: number | null;
  isActive: boolean;
  /** master_skus.final_pep_code: the base SKU a variant / combo is counted as (null = itself). */
  finalPepCode: string | null;
  /** MANUFACTURING_DATE or EXPIRY_DATE (Uniware). */
  determineExpiryFrom: string | null;
  /** In-transit report fields (Sheet35 / SKU-Not To Consider): name, type, count, MRP, COGS, counted in stock. */
  intransitName: string | null;
  intransitType: string | null;
  intransitCategory: string | null;
  intransitMrp: number | null;
  intransitCogs: number | null;
  intransitConsider: boolean;
  /** Shown in the Bulk Orders portal (2026-11-24). */
  bulkOrderable: boolean;
  /** Shared list (2026-12-17): Pre-FG's category / subcategory (read-only here). */
  category: string | null;
  subcategory: string | null;
  /** Shared list (2026-12-17): continue / discontinued (a label only). */
  lifecycleStatus: 'continue' | 'discontinued';
  /** 2026-12-17: Uniware's own brand (shared uniware_brand); `brand` is the tool's, from the code rule. */
  uniwareBrand: string | null;
  /** 2026-12-17: the brand the code implies (HYP Hyphen, DND DND, else mCaffeine) when Uniware's brand differs; null = fine. */
  brandCodeSays: string | null;
}

export async function listPepSkus(): Promise<PepSkuItem[]> {
  const [rows, shared, uniwareBrands] = await Promise.all([
    AppDataSource.getRepository(MasterSku).find({ order: { pepCode: 'ASC' } }), sharedFieldsById(), uniwareBrandById(),
  ]);
  return rows.map((r) => {
    const f = r.commonSkuId !== null && r.commonSkuId !== undefined ? shared.get(Number(r.commonSkuId)) : undefined;
    return {
    id: String(r.id),
    pepCode: r.pepCode,
    productName: r.productName,
    brand: r.brandName,
    productType: r.productType,
    mrp: r.mrp,
    gstTaxType: r.gstTaxType,
    eanCode: r.eanCode,
    hsnCode: r.hsnCode,
    lengthMm: r.lengthMm,
    widthMm: r.widthMm,
    heightMm: r.heightMm,
    weightG: r.weightG,
    shelfLife: r.shelfLife,
    isActive: r.isActive !== false,
    finalPepCode: r.finalPepCode,
    determineExpiryFrom: r.determineExpiryFrom,
    intransitName: r.intransitName,
    intransitType: r.intransitType,
    intransitCategory: r.intransitCategory,
    intransitMrp: r.intransitMrp,
    intransitCogs: r.intransitCogs,
    intransitConsider: r.intransitConsider !== false,
    bulkOrderable: r.bulkOrderable === true,
    category: f?.category ?? null,
    subcategory: f?.subcategory ?? null,
    lifecycleStatus: f?.lifecycleStatus ?? 'continue',
    uniwareBrand: r.commonSkuId !== null && r.commonSkuId !== undefined ? uniwareBrands.get(Number(r.commonSkuId)) ?? null : null,
    brandCodeSays: brandMismatch(r.pepCode, r.commonSkuId !== null && r.commonSkuId !== undefined ? uniwareBrands.get(Number(r.commonSkuId)) ?? null : null),
    };
  });
}
