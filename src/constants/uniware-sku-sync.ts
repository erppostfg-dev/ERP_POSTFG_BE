/*
 * Uniware Item Master -> SKU sync (2026-12-02, owner; modules/uniware-sku-sync). Uniware's Item Master is the source of
 * truth for the shared SKU fields (name, MRP, EAN, HSN, GST, brand, enabled): every night ~07:30 IST on the prod server
 * (after the 01:00-07:00 data sync) and on "Sync now" in Admin > Data sync. Mode report = compute + store the report,
 * write nothing; apply = write, all in one transaction. A blank in Uniware never clears a value we have.
 */

/** uniware_sku_sync_runs.mode */
export const UNIWARE_SKU_SYNC_MODE = { REPORT: 'report', APPLY: 'apply' } as const;
export type UniwareSkuSyncMode = (typeof UNIWARE_SKU_SYNC_MODE)[keyof typeof UNIWARE_SKU_SYNC_MODE];

/** uniware_sku_sync_runs.status */
export const UNIWARE_SKU_SYNC_STATUS = { RUNNING: 'running', SUCCEEDED: 'succeeded', FAILED: 'failed' } as const;
export type UniwareSkuSyncStatus = (typeof UNIWARE_SKU_SYNC_STATUS)[keyof typeof UNIWARE_SKU_SYNC_STATUS];

/** The Item Master CSV's columns (as Uniware names them in the file it returns). A BUNDLE item has one row per part. */
export const ITEM_MASTER_COLUMNS = {
  CODE: 'Product Code',
  NAME: 'Name',
  CATEGORY_CODE: 'Category Code',
  CATEGORY: 'Category Name',
  BRAND: 'Brand',
  MRP: 'MRP',
  EAN: 'EAN',
  HSN: 'HSN CODE',
  TAX_TYPE: 'Tax Type Code',
  GST: 'GST Tax Type Code',
  ENABLED: 'Enabled',
  TYPE: 'Type',
  SKU_TYPE: 'Sku Type',
  SKU_CATEGORY: 'SKU Category',
  COMPONENT: 'Component Product Code',
  COMPONENT_QTY: 'Component Quantity',
  UPDATED: 'Updated',
} as const;

/** Columns the sync cannot work without (a download missing one is refused). */
export const ITEM_MASTER_REQUIRED: readonly string[] = [
  ITEM_MASTER_COLUMNS.CODE, ITEM_MASTER_COLUMNS.NAME, ITEM_MASTER_COLUMNS.ENABLED, ITEM_MASTER_COLUMNS.TYPE, ITEM_MASTER_COLUMNS.MRP,
  ITEM_MASTER_COLUMNS.EAN, ITEM_MASTER_COLUMNS.GST, ITEM_MASTER_COLUMNS.BRAND, ITEM_MASTER_COLUMNS.COMPONENT, ITEM_MASTER_COLUMNS.COMPONENT_QTY,
];

