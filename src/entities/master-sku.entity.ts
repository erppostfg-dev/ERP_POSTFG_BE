import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { TABLES } from '../constants/db';
import { decimal } from './transformers';

/**
 * master_skus: our product master, one row per pep_code (was uniware_sku_master).
 * Matches the LIVE table (checked 2026-10-08, 18 columns): it has is_active, and not final_schema.sql's
 * product_category_code, enabled, fragile, dangerous_good, cost_price, base_price, tax_calculation_type,
 * brief_description, color, size, expirable.
 */
@Entity({ name: TABLES.MASTER_SKUS })
@Index('pep_code', ['pepCode'], { unique: true })
@Index('uq_master_skus_common_sku', ['commonSkuId'], { unique: true })
export class MasterSku {
  /** BIGINT: TypeORM returns it as a string. */
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'pep_code', type: 'varchar', length: 100 })
  pepCode: string;

  @Column({ name: 'product_name', type: 'varchar', length: 500, nullable: true })
  productName: string | null;

  @Column({ name: 'mrp', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal })
  mrp: number | null;

  @Column({ name: 'ean_code', type: 'varchar', length: 50, nullable: true })
  eanCode: string | null;

  @Column({ name: 'brand_name', type: 'varchar', length: 100, nullable: true })
  brandName: string | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, nullable: true })
  createdAt: Date | null;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, nullable: true })
  updatedAt: Date | null;

  @Column({ name: 'hsn_code', type: 'varchar', length: 50, nullable: true })
  hsnCode: string | null;

  @Column({ name: 'is_active', type: 'boolean', nullable: true, default: true })
  isActive: boolean | null;

  @Column({ name: 'product_type', type: 'varchar', length: 50, nullable: true })
  productType: string | null;

  @Column({ name: 'gst_tax_type', type: 'varchar', length: 50, nullable: true })
  gstTaxType: string | null;

  @Column({ name: 'length_mm', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal })
  lengthMm: number | null;

  @Column({ name: 'width_mm', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal })
  widthMm: number | null;

  @Column({ name: 'height_mm', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal })
  heightMm: number | null;

  @Column({ name: 'weight_g', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal })
  weightG: number | null;

  @Column({ name: 'determine_expiry_from', type: 'varchar', length: 100, nullable: true })
  determineExpiryFrom: string | null;

  @Column({ name: 'shelf_life', type: 'int', nullable: true })
  shelfLife: number | null;

  // ---- In-transit Stock masters (2026-10-22, migration IntransitMasters) ----

  /** Final SKU Mapping: the SKU this listing SKU is counted as (null = itself). */
  @Column({ name: 'final_pep_code', type: 'varchar', length: 100, nullable: true })
  finalPepCode: string | null;

  /** Shown in the Bulk Orders portal (2026-11-24, migration BulkOrderableSkus; npm run bulk:skus / Masters Edit). */
  @Column({ name: 'bulk_orderable', type: 'boolean', default: false })
  bulkOrderable: boolean;

  /** false = in SKU-Not To Consider (left out of the report's totals). */
  @Column({ name: 'intransit_consider', type: 'boolean', default: true })
  intransitConsider: boolean;

  /** Sheet35(2) (the report's SKU sheet): kept apart from product_name / product_type / mrp, which differ for some SKUs. */
  @Column({ name: 'intransit_name', type: 'varchar', length: 500, nullable: true })
  intransitName: string | null;

  @Column({ name: 'intransit_type', type: 'varchar', length: 50, nullable: true })
  intransitType: string | null;

  /** Sheet35(2) "Count": the product category (Body Scrub, Face Wash ...). */
  @Column({ name: 'intransit_category', type: 'varchar', length: 100, nullable: true })
  intransitCategory: string | null;

  @Column({ name: 'intransit_mrp', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal })
  intransitMrp: number | null;

  /** Sheet35(2) "COGS (With TAX)". */
  @Column({ name: 'intransit_cogs', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal })
  intransitCogs: number | null;

  /** A new SKU the user answered Consider / Don't consider for at a build (2026-11-02): never asked again. */
  @Column({ name: 'intransit_reviewed_at', type: 'datetime', nullable: true })
  intransitReviewedAt: Date | null;

  /** Sheet35 values a build filled (e.g. "mrp:uniware; cogs:20% of MRP"); NULL = typed by a person. */
  @Column({ name: 'intransit_autofilled', type: 'varchar', length: 100, nullable: true })
  intransitAutofilled: string | null;

  /**
   * Shared registry (2026-12-02, migration CommonRegistry): common_skus.id of this pep_code (no FK: common_skus becomes
   * a view onto pep_erp). Set when the row is added (modules/common/registry.ts ensureCommonSku) or by the Uniware SKU
   * sync; NULL = not registered yet (or an excluded test code). BIGINT: a string.
   */
  @Column({ name: 'common_sku_id', type: 'bigint', nullable: true })
  commonSkuId: string | null;
}
