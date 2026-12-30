/*
 * Database: which databases the app may use, the table names, and the fixed value lists (MySQL ENUMs) of the tables.
 * The first tables came from Final_Schema/final_schema.sql (Baseline migration); since 2026-10-09 every schema change is a
 * TypeORM migration in src/migrations, generated from the entities (src/entities/) and run by the user.
 */

/**
 * Databases the app may connect to: our dev and prod databases (+ the test one). A safety net: the DB login can also reach
 * other schemas (inv, prefg ...), so the connection is refused for any database not listed here. mcaff_postfg_prod added
 * 2026-11-11 (first prod deploy, 326f9e6, was refused with DB_NOT_ALLOWED; PROD_CHECKLIST 2).
 * TEST_DATABASE is used only by `npm test` (user, 2026-10-25): the tests refuse any other database.
 */
export const TEST_DATABASE = 'mcaff_postfg_test';
/** Hosts the test database may be on (the laptop's local MySQL, the CI job's MySQL service). */
export const TEST_DB_HOSTS: readonly string[] = ['127.0.0.1', 'localhost'];
export const ALLOWED_DATABASES: readonly string[] = ['mcaff_postfg_dev', 'mcaff_postfg_prod', TEST_DATABASE];

/**
 * PEPIMS's database: masters:load --pepims READS its master tables (inside START TRANSACTION READ ONLY, separate
 * connection). The app never writes to it and never connects to it otherwise.
 */
export const PEPIMS_DATABASE = 'mcaff_inv';

/** PEPIMS's master tables (mcaff_inv), as its Sequelize models name them. */
export const PEPIMS_TABLES = {
  FACILITY: 'facility_masters',
  COURIER_PARTNER: 'courier_partner_masters',
  COURIER_RATES: 'courier_rate_masters',
  STATUS: 'status_masters',
  APPOINTMENT_REMARKS: 'appointment_remark_masters',
  CHANNEL_LOCATION: 'channel_location_masters',
} as const;

