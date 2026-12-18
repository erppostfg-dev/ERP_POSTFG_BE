import { Column, Entity, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';
import { COMMON_APP, CommonApp } from '../constants/common-registry';
import { TABLES } from '../constants/db';
import { decimal } from './transformers';

/*
 * The shared master registry (2026-12-02, owner; Release A, constants/common-registry.ts). LOCAL tables of this schema
 * today, VIEWS onto pep_erp later (same names, same columns): so synchronize false (TypeORM never creates or changes
 * them; migration CommonRegistry does, from erp-common-db/ddl/common_local_tables.sql), no relations, no foreign keys.
 * test/meta/common-objects.test.ts checks these classes against the live columns. Written through
 * modules/common/registry.ts (raw SQL, INSERT first); a BIGINT id comes back as a string.
 */

/** common_users: one person across both ERPs (the registry owns the name). */
@Entity({ name: TABLES.COMMON_USERS, synchronize: false })
export class CommonUser {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** Lower-case; unique (uq_common_users_email). */
  @Column({ name: 'email', type: 'varchar', length: 100 })
  email: string;

  @Column({ name: 'name', type: 'varchar', length: 100 })
  name: string;

  @Column({ name: 'google_id', type: 'varchar', length: 255, nullable: true })
  googleId: string | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}

/** common_user_app_map: which users row of which app is which registry person. */
@Entity({ name: TABLES.COMMON_USER_APP_MAP, synchronize: false })
export class CommonUserAppMap {
  @PrimaryColumn({ name: 'app', type: 'enum', enum: [COMMON_APP.PREFG, COMMON_APP.POSTFG] })
  app: CommonApp;

  /** That app's users.id. */
  @PrimaryColumn({ name: 'app_user_id', type: 'int' })
  appUserId: number;

  /** common_users.id */
  @Column({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;
}

/** common_skus: one SKU code across both ERPs and Uniware (master_skus.common_sku_id points here). */
@Entity({ name: TABLES.COMMON_SKUS, synchronize: false })
export class CommonSku {
  /** BIGINT: TypeORM returns it as a string. */
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  /** Unique ignoring case (uq_common_skus_code, utf8mb4_0900_ai_ci). */
  @Column({ name: 'sku_code', type: 'varchar', length: 100 })
  skuCode: string;

  @Column({ name: 'product_name', type: 'varchar', length: 500, nullable: true })
  productName: string | null;

  /** Brand of pep_erp; stays NULL in Post-FG for now. */
  @Column({ name: 'brand_id', type: 'int', nullable: true })
  brandId: number | null;

  @Column({ name: 'mrp', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal })
  mrp: number | null;

  /** Valid and unique only (uq_common_skus_ean); else NULL. */
  @Column({ name: 'ean_code', type: 'varchar', length: 50, nullable: true })
  eanCode: string | null;

  @Column({ name: 'hsn_code', type: 'varchar', length: 50, nullable: true })
  hsnCode: string | null;

  @Column({ name: 'gst_rate', type: 'decimal', precision: 5, scale: 2, nullable: true, transformer: decimal })
  gstRate: number | null;

  @Column({ name: 'uniware_enabled', type: 'boolean', nullable: true })
  uniwareEnabled: boolean | null;

  @Column({ name: 'uniware_type', type: 'varchar', length: 20, nullable: true })
  uniwareType: string | null;

  @Column({ name: 'uniware_category', type: 'varchar', length: 100, nullable: true })
  uniwareCategory: string | null;

  /** Uniware's brand, canonical by common_brand_aliases (the Uniware SKU sync writes it; Pre-FG's import reads it). */
  @Column({ name: 'uniware_brand', type: 'varchar', length: 100, nullable: true })
  uniwareBrand: string | null;

  /** The last Uniware Item Master run that listed it. */
  @Column({ name: 'uniware_seen_at', type: 'datetime', precision: 6, nullable: true })
  uniwareSeenAt: Date | null;

  @Column({ name: 'prefg_has', type: 'boolean', default: false })
  prefgHas: boolean;

  @Column({ name: 'postfg_has', type: 'boolean', default: false })
  postfgHas: boolean;

  /** 2026-12-17: Pre-FG's category / subcategory (Pre-FG owns them; read-only in Post-FG). */
  @Column({ name: 'category', type: 'varchar', length: 100, nullable: true })
  category: string | null;

  @Column({ name: 'subcategory', type: 'varchar', length: 100, nullable: true })
  subcategory: string | null;

  /** 2026-12-17: continue / discontinued, set by either app; a label only (nothing is blocked). */
  @Column({ name: 'lifecycle_status', type: 'enum', enum: ['continue', 'discontinued'], default: 'continue' })
  lifecycleStatus: 'continue' | 'discontinued';

  @Column({ name: 'created_by_app', type: 'enum', enum: [COMMON_APP.PREFG, COMMON_APP.POSTFG, COMMON_APP.UNIWARE, COMMON_APP.LINK] })
  createdByApp: CommonApp;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}

/** common_facilities: one warehouse code across both ERPs (master_facilities.common_facility_id points here). */
@Entity({ name: TABLES.COMMON_FACILITIES, synchronize: false })
export class CommonFacility {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** CASE-SENSITIVE (utf8mb4_bin), as master_facilities.code: MUM_WAREHOUSE2 and MUM_Warehouse2 differ. */
  @Column({ name: 'code', type: 'varchar', length: 100, collation: 'utf8mb4_bin' })
  code: string;

  @Column({ name: 'name', type: 'varchar', length: 255, nullable: true })
  name: string | null;

  @Column({ name: 'prefg_has', type: 'boolean', default: false })
  prefgHas: boolean;

  @Column({ name: 'postfg_has', type: 'boolean', default: false })
  postfgHas: boolean;

  @Column({ name: 'created_by_app', type: 'enum', enum: [COMMON_APP.PREFG, COMMON_APP.POSTFG, COMMON_APP.LINK] })
  createdByApp: CommonApp;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}

/** common_facility_entities: the legal entities a facility serves (owner, 2026-11-30: KOL_WAREHOUSE serves 2). */
@Entity({ name: TABLES.COMMON_FACILITY_ENTITIES, synchronize: false })
export class CommonFacilityEntity {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'facility_id', type: 'int' })
  facilityId: number;

  @Column({ name: 'entity_id', type: 'int' })
  entityId: number;

  @Column({ name: 'state', type: 'varchar', length: 100, nullable: true })
  state: string | null;

  @Column({ name: 'bill_to_gstin', type: 'varchar', length: 20, nullable: true })
  billToGstin: string | null;

  @Column({ name: 'ship_to_gstin', type: 'varchar', length: 20, nullable: true })
  shipToGstin: string | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}

/** common_brand_aliases: Uniware brand text -> canonical brand (alias compared ignoring case: utf8mb4_0900_ai_ci). */
@Entity({ name: TABLES.COMMON_BRAND_ALIASES, synchronize: false })
export class CommonBrandAlias {
  @PrimaryColumn({ name: 'alias', type: 'varchar', length: 100 })
  alias: string;

  @Column({ name: 'brand_name', type: 'varchar', length: 100 })
  brandName: string;
}

/** common_tax_class_map: Uniware "GST Tax Type Code" -> GST rate. */
@Entity({ name: TABLES.COMMON_TAX_CLASS_MAP, synchronize: false })
export class CommonTaxClassMap {
  @PrimaryColumn({ name: 'code', type: 'varchar', length: 30 })
  code: string;

  @Column({ name: 'gst_rate', type: 'decimal', precision: 5, scale: 2, transformer: decimal })
  gstRate: number;
}

/**
 * common_sku_uniware_details: Uniware's full item (catalog/itemType/get) per registry SKU (2026-12-09). Written only by
 * the Uniware SKU sync's details step (modules/uniware-sku-sync/details.ts); raw SQL, so these columns are for the check.
 */
@Entity({ name: TABLES.COMMON_SKU_UNIWARE_DETAILS, synchronize: false })
export class CommonSkuUniwareDetail {
  @PrimaryColumn({ name: 'common_sku_id', type: 'bigint' }) commonSkuId: string;
  @Column({ name: 'sku_code', type: 'varchar', length: 100 }) skuCode: string;
  @Column({ name: 'uniware_item_id', type: 'bigint', nullable: true }) uniwareItemId: string | null;
  @Column({ name: 'name', type: 'varchar', length: 500, nullable: true }) name: string | null;
  @Column({ name: 'description', type: 'text', nullable: true }) description: string | null;
  @Column({ name: 'brand', type: 'varchar', length: 100, nullable: true }) brand: string | null;
  @Column({ name: 'category_code', type: 'varchar', length: 100, nullable: true }) categoryCode: string | null;
  @Column({ name: 'sku_category', type: 'varchar', length: 100, nullable: true }) skuCategory: string | null;
  @Column({ name: 'type', type: 'varchar', length: 20, nullable: true }) type: string | null;
  @Column({ name: 'sku_type', type: 'varchar', length: 20, nullable: true }) skuType: string | null;
  @Column({ name: 'scan_type', type: 'varchar', length: 20, nullable: true }) scanType: string | null;
  @Column({ name: 'enabled', type: 'tinyint', nullable: true }) enabled: number | null;
  @Column({ name: 'mrp', type: 'decimal', precision: 12, scale: 2, nullable: true, transformer: decimal }) mrp: number | null;
  @Column({ name: 'base_price', type: 'decimal', precision: 12, scale: 2, nullable: true, transformer: decimal }) basePrice: number | null;
  @Column({ name: 'cost_price', type: 'decimal', precision: 12, scale: 2, nullable: true, transformer: decimal }) costPrice: number | null;
  @Column({ name: 'ean', type: 'varchar', length: 100, nullable: true }) ean: string | null;
  @Column({ name: 'upc', type: 'varchar', length: 100, nullable: true }) upc: string | null;
  @Column({ name: 'isbn', type: 'varchar', length: 100, nullable: true }) isbn: string | null;
  @Column({ name: 'scan_identifier', type: 'varchar', length: 100, nullable: true }) scanIdentifier: string | null;
  @Column({ name: 'hsn_code', type: 'varchar', length: 50, nullable: true }) hsnCode: string | null;
  @Column({ name: 'gst_tax_type_code', type: 'varchar', length: 50, nullable: true }) gstTaxTypeCode: string | null;
  @Column({ name: 'tax_type_code', type: 'varchar', length: 50, nullable: true }) taxTypeCode: string | null;
  @Column({ name: 'length_mm', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal }) lengthMm: number | null;
  @Column({ name: 'width_mm', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal }) widthMm: number | null;
  @Column({ name: 'height_mm', type: 'decimal', precision: 10, scale: 2, nullable: true, transformer: decimal }) heightMm: number | null;
  @Column({ name: 'weight_g', type: 'decimal', precision: 12, scale: 3, nullable: true, transformer: decimal }) weightG: number | null;
  @Column({ name: 'color', type: 'varchar', length: 100, nullable: true }) color: string | null;
  @Column({ name: 'size', type: 'varchar', length: 100, nullable: true }) size: string | null;
  @Column({ name: 'shelf_life_days', type: 'int', nullable: true }) shelfLifeDays: number | null;
  @Column({ name: 'expirable', type: 'tinyint', nullable: true }) expirable: number | null;
  @Column({ name: 'determine_expiry_from', type: 'varchar', length: 50, nullable: true }) determineExpiryFrom: string | null;
  @Column({ name: 'grn_expiry_tolerance', type: 'int', nullable: true }) grnExpiryTolerance: number | null;
  @Column({ name: 'dispatch_expiry_tolerance', type: 'int', nullable: true }) dispatchExpiryTolerance: number | null;
  @Column({ name: 'return_expiry_tolerance', type: 'int', nullable: true }) returnExpiryTolerance: number | null;
  @Column({ name: 'batch_group_code', type: 'varchar', length: 50, nullable: true }) batchGroupCode: string | null;
  @Column({ name: 'min_order_size', type: 'int', nullable: true }) minOrderSize: number | null;
  @Column({ name: 'fragile', type: 'tinyint', nullable: true }) fragile: number | null;
  @Column({ name: 'dangerous_good', type: 'tinyint', nullable: true }) dangerousGood: number | null;
  @Column({ name: 'kit_sku', type: 'tinyint', nullable: true }) kitSku: number | null;
  @Column({ name: 'components', type: 'json', nullable: true }) components: unknown;
  @Column({ name: 'custom_fields', type: 'json', nullable: true }) customFields: unknown;
  @Column({ name: 'tags', type: 'json', nullable: true }) tags: unknown;
  @Column({ name: 'item_json', type: 'json' }) itemJson: unknown;
  @Column({ name: 'fetched_at', type: 'datetime', precision: 6 }) fetchedAt: Date;
}

/** history_details_skus: one row per SKU event, written by the Uniware SKU sync and Pre-FG's import (2026-12-14). */
@Entity({ name: TABLES.HISTORY_DETAILS_SKUS, synchronize: false })
export class HistoryDetailsSku {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' }) id: string;
  @Column({ name: 'sku_code', type: 'varchar', length: 100 }) skuCode: string;
  @Column({ name: 'common_sku_id', type: 'bigint', nullable: true }) commonSkuId: string | null;
  @Column({ name: 'happened_at', type: 'datetime', precision: 6 }) happenedAt: Date;
  @Column({ name: 'source', type: 'varchar', length: 30 }) source: string;
  @Column({ name: 'run_id', type: 'int', nullable: true }) runId: number | null;
  @Column({ name: 'target', type: 'varchar', length: 20 }) target: string;
  @Column({ name: 'action', type: 'varchar', length: 20 }) action: string;
  @Column({ name: 'field', type: 'varchar', length: 64, nullable: true }) field: string | null;
  @Column({ name: 'old_value', type: 'varchar', length: 1000, nullable: true }) oldValue: string | null;
  @Column({ name: 'new_value', type: 'varchar', length: 1000, nullable: true }) newValue: string | null;
}
