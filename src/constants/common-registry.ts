import { TABLES } from './db';

/*
 * Shared master registry (2026-12-02, owner; Release A of the ERP common masters merger, plan in
 * Desktop/ERP_Common_Merger). Pre-FG and Post-FG will share users, SKUs and facilities through the common schema
 * pep_erp. Release A only makes this app "registry-ready": the common_* tables are LOCAL tables in our own schema
 * (migration CommonRegistry, DDL = erp-common-db/ddl/common_local_tables.sql); a DB script later turns each into a VIEW
 * onto pep_erp with the same name and columns, so the code (modules/common/registry.ts) runs unchanged on both.
 * Rules that keep it working through the views (owner's MySQL 8.4 probe, 2026-12-01):
 *   - INSERT first and read the existing row on ER_DUP_ENTRY; never SELECT ... FOR UPDATE then INSERT (deadlocks);
 *   - a BIGINT id comes back as a string: always Number() it;
 *   - no foreign keys to or from these tables (pep_erp adds its own).
 */

/** common_user_app_map.app, common_skus / common_facilities.created_by_app. */
export const COMMON_APP = { PREFG: 'prefg', POSTFG: 'postfg', UNIWARE: 'uniware', LINK: 'link' } as const;
export type CommonApp = (typeof COMMON_APP)[keyof typeof COMMON_APP];

/** This application, as the registry names it. */
export const COMMON_THIS_APP = COMMON_APP.POSTFG;

/**
 * SKU codes kept OUT of the registry (owner, 2026-11-30: test SKUs). Compared ignoring case, as common_skus.sku_code
 * (utf8mb4_0900_ai_ci) does. TEST_FACILITY is NOT excluded from common_facilities (owner).
 */
export const COMMON_EXCLUDED_SKU_CODES: readonly string[] = ['test', 'TEST_UNICOM1', 'HYPTEST001F075', 'HYPTEST002F075'];

/** Unique keys of the registry, as named in an ER_DUP_ENTRY message ("... for key 'common_skus.uq_common_skus_code'"). */
export const COMMON_KEYS = {
  SKU_CODE: 'uq_common_skus_code',
  SKU_EAN: 'uq_common_skus_ean',
  FACILITY_CODE: 'uq_common_facilities_code',
  USER_EMAIL: 'uq_common_users_email',
  USER_MAP_PRIMARY: 'PRIMARY',
  USER_MAP_USER: 'uq_common_user_app_map_user',
} as const;

/** Column sizes of the registry (longer text is cut, never refused). */
export const COMMON_LEN = { SKU_CODE: 100, SKU_NAME: 500, FACILITY_CODE: 100, FACILITY_NAME: 255, USER_NAME: 100, USER_EMAIL: 100 } as const;

/** Every common_* object; the guard test (test/meta/common-guard.test.ts) keeps later migrations off them. */
export const COMMON_OBJECTS: readonly string[] = [
  TABLES.COMMON_USERS, TABLES.COMMON_USER_APP_MAP, TABLES.COMMON_SKUS, TABLES.COMMON_FACILITIES, TABLES.COMMON_FACILITY_ENTITIES,
  TABLES.COMMON_BRAND_ALIASES, TABLES.COMMON_TAX_CLASS_MAP, TABLES.COMMON_SKU_UNIWARE_DETAILS, TABLES.HISTORY_DETAILS_SKUS,
];

/** history_details_skus words (Pre-FG's import uses the same: source prefg_import, target prefg). */
export const COMMON_SKU_ACTIVITY = {
  SOURCE: { UNIWARE_SYNC: 'uniware_sync', UNIWARE_DETAILS: 'uniware_details', POSTFG: 'postfg' },
  TARGET: { SHARED: 'shared', POSTFG: 'postfg' },
  ACTION: { ADDED: 'added', CHANGED: 'changed', ACTIVATED: 'activated', DEACTIVATED: 'deactivated' },
  VALUE_MAX: 1000,
  CHUNK: 500,
} as const;

/**
 * Shared SKU fields (owner, 2026-12-17) on common_skus, added on prod by erp-common-db/14_add_sku_fields.cjs (dev / test:
 * migration CommonSkuFields): category / subcategory owned by Pre-FG (read-only here); lifecycle_status set by either
 * app, a label only (a discontinued SKU stays active: nothing is blocked; inactive still blocks).
 */
export const SKU_LIFECYCLE = { CONTINUE: 'continue', DISCONTINUED: 'discontinued' } as const;
export type SkuLifecycle = (typeof SKU_LIFECYCLE)[keyof typeof SKU_LIFECYCLE];
export const SKU_SHARED_FIELDS = ['category', 'subcategory', 'lifecycle_status'] as const;
/** How long the "do the shared columns exist yet" answer is kept (prod gets them by script, after the deploy). */
export const SKU_SHARED_FIELDS_CHECK_MS = 5 * 60_000;

/** Codes never change (owner, 2026-12-09: users identify by them, case included): what to do instead. */
export const COMMON_CODE_FIX = 'create the new code in Uniware and switch the old one off';

/*
 * Release B (owner, 2026-12-07): who owns the shared fields. This app shows them and never writes them; new SKUs come
 * only from Uniware (modules/uniware-sku-sync, the Item Master sync), entity / state / GSTINs of a facility from Pre-FG
 * (common_facility_entities, read through master_facilities.common_facility_id).
 */
export const COMMON_FIELD_OWNER = { UNIWARE: 'Uniware (the nightly Uniware sync)', PREFG: "Pre-FG (the facility's entities)" } as const;
/** PEP SKU form / bulk keys Uniware owns (its "enabled" = is_active, switched by the sync only). */
export const UNIWARE_OWNED_SKU_FIELDS: readonly string[] = [
  'productName', 'brand', 'mrp', 'gstTaxType', 'eanCode', 'hsnCode',
  // 2026-12-09 (owner): Uniware also owns the item details the nightly sync copies (catalog/itemType/get)
  'lengthMm', 'widthMm', 'heightMm', 'weightG', 'shelfLife',
];
/** Warehouse form / bulk keys (= masters:load facility CSV columns) Pre-FG owns. */
export const PREFG_OWNED_FACILITY_FIELDS: readonly string[] = ['entity', 'state', 'billToGstin', 'shipToGstin'];