/** Table names, exactly as in final_schema.sql. Never schema-qualified: queries always go to the connected database. */
export const TABLES = {
  CHANNEL_API_SYNC: 'channel_api_sync',
  MASTER_CHANNELS: 'master_channels',
  MASTER_SKUS: 'master_skus',
  MASTER_CHANNEL_SKUS: 'master_channel_skus',
  DETAILS_CHANNELS: 'details_channels',
  MASTER_PURCHASE_ORDERS: 'master_purchase_orders',
  DETAILS_PURCHASE_ORDERS: 'details_purchase_orders',
  SALE_ORDER_CODE_COUNTER: 'sale_order_code_counter',
  PO_UPLOADS: 'po_uploads',
  PO_UNIWARE_STATE: 'po_uniware_state',
  PO_ISSUES: 'po_issues',
  PO_ISSUE_ACTIONS: 'po_issue_actions',
  PO_REVIEW_SUBMISSIONS: 'po_review_submissions',
  PO_PRICE_DIFFERENCES: 'po_price_differences',
  /** A rejected PO sent back to In Review to be fixed and approved after all (2026-11-03). */
  PO_REOPENS: 'po_reopens',
  // Login and page access (2026-10-09, prefg's shape; created by our migration).
  USERS: 'users',
  USER_ROLES: 'user_roles',
  ROLES: 'roles',
  PAGE_PERMISSIONS: 'page_permissions',
  USER_PAGE_PERMISSIONS: 'user_page_permissions',
  SESSIONS: 'sessions',
  SESSION_HISTORY: 'session_history',
  ACTIVITY_LOG: 'activity_log',
  // PO Overview masters + links (2026-10-14, PEPIMS's master sheets in our shape; created by our migration).
  MASTER_FACILITIES: 'master_facilities',
  MASTER_COURIER_PARTNERS: 'master_courier_partners',
  MASTER_COURIER_RATES: 'master_courier_rates',
  MASTER_SHIPMENT_STATUSES: 'master_shipment_statuses',
  MASTER_FINAL_STATUS_MAP: 'master_final_status_map',
  MASTER_APPOINTMENT_REMARKS: 'master_appointment_remarks',
  /** One row per Indian pincode: city + state (2026-12-08, constants/pincodes.ts). */
  MASTER_PINCODES: 'master_pincodes',
  SHIPMENT_LOGS: 'shipment_logs',
  // PO Overview team access (2026-10-14): what each team may do per column group, and each person's facilities.
  TEAM_COLUMN_ACCESS: 'team_column_access',
  USER_FACILITIES: 'user_facilities',
  // In-transit stock (2026-10-15): every report build and connector fetch.
  INTRANSIT_RUNS: 'intransit_runs',
  // In-transit masters (2026-10-22): the parts of each combo (Split1 / Split2).
  MASTER_SKU_COMPONENTS: 'master_sku_components',
  // Temporary home of the in-transit Channel SKU Mapping (2026-10-22), until merged into master_channel_skus.
  INTRANSIT_CHANNEL_SKU_MAP: 'intransit_channel_sku_map',
  // Every change of an in-transit master in the database (2026-10-25).
  INTRANSIT_MASTER_CHANGES: 'intransit_master_changes',
  // Who changed what in the 5 Masters tabs (2026-10-28): one row per changed field, read by the History button.
  MASTER_CHANGE_LOGS: 'master_change_logs',
  // Inbound plan + shipment tracking (2026-10-19, constants/inbound.ts).
  // Feedback (2026-10-29, constants/feedback.ts): items, the people added to each, images (S3), comments + changes.
  FEEDBACK_ITEMS: 'feedback_items',
  FEEDBACK_MEMBERS: 'feedback_members',
  FEEDBACK_IMAGES: 'feedback_images',
  FEEDBACK_COMMENTS: 'feedback_comments',
  // Feedback notifications (2026-11-06): the bell in the top bar (assigned, added, comment).
  FEEDBACK_NOTIFICATIONS: 'feedback_notifications',
  // Margin changes waiting for the two approvals (2026-11-06, constants/margin-approval.ts).
  MARGIN_CHANGE_REQUESTS: 'margin_change_requests',
  // Create in Uniware (2026-11-09, constants/uniware-create.ts): one row per request to create a PO's sale order.
  UNIWARE_CREATES: 'uniware_creates',
  UNIWARE_CANCELS: 'uniware_cancels',
  // Facility selection (2026-12-24, constants/facility-pick.ts): a PO shipped from another warehouse than its master's.
  PO_FACILITY_EXCEPTIONS: 'po_facility_exceptions',
  // POs punched in Uniware outside POST_FG (2026-11-25, constants/uniware-outside.ts): one row per match found.
  UNIWARE_OUTSIDE_ORDERS: 'uniware_outside_orders',
  // Notices (2026-11-10, constants/notices.ts): one-way notes in the bell, kept 2 days; seen = newest notice id per person.
  NOTICES: 'notices',
  NOTICE_SEEN: 'notice_seen',
  NOTICE_READS: 'notice_reads',
  // Web Push (2026-12-16, constants/notices.ts NOTICES.PUSH): one row per browser that turned on pop-ups with POST FG closed.
  PUSH_SUBSCRIPTIONS: 'push_subscriptions',
  // D2C Repunching (2026-12-17, constants/d2c-repunch.ts): copies of the warehouse's repunch data (night copy) + the
  // console's own attempts / runs + the old Google Sheet history.
  D2C_REPUNCH_ORDERS: 'd2c_repunch_orders',
  D2C_REPUNCH_TRACKING: 'd2c_repunch_tracking',
  D2C_REPUNCH_REFUNDS: 'd2c_repunch_refunds',
  D2C_REPUNCH_COURIER_GROUPS: 'd2c_repunch_courier_groups',
  D2C_REPUNCH_SHEET_LOG: 'd2c_repunch_sheet_log',
  D2C_REPUNCH_RUNS: 'd2c_repunch_runs',
  D2C_REPUNCH_LOG: 'd2c_repunch_log',
  // Bulk Orders portal (2026-11-11, constants/bulk-orders.ts): Marketing / Institutional orders, their lines, saved
  // delivery locations and the PO number counter (MKT-2026-0001 / INST-2026-0001).
  BULK_ORDERS: 'bulk_orders',
  BULK_ORDER_LINES: 'bulk_order_lines',
  BULK_ORDER_RECEIVERS: 'bulk_order_receivers',
  BULK_INSTITUTION_CUSTOMERS: 'bulk_institution_customers',
  BULK_INSTITUTION_CUSTOMER_ADDRESSES: 'bulk_institution_customer_addresses',
  BULK_BUYER_ORGS: 'bulk_buyer_orgs',
  BULK_BUYER_ORG_USERS: 'bulk_buyer_org_users',
  BULK_LOCATIONS: 'bulk_locations',
  BULK_ORDER_COUNTERS: 'bulk_order_counters',
  // Bulk Orders step 2 (2026-11-11): the timeline of an order (created, edited, cancelled, approved with changes, rejected).
  BULK_ORDER_EVENTS: 'bulk_order_events',
  BULK_ORDER_DOCUMENTS: 'bulk_order_documents',
  BULK_TYPE_SETTINGS: 'bulk_type_settings',
  // Bulk Orders step 3b (2026-11-12): customers our team processed (institution + Uniware channel / customer code).
  BULK_CUSTOMERS: 'bulk_customers',
  // 2026-12-02 (user, Downloads/table.tsv): department + use (Marketing / Compensation) + brand -> the Uniware channel.
  BULK_TYPE_CHANNELS: 'bulk_type_channels',
  // Gmail intake (2026-10-29, constants/gmail-intake.ts): each labelled email's channel once read; catch-ups as rows.
  GMAIL_MESSAGES: 'gmail_messages',
  INTAKE_CATCHUPS: 'intake_catchups',
  // Channel pulls (2026-10-30): what a robot fetched (Flipkart consignments), before / when it became a PO.
  CHANNEL_PULL_ITEMS: 'channel_pull_items',
  INBOUND_PLANS: 'inbound_plans',
  INBOUND_SHIPMENTS: 'inbound_shipments',
  INBOUND_SHIPMENT_LINES: 'inbound_shipment_lines',
  INBOUND_SHIPMENT_EVENTS: 'inbound_shipment_events',
  INBOUND_STATUS_LIMITS: 'inbound_status_limits',
  /** PO verification before the Uniware CSV (2026-10-22; constants/po-verify.ts). */
  PO_VERIFICATIONS: 'po_verifications',
  /** The verify switch per channel (2026-10-22). */
  PO_VERIFY_CHANNEL_SETTINGS: 'po_verify_channel_settings',
  /** Manual upload queue (2026-10-22; constants/manual-upload.ts). */
  MANUAL_UPLOADS: 'manual_uploads',
  /** PO intake ON / OFF + limit per day per channel (2026-10-23; constants/intake.ts). */
  CHANNEL_INTAKE_SETTINGS: 'channel_intake_settings',
  /** Every stored email / API / manual PO folder, PO or not (2026-10-23; constants/local-storage.ts). */
  INTAKE_EMAILS: 'intake_emails',
  /** Small server state kept across deploys, e.g. the Gmail sync point and the in-transit caches (2026-10-23). */
  APP_STATE: 'app_state',
  /** Mailing lists (2026-10-30; constants/mail-lists.ts): a mail switched on / off, and who gets each mail. */
  MAIL_LIST_SETTINGS: 'mail_list_settings',
  MAIL_RECIPIENTS: 'mail_recipients',
  /** D2C internal transfers (2026-11-03; constants/d2c-transfers.ts): one row per Uniware invoice / package of a transfer. */
  PO_INVOICES: 'po_invoices',
  /** D2C internal transfers (2026-11-03): Uniware channel / customer / vendor codes per route (sending facility + transfer location). */
  D2C_TRANSFER_ROUTES: 'd2c_transfer_routes',
  /**
   * PEPIMS -> prod migration + sync (2026-11-16; constants/po-group.ts): which PEPIMS PO / line a row of ours is, and the
   * values both sides had at the last sync (so the sync knows which side changed a field).
   */
  PEPIMS_SYNC_LINKS: 'pepims_sync_links',
  PEPIMS_SYNC_LINE_LINKS: 'pepims_sync_line_links',
  /*
   * Shared master registry (2026-12-02, owner; Release A of the ERP common masters merger, constants/common-registry.ts):
   * LOCAL tables in this schema now; later a DB script makes each a VIEW onto the same-named table in pep_erp (same
   * columns), so the code works unchanged. Created by migration CommonRegistry, never by TypeORM (synchronize: false).
   */
  COMMON_USERS: 'common_users',
  COMMON_USER_APP_MAP: 'common_user_app_map',
  COMMON_SKUS: 'common_skus',
  COMMON_FACILITIES: 'common_facilities',
  COMMON_FACILITY_ENTITIES: 'common_facility_entities',
  COMMON_BRAND_ALIASES: 'common_brand_aliases',
  COMMON_TAX_CLASS_MAP: 'common_tax_class_map',
  /** Full Uniware item (catalog/itemType/get) per registry SKU, written by the Uniware SKU sync (2026-12-09). */
  COMMON_SKU_UNIWARE_DETAILS: 'common_sku_uniware_details',
  /** One row per SKU event (added / changed, by source and run), 2026-12-14. */
  HISTORY_DETAILS_SKUS: 'history_details_skus',
  /** Uniware Item Master -> SKU sync (2026-12-02, constants/uniware-sku-sync.ts): one row per run, with its report. */
  UNIWARE_SKU_SYNC_RUNS: 'uniware_sku_sync_runs',
  /**
   * Open PO Working masters (2026-12-02; constants/po-working.ts). NEW tables only (user: never change an existing table
   * for this feature; revert = drop them): they point at master_channels / master_facilities / master_skus by id.
   */
  OPW_CHANNEL_RULES: 'opw_channel_rules',
  OPW_WAREHOUSES: 'opw_warehouses',
  OPW_RATE_CITIES: 'opw_rate_cities',
  OPW_LANES: 'opw_lanes',
  OPW_PINCODE_RATE_CITIES: 'opw_pincode_rate_cities',
  OPW_CITY_RATE_CITIES: 'opw_city_rate_cities',
  OPW_SKU_PACKS: 'opw_sku_packs',
  OPW_CHANGE_LOGS: 'opw_change_logs',
  OPW_VIRTUAL_STOCK: 'opw_virtual_stock',
  OPW_SKU_REMARKS: 'opw_sku_remarks',
  /** 2026-12-08: days to move stock from one warehouse to another (PM: depends on location). */
  OPW_TRANSFER_DAYS: 'opw_transfer_days',
  OPW_STOCK_LOADS: 'opw_stock_loads',
  OPW_STOCK_BATCHES: 'opw_stock_batches',
  OPW_STOCK_SKUS: 'opw_stock_skus',
  OPW_SO_LINES: 'opw_so_lines',
  OPW_SO_CLOSED_POS: 'opw_so_closed_pos',
  OPW_PURCHASE_LINES: 'opw_purchase_lines',
  OPW_ENGINE_RUNS: 'opw_engine_runs',
  OPW_ENGINE_POS: 'opw_engine_pos',
  OPW_FINAL_ACTIONS: 'opw_final_actions',
  OPW_PO_ESCALATIONS: 'opw_po_escalations',
  OPW_PO_DATE_EDITS: 'opw_po_date_edits',
  OPW_MFG_REQUESTS: 'opw_mfg_requests',
  OPW_TRANSFER_REQUESTS: 'opw_transfer_requests',
  OPW_FINAL_ACTION_SKUS: 'opw_final_action_skus',
  OPW_PICKLISTS: 'opw_picklists',
} as const;