export const UNIWARE_SKU_SYNC = {
  /**
   * The export job's Facility header: must be a real facility (owner, 2026-12-01: with TEST_FACILITY Uniware CANCELLED
   * the job). The Item Master is the same whatever the facility.
   */
  FACILITY: 'mCaff_Gurgaon2',
  /** POST /services/rest/v1/export/job/create body (frequency ONETIME is added by the client). */
  EXPORT: {
    exportJobTypeName: 'Item Master',
    exportColums: [
      'skuCode', 'itemName', 'categoryCode', 'category', 'brand', 'MRP', 'ean', 'hsn', 'taxTypeCode', 'gstTaxTypeCode', 'enabled', 'type',
      'skuType', 'itemType_SKU_Category', 'componentProductCode', 'componentQuantity', 'updated',
    ],
    exportFilters: [] as { id: string }[],
  },
  /** Item Master "Type" of a combo. */
  BUNDLE: 'BUNDLE',
  /** master_skus.product_type of a new BUNDLE (as masters-import skuRowFrom writes it). */
  COMBO_PRODUCT_TYPE: 'Combo',
  /** IST time of the nightly run; a server down then catches up until END_HOUR the same day, else the next day. */
  NIGHTLY_IST: { HOUR: 7, MINUTE: 30, END_HOUR: 11 },
  /** A failed nightly run is tried again the same morning after so many minutes, then given up until the next day. */
  NIGHTLY_RETRY_MINUTES: [5, 15, 30, 60],
  IST_OFFSET_MINUTES: 330,
  CHECK_EVERY_MS: 60_000,
  /** app_state key: the IST day the nightly run was last done (lastDate) and today's tries. */
  NIGHTLY_KEY: 'uniware-sku-sync:nightly',
  BY_NIGHTLY: 'nightly',
  /** A run row still "running" after this long is a crashed run: it no longer blocks a new one. */
  STALE_RUNNING_MS: 2 * 60 * 60 * 1000,
  /** Entries kept per list in a run's report (the counts are always exact). */
  REPORT_LIST_MAX: 5000,
  /** Runs shown by the status route. */
  RUNS_LISTED: 10,
  /**
   * Item details step (2026-12-09, owner: Uniware owns dimensions / weight / shelf life / expiry rule): after an apply
   * run, catalog/itemType/get for the SKUs the run added or changed, those without details, and REFRESH_PER_RUN of the
   * oldest (so all ~4,000 are re-read about weekly). CONCURRENCY parallel calls.
   */
  DETAILS: { REFRESH_PER_RUN: 600, CONCURRENCY: 4 },
  ROUTES: { STATUS: '/data-sync/uniware-skus', RUN: '/data-sync/uniware-skus', RUN_ONE: '/data-sync/uniware-skus/runs/:id' },
  BODY: { MODE: 'mode' },
  /** A Pre-FG database name read by the report (env UNIWARE_SYNC_PREFG_DB): a plain identifier only. */
  DB_NAME_RE: /^[A-Za-z0-9_]{1,64}$/,
} as const;

/*
 * Pre-FG SKU rule (owner, accepted 2026-12-02; erp-common-db/05_prefg_sku_rule.cjs, ported as prefgClass in
 * modules/uniware-sku-sync/prefg-rule.ts). Pre-FG takes simple, enabled finished goods of a known code shape; market
 * variants are left out; codes of an unknown shape go to a review list. Checked in this order.
 */
export const PREFG_SKU_RULE = {
  /** Category Names that are never finished goods. */
  OUT_CATEGORIES: ['PACKAGING_MATERIAL', 'DRY'] as readonly string[],
  /** Excluded words anywhere in the code. */
  EXCLUDED_RE: /(CMB|COMB|DRY|PMRAW|RMRAW|PMUBC|PMM|KITBOX|KTBX|TBOX|STICKER|STKR|CARD|MERCH|TOOL|POUCH|SHIPPER|SHPR|TAPE|TRAY|CRTN|BROCHURE|TEST|DUMMY|_BOX$)/i,
  /** Known finished-good code shapes (from the 334 SKUs Pre-FG holds). */
  FG_RE: /^(\d*S?MCAF\d|MCF(MUBX|MUWB|GKIT)\d|HYP(MUBX|MUWB|FUBX|GKIT|SCMB)\d|DND(MUBX|MUWB)\d|MGKIT)/i,
  /** Market / channel variants. */
  MARKET_RE: /_(INT|NEPAL|GCC|UAE|OFFLINE|USA[_A-Z0-9]*)(_|$)/i,
} as const;

export const PREFG_SKU_CLASS = {
  IN: 'in',
  MARKET: 'market',
  REVIEW: 'review:unknown-shape',
  OUT_BUNDLE: 'out:bundle',
  OUT_CATEGORY: 'out:category',
  OUT_WORD: 'out:word',
} as const;
export type PrefgSkuClass = (typeof PREFG_SKU_CLASS)[keyof typeof PREFG_SKU_CLASS];
