/*
 * D2C internal transfers (2026-11-03; plan d2c-internal-transfers v3 + the user's answers appended to it): stock moved
 * between our own warehouses through Uniware (sale order at the dispatch facility -> invoice -> inward PO at the
 * receiving facility -> GRN). A transfer is a master_purchase_orders row with transferCode NOT NULL; its invoices are
 * po_invoices rows. Transfers are NOT shown on PO Overview (user, 2026-11-02).
 */

/** Transfer types (d2c:settings.types starts with these) and the tag each puts before the serial in the reference ID. */
export const D2C_TRANSFER_TYPE = { REGULAR: 'Regular', INTERNAL: 'Internal', FREEBEE: 'Freebee', DRY: 'Dry' } as const;
export const D2C_REFERENCE_TAG: Record<string, string> = {
  [D2C_TRANSFER_TYPE.REGULAR]: '',
  [D2C_TRANSFER_TYPE.INTERNAL]: 'Int',
  [D2C_TRANSFER_TYPE.FREEBEE]: 'Freebee',
  // 2026-12-16 (user): Dry transfers, e.g. MUM_WAREHOUSE2|16Dec2026|Dry3
  [D2C_TRANSFER_TYPE.DRY]: 'Dry',
};

/**
 * The usual priorities, most urgent first (user, 2026-11-17: P0 added, and any other text is allowed too, up to
 * D2C_LIMITS.PRIORITY_MAX). Lists sort these first in this order, then any other priority A-Z (d2cPriorityOrderSql).
 */
export const D2C_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export const D2C_DEFAULT_PRIORITY = 'P2';

/** ORDER BY terms for a transfer priority column: none last, the usual ones in their order, then others A-Z. */
export const d2cPriorityOrderSql = (col: string): string => {
  const known = D2C_PRIORITIES.map((p) => `'${p}'`).join(', ');
  return `${col} IS NULL, FIELD(${col}, ${known}) = 0, FIELD(${col}, ${known}), ${col}`;
};

/** The 5 transfer channels as PEPIMS names them (d2c:settings.channels starts with these). */
export const D2C_CHANNELS = ['McaffeineB2C', 'HYP_Website', 'GGN_WAREHOUSE', 'MUM_WAREHOUSE2', 'KOL_WAREHOUSE'] as const;

/** master_purchase_orders.transferStage (plan 1.1). */
export const D2C_STAGE = {
  DRAFT: 'draft',
  SALE_ORDER: 'sale_order',
  PACKED: 'packed',
  READY_TO_SHIP: 'ready_to_ship',
  INVOICED: 'invoiced',
  PARTLY_DISPATCHED: 'partly_dispatched',
  DISPATCHED: 'dispatched',
  INWARD_PO_CREATED: 'inward_po_created',
  GRN: 'grn',
  CLOSED: 'closed',
  CANCELLED: 'cancelled',
} as const;
export type D2cStage = (typeof D2C_STAGE)[keyof typeof D2C_STAGE];

/** master_purchase_orders.soState and po_invoices.inward_po_state: a Uniware create request; null = not asked. */
export const D2C_REQUEST_STATE = { REQUESTED: 'requested', CREATED: 'created', FAILED: 'failed', UNKNOWN: 'unknown' } as const;
export type D2cRequestState = (typeof D2C_REQUEST_STATE)[keyof typeof D2C_REQUEST_STATE];

/**
 * master_purchase_orders.balanceClosedReason (user, 2026-11-03: nothing closes by itself on expiry, an expired transfer
 * is only flagged). The list is open: a varchar column, values only here.
 */
export const D2C_BALANCE_CLOSED_REASON = { CLOSE_SHORT: 'close_short', UNIWARE_CANCELLED: 'uniware_cancelled' } as const;

/** po_invoices.variance_reason */
export const D2C_VARIANCE_REASON = { SHORT_RECEIVED: 'short_received', DAMAGED: 'damaged', EXCESS: 'excess', OTHER: 'other' } as const;

/**
 * Prices sent to Uniware (user, 2026-11-03: today's practice, COGS is not used): SO price = 15% of MRP (tax included),
 * inward PO unit price = 1. GMV = MRP x qty, PO value = SO price x qty. An MRP below 1 (user, 2026-12-15: gift kits at
 * MRP 0.01 went out at price 0) is the SO price as it is, not 15% of it.
 */
export const D2C_PRICE = { SO_MRP_SHARE: 0.15, INWARD_PO_UNIT_PRICE: 1, FULL_MRP_BELOW: 1 } as const;

/** The share of MRP the SO price is: all of it below MRP 1, else 15% (2026-12-15). */
export const d2cSoMrpShare = (mrp: number): number => (mrp < D2C_PRICE.FULL_MRP_BELOW ? 1 : D2C_PRICE.SO_MRP_SHARE);

/** app_state rows of the feature (seeded by migration D2cTransfers1793800000000). */
export const D2C_STATE_KEY = {
  /** { byDate: { 'YYYY-MM-DD': n } }: reference ID serial per PO date. */
  REF_SERIAL: 'd2c:ref-serial',
  /** { month: '2627-11', last: n }: transfer code serial per month. */
  TRANSFER_CODE: 'd2c:transfer-code',
  /** { byDate: { 'YYYYMMDD': n } }: Uniware SO code serial per day (own counter, not sale_order_code_counter). */
  SO_SERIAL: 'd2c:so-serial',
  SETTINGS: 'd2c:settings',
  SYNC: 'd2c:sync',
  /** The Open Sale SKU Transfer mail runs (2026-12-09, open-sale/ledger.ts). */
  OPEN_SALE_MAIL: 'd2c:open-sale-mail',
  /** The saved Uniware web login (encrypted) for invoice PDFs (2026-12-09, uniware-docs/session.ts). */
  UNIWARE_WEB_SESSION: 'd2c:uniware-web-session',
  /** Invoice PDF attach runs: per-invoice tries / back-off + the last run (uniware-docs/attach.service.ts). */
  INVOICE_DOCS: 'd2c:invoice-docs',
  /** Prefix of one row per receiving facility: its inward POs made by hand in Uniware (2026-12-11, hand-po.ts). */
  HAND_PO_PREFIX: 'd2c:hand-po:',
  /** Packages with two live inward POs in Uniware (the tool's + one made by hand): open / resolved cases (2026-12-14, po-duplicates.ts). */
  PO_DUPLICATES: 'd2c:po-duplicates',
  /** Supplier lists auto-fix: pairs, today's add count, tried invoices, vendor lists (2026-12-15, vendor-items.ts). */
  VENDOR_ITEMS: 'd2c:vendor-items',
  /** What the migration inserted (channels, permission rows), for its down(). */
  MIGRATION: 'd2c:migration',
} as const;