/** master_sku_components.stage: which split file a combo's parts come from (the report splits in two stages). */
export const SKU_COMPONENT_STAGE = { SPLIT1: 'split1', SPLIT2: 'split2' } as const;
export type SkuComponentStage = (typeof SKU_COMPONENT_STAGE)[keyof typeof SKU_COMPONENT_STAGE];

/** TypeORM's own record of which migrations have run. */
export const MIGRATIONS_TABLE = 'migrations';

/** users.status */
export const USER_STATUS = { ACTIVE: 'active', INACTIVE: 'inactive' } as const;
export type UserStatus = (typeof USER_STATUS)[keyof typeof USER_STATUS];

/** page_permissions / user_page_permissions.access_level (most to least: editor > viewer > none). */
export const ACCESS_LEVEL = { NONE: 'none', VIEWER: 'viewer', EDITOR: 'editor' } as const;
export type AccessLevel = (typeof ACCESS_LEVEL)[keyof typeof ACCESS_LEVEL];

/** sessions.device_type */
export const DEVICE_TYPE = { WEB: 'web', MOBILE: 'mobile', TABLET: 'tablet', API: 'api' } as const;
export type DeviceType = (typeof DEVICE_TYPE)[keyof typeof DEVICE_TYPE];

/** session_history.event */
export const SESSION_EVENT = {
  LOGIN: 'login',
  LOGOUT: 'logout',
  EXPIRED: 'expired',
  REVOKED: 'revoked',
  TOKEN_REFRESHED: 'token_refreshed',
} as const;
export type SessionEvent = (typeof SESSION_EVENT)[keyof typeof SESSION_EVENT];

