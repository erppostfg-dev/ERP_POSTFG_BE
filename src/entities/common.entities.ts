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