/** d2c:settings as the migration seeds it. live = false: no Uniware writes except for testFacilities. */
export const D2C_DEFAULT_SETTINGS = {
  types: Object.values(D2C_TRANSFER_TYPE) as string[],
  channels: [...D2C_CHANNELS] as string[],
  defaultExpiryDays: 15,
  soNotFoundHours: 24,
  syncMinutes: 30,
  live: false,
  testFacilities: ['TEST_FACILITY'],
  cutoverDate: null as string | null,
};

export const D2C_CODE = {
  TRANSFER_PREFIX: 'IT',
  /** Transfer code serial: at least 3 digits (grows to 4 past 999 in a month). */
  TRANSFER_SERIAL_DIGITS: 3,
  /**
   * Uniware SO code: erp_int_<yyyymmdd><serial> (user 2026-12-02: one rule for every sale order code, int = internal
   * transfer; was erp_it_ from 2026-11-03). Own daily counter as before (app_state d2c:so-serial).
   */
  SO_PREFIX: 'erp_int_',
  /** Every prefix the tool has ever made: codes made before 2026-12-02 (erp_it_...) stay ours (inward POs, sync, feed). */
  OWN_SO_PREFIXES: ['erp_int_', 'erp_it_'],
  SO_SERIAL_DIGITS: 3,
} as const;