/** po_uploads.source: by email, uploaded by a person on the frontend, or sent by another system through the API. */
/** bulk (2026-11-12): a Bulk Orders portal order our team processed into a sale order (constants/bulk-orders.ts BULK_SALE). */
export const UPLOAD_SOURCE = { EMAIL: 'email', MANUAL: 'manual', API: 'api', BULK: 'bulk' } as const;
export type UploadSource = (typeof UPLOAD_SOURCE)[keyof typeof UPLOAD_SOURCE];

/** po_uploads.ocr_status */
export const UPLOAD_OCR_STATUS = {
  PENDING: 'pending',
  RUNNING: 'running',
  SUCCESS: 'success',
  ISSUE: 'issue',
  ERROR: 'error',
} as const;
export type UploadOcrStatus = (typeof UPLOAD_OCR_STATUS)[keyof typeof UPLOAD_OCR_STATUS];

/** po_uploads.status */
export const UPLOAD_STATUS = {
  QUEUED: 'queued',
  EXTRACTING: 'extracting',
  NEEDS_REVIEW: 'needs_review',
  /** The reviewer fixed every issue and submitted it; waits for an admin on the Approvals page (2026-10-15). */
  PENDING_APPROVAL: 'pending_approval',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  REJECTED: 'rejected',
  FAILED: 'failed',
  /** Received and stored, waiting: its channel is OFF or over its limit today (constants/intake.ts, 2026-10-23). */
  HELD: 'held',
} as const;
export type UploadStatus = (typeof UPLOAD_STATUS)[keyof typeof UPLOAD_STATUS];

/** po_issues.issue_type */
export const ISSUE_TYPE = {
  OCR_ISSUE: 'OCR_ISSUE',
  DUPLICATE_PO: 'DUPLICATE_PO',
  LOCATION_NOT_MAPPED: 'LOCATION_NOT_MAPPED',
  SKU_NOT_MAPPED: 'SKU_NOT_MAPPED',
  PRICE_MISMATCH: 'PRICE_MISMATCH',
  MRP_MISMATCH: 'MRP_MISMATCH',
  QTY_MISMATCH: 'QTY_MISMATCH',
  TOTAL_MISMATCH: 'TOTAL_MISMATCH',
  PO_EXPIRED: 'PO_EXPIRED',
  OTHER: 'OTHER',
  /** The PO is billed to one of our warehouses (its GSTIN) but its location is mapped to another (2026-11-06). */
  ADDRESS_MISMATCH: 'ADDRESS_MISMATCH',
} as const;
export type IssueType = (typeof ISSUE_TYPE)[keyof typeof ISSUE_TYPE];

/** po_issues.status */
export const ISSUE_STATUS = { OPEN: 'open', APPROVED: 'approved', REJECTED: 'rejected' } as const;
export type IssueStatus = (typeof ISSUE_STATUS)[keyof typeof ISSUE_STATUS];