/** Month names of the reference ID (Nov). */
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const ymd = (date: string): [number, number, number] => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error(`not a YYYY-MM-DD date: ${date}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
};

/** Indian financial year of a date (April to March) as 4 digits: 2026-11-05 -> '2627', 2027-03-31 -> '2627'. */
export const d2cFinancialYear = (date: string): string => {
  const [y, mo] = ymd(date);
  const start = mo >= 4 ? y : y - 1;
  return `${String(start % 100).padStart(2, '0')}${String((start + 1) % 100).padStart(2, '0')}`;
};

/** Key of the transfer code counter for a date: '2627-11'. */
export const d2cTransferMonth = (date: string): string => `${d2cFinancialYear(date)}-${String(ymd(date)[1]).padStart(2, '0')}`;

/** Transfer ID: IT-<FY>-<MM>-<NNN>, e.g. IT-2627-11-004. */
export const d2cTransferCode = (date: string, serial: number): string =>
  `${D2C_CODE.TRANSFER_PREFIX}-${d2cTransferMonth(date)}-${String(serial).padStart(D2C_CODE.TRANSFER_SERIAL_DIGITS, '0')}`;

/**
 * Reference ID (decision 2): <receiving facility code>|<DD><Mon><YYYY>|<tag><serial>, e.g. mCaff_Kolkata3|05Nov2026|Int13.
 * Date = PO date; serial not padded; the facility code exactly as master_facilities.code.
 */
export const d2cReferenceId = (facilityCode: string, poDate: string, type: string, serial: number): string => {
  const [y, mo, d] = ymd(poDate);
  return `${facilityCode}|${String(d).padStart(2, '0')}${MONTH_SHORT[mo - 1]}${y}|${D2C_REFERENCE_TAG[type] ?? ''}${serial}`;
};

/**
 * Open Sale reference ID (user, 2026-12-09): <location PO prefix>|<DD><Mon><YYYY>|<NN>|<tag>, e.g.
 * mCaff_Mumbai2|09Dec2026|01|Op. NN = that location's serial of the PO date, 2 digits (100+ in full).
 */
export const d2cOpenSaleReferenceId = (prefix: string, poDate: string, serial: number, tag: string): string => {
  const [y, mo, d] = ymd(poDate);
  return `${prefix}|${String(d).padStart(2, '0')}${MONTH_SHORT[mo - 1]}${y}|${String(serial).padStart(2, '0')}|${tag}`;
};

/**
 * The tag of an uploaded transfer's generated reference (user, 2026-12-10: To|Date|Sno|first 2 letters of Priority):
 * the priority's first two letters / digits (other characters dropped); none -> 'NA'. P1 -> P1, "Super urgent!" -> Su.
 */
export const d2cPriorityRefTag = (priority: string | null | undefined): string =>
  (priority ?? '').replace(/[^A-Za-z0-9]+/g, '').slice(0, 2) || 'NA';

/** Uniware SO code: erp_int_<yyyymmdd><NNN>, e.g. erp_int_20261203001. A code is the tool's own when it starts with any OWN_SO_PREFIXES. */
export const isOwnD2cCode = (code: string): boolean => {
  const c = code.trim().toLowerCase();
  return D2C_CODE.OWN_SO_PREFIXES.some((p) => c.startsWith(p));
};

export const d2cSaleOrderCode = (date: string, serial: number): string =>
  `${D2C_CODE.SO_PREFIX}${date.replace(/-/g, '')}${String(serial).padStart(D2C_CODE.SO_SERIAL_DIGITS, '0')}`;

/** Inward PO code: <SO code>-<n>, n = the invoice's order within the transfer (1, 2 ...). */
export const d2cInwardPoCode = (soCode: string, n: number): string => `${soCode}-${n}`;

/** Masters edit (2026-11-03): master_facilities.allow_internal_transfer as the form shows it. */
export const D2C_ALLOW = { YES: 'Yes', NO: 'No' } as const;
/** Masters edit: length of the Uniware channel / customer / vendor code columns of d2c_transfer_routes. */
export const D2C_UNIWARE_CODE_MAX = 100;
/** Masters edit: length of details_channels.transfer_po_prefix. */
export const D2C_PO_PREFIX_MAX = 100;
/**
 * Masters edit form keys read only by D2C internal transfers (no PO check re-run after they change). The route's own
 * keys are not listed: a transfer route edit never re-checks POs (master-edit.service.ts).
 */
export const D2C_EDIT_KEYS = ['allowInternalTransfer', 'transferFacilityId', 'transferPoPrefix'] as const;

/*
 * Route codes (user's sheet "Need to add Vendor Code (1).xlsx", 2026-11-03; plan: "Updated route sheet", the sheet is
 * the truth, no manual fixes): the Uniware channel + customer depend on (sending facility, channel, location), the
 * vendor on (sending facility, receiving facility). A route may have 2+ Uniware channels (one row each). Loaded by
 * `npm run d2c:routes-load -- --file <xlsx>` into d2c_transfer_routes.
 * Sheet / column names: the first one found is used ("Updated Channel Code", else the older "Channel Code"; the vendor
 * sheet's receiving facility column is "Location", earlier "Facility").
 */
export const D2C_ROUTE_SHEET = {
  VENDOR: { names: ['Vendor Code'], sender: ['Sending Facility'], vendor: ['Vendor Code'], receiver: ['Location', 'Facility'] },
  CHANNEL: {
    names: ['Updated Channel Code', 'Channel Code'], uniwareChannel: ['Channel Type'], customerCode: ['Customer Code'], customerName: ['Customer Name'],
    channel: ['Channel'], location: ['Location'], sender: ['Facility'],
  },
} as const;

/**
 * Transfer location -> receiving facility code (user-approved mapping, 2026-11-03, point 4), per PEPIMS channel name.
 * Two names of the same place (Hyderabad / Hyderabad2 ...) are two locations with the same receiving facility.
 */
export const D2C_LOCATION_FACILITY: Record<string, Record<string, string>> = {
  McaffeineB2C: {
    Ahmedabad: 'mCaff_Ahmedabad', Bangalore2: 'mCaff_Bangalore2', Chennai: 'Mcaff_Chennai', DS_NCR_PD_MOTHERHUB: 'DS_NCR_PD_MOTHERHUB',
    DS_NCR_PD_OKHLAHUB_939: 'DS_NCR_PD_OKHLAHUB_939', Gurgaon3: 'mCaff_Gurgaon3', Guwahati: 'mCaff_Guwahati', 'Guwahati 2': 'mCaff_Guwahati2',
    Hyderabad: 'mCaff_Hyderabad2', Hyderabad2: 'mCaff_Hyderabad2', Hyderabad3: 'mCaff_Hyderabad3', Kolkata: 'mCaff_Kolkata2',
    Kolkata2: 'mCaff_Kolkata2', Kolkata3: 'mCaff_Kolkata3', Lucknow3: 'mCaff_Lucknow3', Mumbai2: 'mCaff_Mumbai2', Nagpur: 'Mcaff_Nagpur',
  },
  HYP_Website: {
    Ahmedabad: 'HYP_AHMD', Bangalore: 'HYP_SRBGLR', Chennai: 'HYP_SPCHN', Gurgaon: 'HYP_B2B_GGN', Gurgaon3: 'HYP_SRGGN', Guwahati: 'HYP_SRGWHT',
    'Guwahati 2': 'HYP_DLGWHT', Hyderabad: 'HYP_SRHYD', Hyderabad3: 'HYP_BYHYD', Kolkata: 'HYP_SRKOL', Lucknow: 'HYP_SRLOK2',
    Mumbai: 'HYP_B2B_MUM2', Mumbai2: 'mCaff_Mumbai2', Nagpur: 'HYP_DLNAG',
  },
  GGN_WAREHOUSE: { Gurgaon: 'GGN_WAREHOUSE' },
  MUM_WAREHOUSE2: { Mumbai: 'MUM_WAREHOUSE2' },
  KOL_WAREHOUSE: { Kolkata_MH: 'KOL_WAREHOUSE', Kolkata3: 'KOL_WAREHOUSE' },
};

/** PO number prefix of a transfer location: PEPIMS's PO_Format "PO Number" up to the first "|", over this many days. */
export const D2C_PO_PREFIX_DAYS = 90;

/*
 * Phase 3 (2026-11-03): create / read / edit transfers without Uniware (plan sections 1, 5.0-5.3, 8).
 */

/** master_purchase_orders status texts per stage (plan 1.5): written as plain values, no status master rows. */
export const D2C_STATUS_TEXT: Record<D2cStage, { planning: string; warehouse: string | null; logistics: string | null }> = {
  [D2C_STAGE.DRAFT]: { planning: 'Confirmed', warehouse: null, logistics: null },
  [D2C_STAGE.SALE_ORDER]: { planning: 'Confirmed', warehouse: 'Confirmed', logistics: null },
  [D2C_STAGE.PACKED]: { planning: 'Confirmed', warehouse: 'Packed', logistics: null },
  [D2C_STAGE.READY_TO_SHIP]: { planning: 'Confirmed', warehouse: 'RTS', logistics: null },
  [D2C_STAGE.INVOICED]: { planning: 'Confirmed', warehouse: 'RTS', logistics: null },
  [D2C_STAGE.PARTLY_DISPATCHED]: { planning: 'Confirmed', warehouse: 'Dispatched', logistics: 'Internal Transfer' },
  [D2C_STAGE.DISPATCHED]: { planning: 'Confirmed', warehouse: 'Dispatched', logistics: 'Internal Transfer' },
  [D2C_STAGE.INWARD_PO_CREATED]: { planning: 'Confirmed', warehouse: 'Dispatched', logistics: 'Internal Transfer' },
  [D2C_STAGE.GRN]: { planning: 'Confirmed', warehouse: 'Dispatched', logistics: 'Inward Done' },
  [D2C_STAGE.CLOSED]: { planning: 'Confirmed', warehouse: 'Dispatched', logistics: 'Inward Done' },
  [D2C_STAGE.CANCELLED]: { planning: 'Cancelled', warehouse: null, logistics: null },
};

/**
 * 2026-11-30 (user: D2C transfers on PO Overview, edited there like any PO in PEPIMS): the status values the tool
 * writes, in order, per column. A column holding anything else (Hold, ...) was set by a person and is never
 * overwritten; the tool only moves a column forward on its own ladder (as the channel PO Uniware sync).
 */
export const D2C_STATUS_LADDER: Record<'statusPlanning' | 'statusWarehouse' | 'statusLogistics', readonly string[]> = {
  statusPlanning: ['Confirmed', 'Cancelled'],
  statusWarehouse: ['Confirmed', 'Packed', 'RTS', 'Dispatched'],
  statusLogistics: ['Internal Transfer', 'Inward Done'],
};

/** Stages before anything left the dispatch warehouse ("open, not yet dispatched": the open-duplicate warning). */
export const D2C_UNDISPATCHED_STAGES: readonly string[] = [D2C_STAGE.DRAFT, D2C_STAGE.SALE_ORDER, D2C_STAGE.PACKED, D2C_STAGE.READY_TO_SHIP, D2C_STAGE.INVOICED];
/** Stages that end a transfer: no more expiry change. */
export const D2C_FINAL_STAGES: readonly string[] = [D2C_STAGE.CLOSED, D2C_STAGE.CANCELLED];

/** Sub-tabs of the page (plan 1.3): membership from facts, not from the stage alone. */
export const D2C_TAB = {
  DRAFT: 'draft',
  SALE_ORDERS: 'sale_orders',
  CREATE_INWARD_PO: 'create_inward_po',
  INWARD_POS: 'inward_pos',
  OVERVIEW: 'overview',
} as const;
export type D2cTab = (typeof D2C_TAB)[keyof typeof D2C_TAB];

/** Where a transfer came from: the source of its `created` log row. */
/** system (2026-12-09): made by the Open Sale SKU Transfer mail. */
export const D2C_SOURCE = { SCREEN: 'screen', BULK_CSV: 'bulk_csv', SYSTEM: 'system' } as const;

/** Source tags of the timeline (plan 2.4). */
export const D2C_SOURCE_TAG: Record<string, string> = {
  screen: 'TOOL', bulk_csv: 'TOOL', tool_api: 'TOOL · API', uniware: 'UNIWARE', system: 'SYSTEM',
};

/**
 * Upload columns (user, 2026-12-10: Date | To | From | SKU | Qty | Priority | Remark | Separate). Each field has its
 * label (template header + messages) and the other names it is read under: headers are compared lower case, letters
 * and digits only, so old files (PEPIMS columns: Location, Dispatch Location, PO Date, SKU Code, ...) still read.
 * Fields with template: false are read when present but not offered. PO Number is not read (always generated).
 * Channel (back 2026-12-16, user: not every transfer is McaffeineB2C): optional; blank = D2C_UPLOAD_CHANNEL, or the
 * warehouse channel that has the To location.
 */
export interface D2cUploadField { label: string; aliases: readonly string[]; required: boolean; template: boolean }
export const D2C_UPLOAD_FIELDS = {
  poDate: { label: 'Date', aliases: ['date', 'podate'], required: true, template: true },
  location: { label: 'To', aliases: ['to', 'location', 'tolocation', 'tofacility'], required: true, template: true },
  sender: { label: 'From', aliases: ['from', 'dispatchlocation', 'dispatchfacility'], required: true, template: true },
  skuCode: { label: 'SKU', aliases: ['sku', 'skucode'], required: true, template: true },
  qty: { label: 'Qty', aliases: ['qty', 'quantity'], required: true, template: true },
  priority: { label: 'Priority', aliases: ['priority'], required: false, template: true },
  remarks: { label: 'Remark', aliases: ['remark', 'remarks'], required: false, template: true },
  separate: { label: 'Separate', aliases: ['separate', 'seperate'], required: false, template: true },
  channel: { label: 'Channel', aliases: ['channel'], required: false, template: true },
  /** Only for a route with 2+ Uniware channels (the check asks for it); not in the template. */
  uniwareChannel: { label: 'Uniware Channel', aliases: ['uniwarechannel'], required: false, template: false },
  group: { label: 'Group', aliases: ['group'], required: false, template: false },
  type: { label: 'Type', aliases: ['type'], required: false, template: false },
  expiry: { label: 'PO Expiry Date', aliases: ['poexpirydate', 'expiry', 'expirydate'], required: false, template: false },
  skuName: { label: 'SKU Name', aliases: ['skuname'], required: false, template: false },
} as const satisfies Record<string, D2cUploadField>;
export type D2cUploadFieldKey = keyof typeof D2C_UPLOAD_FIELDS;
/** Field -> its upload label ("sender" -> "From"); used in the upload's messages and sent with each issue. */
export const D2C_UPLOAD_LABEL: Record<string, string> = Object.fromEntries(Object.entries(D2C_UPLOAD_FIELDS).map(([k, v]) => [k, v.label]));
/** An uploaded transfer's channel when its Channel cell is blank (user, 2026-12-10: internal transfers, McaffeineB2C). */
export const D2C_UPLOAD_CHANNEL = 'McaffeineB2C';
/** Separate column: these mean yes / no (lower case); anything else is a row error. */
export const D2C_SEPARATE_YES: readonly string[] = ['yes', 'y', '1', 'true'];
export const D2C_SEPARATE_NO: readonly string[] = ['no', 'n', '0', 'false', ''];
/** The Group of a transfer made for one Separate SKU (shown in the list / export Group column). */
export const D2C_SEPARATE_GROUP = (sku: string): string => `Separate · ${sku}`;
/** Template sample rows (dummy SKUs on purpose: an unedited template cannot import); the date is filled with today. */
export const D2C_UPLOAD_SAMPLE: readonly (readonly string[])[] = [
  ['Mumbai2', 'MUM_WAREHOUSE2', 'SAMPLE_SKU_1', '24', 'P1', '', 'No', 'McaffeineB2C'],
  ['Mumbai2', 'MUM_WAREHOUSE2', 'SAMPLE_SKU_2', '12', 'P1', '', 'No', 'McaffeineB2C'],
  ['Mumbai2', 'MUM_WAREHOUSE2', 'SAMPLE_SKU_3', '6', 'P1', '', 'Yes', 'McaffeineB2C'],
  ['Gurgaon3', 'GGN_WAREHOUSE', 'SAMPLE_SKU_4', '30', 'P0', 'Urgent restock', 'No', 'McaffeineB2C'],
  ['Kolkata3', 'MUM_WAREHOUSE2', 'SAMPLE_SKU_5', '8', 'P0', 'Urgent restock', '1', 'KOL_WAREHOUSE'],
  ['Bangalore2', 'MUM_WAREHOUSE2', 'SAMPLE_SKU_6', '40', '', '', '', ''],
];

export const D2C_LIMITS = {
  /** Upload: .csv only, at most 2 MB and 5,000 rows (PRD). */
  UPLOAD_MAX_BYTES: 2 * 1024 * 1024,
  UPLOAD_MAX_ROWS: 5000,
  /** Largest qty of one line (a sanity limit; PEPIMS's biggest transfer line is far below). */
  QTY_MAX: 10_000_000,
  REMARKS_MAX: 1000,
  REASON_MAX: 500,
  GROUP_MAX: 100,
  /** Upload: a PO Number from the sheet (master_purchase_orders.poNumber varchar(255)). */
  PO_NUMBER_MAX: 255,
  /** Priority: any text up to this length (master_purchase_orders.transferPriority varchar(500); was 20 until 2026-11-30). */
  PRIORITY_MAX: 500,
  /** Upload: a Date further than this many days from today gets a warning (Excel may have swapped day and month). */
  UPLOAD_DATE_WARN_DAYS: 30,
  /** Generated tagged reference: at most this many serials skipped because the number is already used. */
  TAGGED_REF_MAX_TRIES: 100,
  /** List paging, as PO Overview. */
  DEFAULT_PAGE_SIZE: 100,
  MAX_PAGE_SIZE: 500,
  /** Export: at most this many rows. */
  EXPORT_MAX_ROWS: 20_000,
  /** SKU picker: at most this many answers. */
  SKU_PICKER_MAX: 50,
  /** SKU lookup of the form's CSV upload (2026-12-01): at most this many codes in one call. */
  SKU_LOOKUP_MAX: 5000,
  /** Timeline rows of the detail. */
  HISTORY_MAX: 500,
  /** d2c:ref-serial keeps this many days of counters. */
  REF_SERIAL_KEEP_DAYS: 60,
  /** PEPIMS's highest reference serial of a day is re-read on every take until cutoverDate + this many days (plan 2.7). */
  PEPIMS_REREAD_DAYS: 30,
} as const;

/** S3 folder of uploaded files (plan 2.9): d2c-transfers/uploads/<yyyy>/<mm>/<batchId>-<name>.csv */
export const D2C_S3_UPLOAD_FOLDER = 'd2c-transfers/uploads';
/** Upload form field of the file. */
export const D2C_UPLOAD_FIELD = 'file';
/** PEPIMS table read (read only) for the highest reference serial of a day. */
export const D2C_PEPIMS_SHIPMENT_ORDERS = 'shipment_orders';

/** Route paths under /d2c-transfers (plan 8). */
export const D2C_ROUTES = {
  BASE: '/d2c-transfers',
  LIST: '/',
  COUNTS: '/counts',
  EXPORT: '/export',
  OPTIONS: '/options',
  SKUS: '/skus',
  /** POST { codes }: the form's "Upload CSV" of SKU lines (2026-12-01). */
  SKUS_LOOKUP: '/skus/lookup',
  NEXT_REFERENCE: '/next-reference',
  TEMPLATE: '/template',
  EVENTS: '/events',
  CHANGES: '/changes',
  UPLOAD_PREVIEW: '/uploads/preview',
  UPLOAD_IMPORT: '/uploads/import',
  ONE: '/:id',
  ONE_EVENTS: '/:id/events',
  CANCEL: '/:id/cancel',
  EXPIRY: '/:id/expiry',
  /** Phase 5: Uniware sale orders. */
  STOCK_CHECK: '/stock-check',
  CREATE_SO: '/create-so',
  /** 2026-12-16: a sale order cancelled in Uniware, sent again with a new SO code (same reference ID). */
  REPUNCH_SO: '/:id/repunch-so',
  JOB: '/jobs/:jobId',
  CLOSE_SHORT: '/:id/close-short',
  /** Phase 6: the Uniware status sync. */
  SYNC: '/sync',
  SYNC_STATUS: '/sync-status',
  /** The Open Sale SKU Transfer mail (2026-12-09): its record, and Check mail now. */
  OPEN_SALE_MAIL: '/open-sale-mail',
  UNIWARE_SESSION: '/uniware-session',
  INVOICE_DOCS: '/invoice-docs',
  /** Put PDF now (2026-12-11): { invoiceIds } -> 202 job (GET /jobs/:jobId). */
  INVOICE_PDFS: '/invoice-pdfs',
  AUTO_REPORT: '/auto-report',
  /** Two live inward POs for one package + the setup check (2026-12-14). */
  ALERTS: '/alerts',
  OPEN_SALE_MAIL_RUN: '/open-sale-mail/run',
  /** Fix now (2026-12-15): { vendor, facility, dryRun? } -> 202: missing products onto a supplier's list + retry. */
  VENDOR_ITEMS_RUN: '/vendor-items/run',
  /** Phase 7: inward POs (one per dispatched invoice) + GRN + variance reason. */
  INVOICES: '/invoices',
  CREATE_INWARD_PO: '/create-inward-po',
  VARIANCE_REASON: '/invoices/:invoiceId/variance-reason',
} as const;

/** Query parameter names of the list / counts / export (multi-value filters repeat the parameter). */
export const D2C_QUERY = {
  TAB: 'tab',
  Q: 'q',
  STAGE: 'stage',
  PRIORITY: 'priority',
  SENDER: 'sender',
  RECEIVING: 'receiving',
  DATE_FROM: 'dateFrom',
  DATE_TO: 'dateTo',
  SOURCE: 'source',
  CHANNEL: 'channel',
  TYPE: 'type',
  EXPIRED: 'expired',
  PAGE: 'page',
  PAGE_SIZE: 'pageSize',
  LEVEL: 'level',
} as const;

export const D2C_EXPORT_LEVEL = { PO: 'po', SKU: 'sku' } as const;

/*
 * Phase 5 (2026-11-03): sale orders in Uniware (plan 4, 5.4, 5.6 + the SO write tests of 2026-11-03).
 */
export const D2C_UNIWARE = {
  CREATE_SO: '/services/rest/v1/oms/saleOrder/create',
  /** lower-case "saleorder": the camelCase path answers 404 (Phase 0). */
  GET_SO: '/services/rest/v1/oms/saleorder/get',
  CANCEL_SO: '/services/rest/v1/oms/saleOrder/cancel',
  STOCK: '/services/rest/v1/inventory/inventorySnapshot/get',
  SHIPPING_METHOD: 'STD',
  /** Refusal messages with a meaning of their own. */
  DUPLICATE_SALE_ORDER: 'DUPLICATE_SALE_ORDER',
  /** get of a code Uniware does not have (read-only probe 2026-11-03: code 40005). */
  INVALID_SALE_ORDER_CODE: 'INVALID_SALE_ORDER_CODE',
  /** stock of SKUs none of which has inventory at that facility (code 60004) = 0 available. */
  INVENTORY_NOT_AVAILABLE: 'INVENTORY_NOT_AVAILABLE',
  /**
   * Item line code of a transfer line on SOs created before 2026-11-18: L<details_purchase_orders.id>. Newer SOs use our
   * SKU code (one line per SKU in a transfer); both are matched (lineOfItem, sync-plan).
   */
  ITEM_CODE_PREFIX: 'L',
  /** Remark / log text cut at this many characters (trimmed request / response, never credentials). */
  LOG_MAX: 4000,
  /** Stock check: SKUs per inventorySnapshot call. */
  STOCK_BATCH: 100,
  /*
   * Phase 7 (2026-11-03, live tests on TEST_FACILITY + read-only reads of PO MGGN1/2627/API/0051 / GRN G8221 at
   * GGN_WAREHOUSE): inward PO at the RECEIVING facility (Facility header = receiving facility code).
   */
  CREATE_PO: '/services/rest/v1/purchase/purchaseOrder/create',
  PO_DETAILS: '/services/rest/v1/purchase/purchaseOrder/getPurchaseOrderDetails',
  GRN_LIST: '/services/rest/v1/purchase/inflowReceipt/getInflowReceipts',
  GRN_GET: '/services/rest/v1/purchase/inflowReceipt/getInflowReceipt',
  /** create with a code Uniware already has: refused 30002 DUPLICATE_CODE (an earlier request got through). */
  DUPLICATE_CODE: 'DUPLICATE_CODE',
  DUPLICATE_CODE_NO: 30002,
  /** PO details of a code Uniware does not have: refused 80060 INVALID_PURCHASE_ORDER_CODE (read-only probe 2026-11-03). */
  INVALID_PURCHASE_ORDER_CODE: 'INVALID_PURCHASE_ORDER_CODE',
  /**
   * Custom fields of the inward PO. ReferenceNo = the invoice number, or the SO code when sender and receiver are in
   * the same city (user, 2026-11-30; was always the SO code); ReferenceOrder = the SO's reference ID (displayOrderCode).
   */
  PO_FIELD_REFERENCE_NO: 'ReferenceNo',
  PO_FIELD_REFERENCE: 'ReferenceOrder',
  /*
   * Supplier lists (2026-12-15, vendor-items.ts; one test write on TEST_FACILITY the same day): add one product to a
   * vendor's list at the Facility header's warehouse (an upsert: only ever sent for products absent from a fresh
   * export); the vendors of a warehouse (dateRange FILTERS by date: always the wide range).
   */
  VENDOR_ITEM_UPSERT: '/services/rest/v1/purchase/vendorItemType/createOrEdit',
  GET_VENDORS: '/services/rest/v1/purchase/vendor/getVendors',
} as const;

/**
 * Uniware PO / GRN statuses (PO details statusCode: CREATED on our test PO, COMPLETE on MGGN1/2627/API/0051; GRN
 * statusCode COMPLETE on G8221). The GRN of an inward PO is complete when the PO is in DONE and every GRN is COMPLETE.
 */
export const D2C_PO_STATUS = {
  DONE: ['COMPLETE', 'CLOSED'] as readonly string[],
  CANCELLED: 'CANCELLED',
  GRN_DONE: 'COMPLETE',
} as const;

export const D2C_INWARD_PO = {
  /** Invoices per create-inward-po request. */
  MAX_IDS: 200,
  /** Inward POs sent to Uniware at the same time by one job. */
  CONCURRENCY: 2,
  /** A request in requested / unknown is looked up after this grace (plan 5.5: > the 120 s timeout + 429 back-off). */
  RECONCILE_GRACE_MS: 15 * 60_000,
  /** Variance reason note: at most this many characters (required for "other"). */
  NOTE_MAX: 1000,
  /** The PO's expiry in Uniware = PO date (the day it is created) + this many days (user, 2026-11-12). */
  EXPIRY_DAYS: 15,
  /** "Receive by" picked in the Create inward PO dialog: offered as today + this many days. */
  RECEIVE_BY_DEFAULT_DAYS: 7,
  /** Automatic inward PO of a same-city transfer at picklist (user, 2026-12-09): receive by today + this many days. */
  AUTO_RECEIVE_BY_DAYS: 7,
  /** At most this many automatic inward POs per sync run (oldest first; the rest wait for the next run). */
  AUTO_MAX_PER_RUN: 20,
  /** Remark of the automatic request's log row. */
  AUTO_REMARK: 'auto: same city, picklist',
  /** Remark of the log row when an inward PO made by hand in Uniware is linked (2026-12-11). */
  HAND_REMARK: 'made by hand in Uniware, found there and linked (its GRN is followed)',
} as const;

/**
 * Inward POs made by hand in Uniware (user, 2026-12-11): before the tool makes an inward PO it looks for one Ops made
 * by hand at the receiving facility (ReferenceNo / ReferenceOrder = the transfer's Reference ID, invoice number or SO
 * code). Uniware's PO list takes no filter, so the sync keeps an index per facility (app_state) of the last LOOK_BACK_DAYS.
 */
export const D2C_HAND_PO = {
  /** { } -> purchaseOrderCodes: every PO code of the Facility header's warehouse, oldest first (no filter accepted). */
  LIST: '/services/rest/v1/purchase/purchaseOrder/getPurchaseOrders',
  /** How far back the index reads (user, 2026-12-11: 30 days) + slack for out-of-order codes. */
  LOOK_BACK_DAYS: 30,
  SLACK_DAYS: 2,
  /** PO detail reads per sync run (all facilities): the first fill may take a few runs. */
  MAX_DETAILS_PER_RUN: 300,
  /** Create reads the POs made since the last sync itself: at most this many, else it waits for the sync. */
  TAIL_MAX: 40,
  /** A matched PO's status is read again after this many minutes (it may have been cancelled). */
  RECHECK_MIN: 120,
  /** One Create job / automatic run lists a facility's POs once per this many ms. */
  MEMO_MS: 5 * 60_000,
  /** Stored POs per facility (newest kept). */
  KEEP: 3000,
  /**
   * Two live inward POs for one package (2026-12-14, po-duplicates.ts; 2026-12-16: only with the same ReferenceNo AND
   * ReferenceOrder): the tool's POs of the last WATCH_DAYS are watched; new cases read again in Uniware (both POs)
   * before they count, open ones again after RECHECK_MIN (old-rule ones at once); mails per run / list.
   */
  DUP: { WATCH_DAYS: 30, VERIFY_MAX_PER_RUN: 10, RECHECK_MAX_PER_RUN: 10, MAIL_MAX_PER_RUN: 10, MAIL_LIST_MAX: 50, KEEP_RESOLVED_DAYS: 7 },
} as const;

/** The setup check of D2C Transfers (2026-12-14, setup-check.ts): rows read, lines per list, memo of the answer. */
export const D2C_SETUP = { MAX_ROWS: 2000, LIST_MAX: 50, CACHE_MS: 60_000, SKUS_MAX: 20 } as const;

/**
 * Supplier lists auto-fix (user, 2026-12-15; vendor-items.ts): an inward PO refused with "Item not configured to purchase
 * from vendor sku:X" -> the products COMPLETELY ABSENT from that vendor's list at that warehouse (fresh Vendor Item
 * Master export) are added at price 1, then the failed inward POs are retried. Never a vendor create / edit.
 */
export const D2C_VENDOR_ITEMS = {
  LOCK: 'd2c-vendor-items',
  /** Product additions (Uniware calls, refused ones too) per IST day. */
  DAILY_CAP: 50,
  MAX_PAIRS_PER_RUN: 3,
  MAX_RETRIES_PER_RUN: 20,
  /** A pair is read again after this long without new failures (a dry run at most this often). */
  RECHECK_MS: 6 * 60 * 60_000,
  /** A warehouse whose list could not be read waits this long. */
  EXPORT_BACKOFF_MS: 60 * 60_000,
  /** A warehouse's vendor list (the "did you mean" hint) is read again after this long. */
  VENDORS_TTL_MS: 6 * 60 * 60_000,
  /** Vendor lists read per run. */
  VENDORS_PER_RUN: 3,
  /** getVendors dateRange start (the end is tomorrow). */
  VENDORS_FROM: '2010-01-01T00:00:00.000Z',
  /** Record limits: SKUs per list, pairs, tried invoices, vendors per warehouse, errors per pair, error text. */
  LIST_MAX: 50,
  PAIRS_MAX: 100,
  TRIED_MAX: 500,
  VENDORS_MAX: 500,
  ERRORS_MAX: 10,
  TEXT_MAX: 200,
  /** Pairs with no failed invoice left are dropped after this long. */
  IDLE_DROP_MS: 7 * 24 * 60 * 60_000,
  /** Failed invoices read per run. */
  CANDIDATES_MAX: 500,
  EXPORT: {
    JOB: 'Vendor Item Master',
    COLUMNS: ['vendorCode', 'vendorSkuCode', 'itemTypeSku', 'enabled'],
    /** Asked for when the full columns fail. */
    BASE_COLUMNS: ['vendorCode', 'itemTypeSku'],
  },
  /** File headers (lower case). The SKU is the Product Code, never the Vendor SkuCode (they can differ). */
  HEADERS: {
    VENDOR: ['vendor code', 'vendorcode'],
    SKU: ['product code', 'item type sku', 'itemtypesku', 'item sku code', 'sku code'],
    ENABLED: ['enabled'],
  },
} as const;

/** Remark of a retried inward PO's request log row. */
export const d2cVendorItemsRemark = (vendor: string, facility: string, skus: string[]): string =>
  (skus.length ? `auto: SKUs added to ${vendor}'s list at ${facility}: ${skus.join(', ')}` : `auto: retried, ${vendor}'s list at ${facility} has every SKU`).slice(0, 500);

/** Sale order item statuses after which the item can no longer be cancelled from the tool (shipped, or already gone). */
export const D2C_SO_ITEM_DONE: readonly string[] = [
  'CANCELLED', 'DISPATCHED', 'SHIPPED', 'DELIVERED', 'REPLACED', 'RESHIPPED', 'RETURN_EXPECTED', 'RETURNED', 'COMPLETE', 'COMPLETED',
];
export const D2C_SO_ITEM_CANCELLED = 'CANCELLED';

export const D2C_SO_JOBS = {
  /** Transfers sent to Uniware at the same time by one create-SO job. */
  CONCURRENCY: 3,
  /** Transfers per create-SO / stock-check request. */
  MAX_IDS: 200,
  /** A finished job is kept this long for the screen to read its results. */
  KEEP_MS: 60 * 60 * 1000,
} as const;

/*
 * Phase 6 (2026-11-03): the Uniware SO status sync (plan 6). Our Uniware API user is shared with the in-transit fetch
 * and was answered 429 on a single get, so the sync is gentle: 2 calls at a time with a gap, a final 429 ends the run
 * early (progress kept) and the next run waits twice as long, up to 2 h.
 */
export const D2C_SYNC = {
  /** MySQL lock name: only one server runs a pass at a time. */
  LOCK: 'd2c-transfers-sync',
  JOB: 'd2c-sync',
  /** SO reads at the same time. */
  CONCURRENCY: 2,
  /** Pause of each lane after a Uniware call. */
  CALL_GAP_MS: 500,
  /** Longest wait between runs after failures (minutes). */
  MAX_DELAY_MIN: 120,
  /** The first timed run after a server start. */
  FIRST_DELAY_MS: 90_000,
  /** A timed run skips transfers synced less than (syncMinutes - this) ago. */
  FRESH_SLACK_MS: 2 * 60_000,
  /** Transfers read per run (oldest sync first); the rest wait for the next run. */
  MAX_PER_RUN: 500,
  /** Sync now on this server waits this long for another server's run to end. */
  MANUAL_LOCK_WAIT_S: 5,
  /** Sync now with ids: at most this many. */
  MAX_IDS: 200,
} as const;

/** Stages whose SO is read on every run (an SO exists and something is still to ship). */
export const D2C_SYNC_STAGES: readonly string[] = [
  D2C_STAGE.SALE_ORDER, D2C_STAGE.PACKED, D2C_STAGE.READY_TO_SHIP, D2C_STAGE.INVOICED, D2C_STAGE.PARTLY_DISPATCHED,
];

/** Uniware shipping package statuses (raw, upper case) as the sync reads them. */
export const D2C_PACKAGE_STATUS = {
  /** Left the dispatch warehouse (the package's `dispatched` time is used, else the first time the sync saw it). */
  DISPATCHED: ['DISPATCHED', 'SHIPPED', 'DELIVERED', 'RETURN_EXPECTED', 'RETURNED'] as readonly string[],
  /** Ready to ship or further (sets the header's RTS date). */
  RTS: ['READY_TO_SHIP', 'MANIFESTED'] as readonly string[],
  CANCELLED: 'CANCELLED',
  /**
   * A picklist exists, or the package is further on (2026-12-09, same-city auto inward PO). CREATED (allocated, no
   * picklist yet) and CANCELLED are not in it.
   */
  PICKLIST: ['PICKING', 'PICKED', 'PACKED', 'READY_TO_SHIP', 'MANIFESTED', 'DISPATCHED', 'SHIPPED', 'DELIVERED', 'RETURN_EXPECTED', 'RETURNED'] as readonly string[],
} as const;

/**
 * Dispatched in PEPIMS (user, 2026-12-15: "dispatched anywhere" goes to Create inward PO): the transfer's warehouse
 * status. An invoiced, not cancelled package of such a transfer is ready for its inward PO even while Uniware still
 * says READY_TO_SHIP (the warehouse marked PEPIMS but has not dispatched the package in Uniware yet).
 */
export const D2C_PEPIMS_DISPATCHED: readonly string[] = ['Dispatched', 'Inward Done'];

/** Where a package was seen dispatched (the Create inward PO tab says it). */
export type D2cDispatchedIn = 'uniware' | 'pepims' | 'both';

/** True when the transfer's PEPIMS warehouse status says it left (case and spaces ignored). */
export const isPepimsDispatched = (statusWarehouse: string | null | undefined): boolean =>
  D2C_PEPIMS_DISPATCHED.some((s) => s.toLowerCase() === (statusWarehouse ?? '').trim().toLowerCase());

/** SQL: the transfer (alias) is dispatched in PEPIMS. */
export const pepimsDispatchedSql = (pAlias: string): string =>
  `LOWER(TRIM(COALESCE(${pAlias}.statusWarehouse, ''))) IN (${D2C_PEPIMS_DISPATCHED.map((s) => `'${s.toLowerCase()}'`).join(', ')})`;

/** SQL: a package (invoice alias) that may go on PEPIMS's word: invoiced and not cancelled. */
export const pepimsReadyInvoiceSql = (iAlias: string): string =>
  `(COALESCE(${iAlias}.package_status, '') <> '${D2C_PACKAGE_STATUS.CANCELLED}' AND (${iAlias}.invoice_code IS NOT NULL OR ${iAlias}.invoice_display_code IS NOT NULL))`;

/** The SO line price (user, 2026-11-03): 15% of the line's MRP (tax included), rounded to paise; an MRP below 1 as it is (2026-12-15). */
export const d2cSoUnitPrice = (mrp: number): number => Math.round(mrp * d2cSoMrpShare(mrp) * 100) / 100;

/**
 * Invoice PDF onto the inward PO in Uniware (user, 2026-12-09; plan open-sale-r2-plan-v2 s.5): the documents of a PO
 * live under identifier PO-<code>; the document host is reached with a capability minted with the saved web login.
 */
export const D2C_INVOICE_DOCS = {
  /** Timer: first run this long after start, then every RUN_MINUTES. */
  FIRST_DELAY_MS: 2 * 60_000,
  RUN_MINUTES: 30,
  LOCK: 'd2c-invoice-attach',
  /** Invoices per run (oldest inward PO first); 20 -> 50 on 2026-12-17 (user: about 2 min a run). */
  MAX_PER_RUN: 50,
  /** Put PDF now (button, 2026-12-11): invoices per click, one at a time. */
  MANUAL_MAX: 50,
  /** Uniware's ceiling for one document. */
  MAX_BYTES: 2 * 1024 * 1024,
  /** Back-off after a failed try: 1, 2, 4 ... runs, at most this long; after MAX_TRIES it stops and mails once. */
  BACKOFF_MAX_MS: 6 * 60 * 60_000,
  MAX_TRIES: 10,
  /** shipment_logs marker of a done attach: action field_changed, field_name this, new_value = the inward PO code. */
  MARKER_FIELD: 'inwardPoInvoicePdf',
  /** The file name on the PO. */
  fileName: (invoiceNo: string): string => `Invoice_${invoiceNo.replace(/[^A-Za-z0-9._-]+/g, '_')}.pdf`,
  /** Mint check of a submitted login: an identifier no PO uses (pre-FG: mint works for any identifier). */
  HEALTHCHECK_ID: 'PO-ERP-SESSION-HEALTHCHECK',
  /** Advisory life of a Uniware web login (Google sign-in, about 10 h); staleness is decided by a refused mint. */
  SESSION_HOURS: 10,
  TIMEOUT_MS: 30_000,
  /**
   * Keep-alive of the saved login (2026-12-14, keep-alive.ts): a mint on HEALTHCHECK_ID every MINUTES (skipped when a
   * real mint worked within SKIP_IF_OK_WITHIN_MS); a stale answer is confirmed once after CONFIRM_DELAY_MS. The stale
   * mail goes only while invoice PDFs are waiting: once, then every REMIND_HOURS. LIVES_KEEP past logins kept.
   */
  KEEPALIVE: {
    MINUTES: 15, FIRST_DELAY_MS: 3 * 60_000, SKIP_IF_OK_WITHIN_MS: 10 * 60_000, CONFIRM_DELAY_MS: 30_000, REMIND_HOURS: 24, LIVES_KEEP: 10,
    WAITING_MAX: 5000, WAITING_CACHE_MS: 60_000,
  },
  /** Uniware web paths (pre-FG lib/uniware/endpoints.ts, measured 2026-09-01). */
  PATH: {
    AUTH: '/data/document/auth/details/get',
    LIST: '/documents/list',
    UPLOAD: '/document/V2/upload',
    UPLOAD_ACK: '/document/V2/acknowledge/upload',
  },
  /**
   * Where the invoice PDF is read from (probe 2026-12-10, package KW/SP/27/00135 at KOL_WAREHOUSE): invoice/details/get
   * by shippingPackageCode answers the PDF (base64, field "invoice"; getInvoiceLabel gave the same 23 KB file). By
   * invoiceCode it is refused (unknown field). Uniware REST POST at the SENDER facility; findPdf takes the PDF out.
   * null would turn the attach off (its mode says so).
   */
  PDF_CALL: {
    path: '/services/rest/v1/invoice/details/get',
    body: (f) => ({ shippingPackageCode: f.shippingPackageCode }),
  } as null | { path: string; body: (f: { shippingPackageCode: string; invoiceCode: string | null }) => Record<string, unknown> },
} as const;