/** po_issue_actions.action_by / po_issues.resolved_by for what the app does by itself (raise, auto-close). */
export const SYSTEM_ACTOR = 'system';

/** po_review_submissions.type: a reviewer's fixes waiting for an approver, or a reviewer's direct reject (kept so who
 *  rejected which PO and why can be listed later; user, 2026-10-15). */
export const REVIEW_SUBMISSION_TYPE = { APPROVAL: 'approval', REVIEWER_REJECT: 'reviewer_reject' } as const;
export type ReviewSubmissionType = (typeof REVIEW_SUBMISSION_TYPE)[keyof typeof REVIEW_SUBMISSION_TYPE];

/** po_review_submissions.status. returned = the PO no longer passed the checks when approved (e.g. a master changed):
 *  it went back to In Review by itself with the reason (self-healing), no approver action needed. */
export const REVIEW_SUBMISSION_STATUS = { PENDING: 'pending', APPROVED: 'approved', REJECTED: 'rejected', RETURNED: 'returned' } as const;
export type ReviewSubmissionStatus = (typeof REVIEW_SUBMISSION_STATUS)[keyof typeof REVIEW_SUBMISSION_STATUS];

/** po_issue_actions.action */
export const ISSUE_ACTION = {
  CREATED: 'created',
  ASSIGNED: 'assigned',
  COMMENTED: 'commented',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  REOPENED: 'reopened',
} as const;
export type IssueAction = (typeof ISSUE_ACTION)[keyof typeof ISSUE_ACTION];

/*
 * PO Overview masters (2026-10-14). ENUM only for the lists the app itself defines; business lists (status values,
 * transporters, remarks, facilities) are rows of master tables, so ops can change them without a migration.
 */

/** master_shipment_statuses.stage: the three status columns of master_purchase_orders. */
export const STATUS_STAGE = { PLANNING: 'planning', WAREHOUSE: 'warehouse', LOGISTICS: 'logistics' } as const;
export type StatusStage = (typeof STATUS_STAGE)[keyof typeof STATUS_STAGE];

/** <master>.source: where a master row came from (PEPIMS's tables, a Uniware export, or typed in). */
export const MASTER_SOURCE = { PEPIMS: 'pepims', UNIWARE: 'uniware', MANUAL: 'manual' } as const;
export type MasterSource = (typeof MASTER_SOURCE)[keyof typeof MASTER_SOURCE];

/** master_appointment_remarks.list: which dropdown the remark belongs to (PEPIMS's three remark lists). */
export const REMARK_LIST = { APPOINTMENT_CHANGE: 'appointment_change', RTO: 'rto', REJECTION: 'rejection' } as const;
export type RemarkList = (typeof REMARK_LIST)[keyof typeof REMARK_LIST];

/** master_purchase_orders.statusActive ("Status (Active/Inactive)" in PEPIMS). */
export const PO_ACTIVE_STATUS = { ACTIVE: 'Active', INACTIVE: 'Inactive' } as const;
export type PoActiveStatus = (typeof PO_ACTIVE_STATUS)[keyof typeof PO_ACTIVE_STATUS];

/** shipment_logs.action: what was done to the shipment (one row per changed field, or one row for the action). */
export const SHIPMENT_LOG_ACTION = {
  CREATED: 'created',
  FIELD_CHANGED: 'field_changed',
  BULK_UPDATE: 'bulk_update',
  LINE_QTY_REQUESTED: 'line_qty_requested',
  LINE_QTY_APPROVED: 'line_qty_approved',
  LINE_QTY_REJECTED: 'line_qty_rejected',
  /** The sale order CSV was uploaded into Uniware (marked by a person; 2026-10-19), or that mark was removed. */
  UNIWARE_UPLOADED: 'uniware_uploaded',
  UNIWARE_UPLOAD_UNDONE: 'uniware_upload_undone',
  /*
   * D2C internal transfers (2026-11-03): written only for transfer rows (master_purchase_orders.transferCode NOT NULL);
   * field edits of a draft reuse field_changed.
   */
  STAGE_CHANGED: 'stage_changed',
  SO_REQUESTED: 'so_requested',
  SO_CREATED: 'so_created',
  SO_FAILED: 'so_failed',
  STOCK_WARNING: 'stock_warning',
  CANCELLED: 'cancelled',
  BALANCE_CLOSED: 'balance_closed',
  EXPIRY_CHANGED: 'expiry_changed',
  LINE_ADDED: 'line_added',
  LINE_REMOVED: 'line_removed',
  INVOICE_SEEN: 'invoice_seen',
  INWARD_PO_REQUESTED: 'inward_po_requested',
  INWARD_PO_CREATED: 'inward_po_created',
  INWARD_PO_FAILED: 'inward_po_failed',
  GRN_RECEIVED: 'grn_received',
  VARIANCE_REASON: 'variance_reason',
  SYNC_ERROR: 'sync_error',
} as const;
export type ShipmentLogAction = (typeof SHIPMENT_LOG_ACTION)[keyof typeof SHIPMENT_LOG_ACTION];

/** shipment_logs.source: where the action came from. */
export const SHIPMENT_LOG_SOURCE = {
  SCREEN: 'screen',
  BULK_CSV: 'bulk_csv',
  PIPELINE: 'pipeline',
  REVIEW: 'review',
  SCRIPT: 'script',
  /** D2C internal transfers (2026-11-03): the tool called Uniware (TOOL · API), Uniware's own change (sync), the app itself. */
  TOOL_API: 'tool_api',
  UNIWARE: 'uniware',
  SYSTEM: 'system',
} as const;
export type ShipmentLogSource = (typeof SHIPMENT_LOG_SOURCE)[keyof typeof SHIPMENT_LOG_SOURCE];

/**
 * master_change_logs (2026-10-28, user: "log every change in the masters so anyone can see who changed it from the
 * History button"): which master a row belongs to = the 5 Masters tabs.
 */
export const MASTER_LOG_TYPE = {
  PEP_SKU: 'pep_sku',
  CHANNEL_SKU: 'channel_sku',
  CHANNEL: 'channel',
  LOCATION: 'location',
  FACILITY: 'facility',
  /** D2C internal transfers (2026-11-03): a route of d2c_transfer_routes (Masters > Warehouses grid). */
  TRANSFER_ROUTE: 'transfer_route',
} as const;
export type MasterLogType = (typeof MASTER_LOG_TYPE)[keyof typeof MASTER_LOG_TYPE];

/** master_change_logs.action */
export const MASTER_LOG_ACTION = {
  /** The row was added (one row, new_value = every value it was added with). */
  CREATED: 'created',
  FIELD_CHANGED: 'field_changed',
  DEACTIVATED: 'deactivated',
  ACTIVATED: 'activated',
  /** The whole master was reloaded from files (npm run masters:replace): one summary row per master, no row id. */
  REPLACED: 'replaced',
} as const;
export type MasterLogAction = (typeof MASTER_LOG_ACTION)[keyof typeof MASTER_LOG_ACTION];

/** master_change_logs.source: where the change came from. */
export const MASTER_LOG_SOURCE = {
  SCREEN: 'screen',
  SCRIPT: 'script',
} as const;
export type MasterLogSource = (typeof MASTER_LOG_SOURCE)[keyof typeof MASTER_LOG_SOURCE];
