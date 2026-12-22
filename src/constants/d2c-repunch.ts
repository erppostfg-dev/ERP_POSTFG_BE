/*
 * D2C Repunching (2026-12-17, PM Aadya): Abhiraj's Python Repunch Console rebuilt inside POST_FG. A D2C order that did
 * not reach the customer (RTO, lost, damaged) gets a NEW Uniware sale order on the brand's D2C channel, with the SAME
 * display order code; only the sale order code takes _1 / _2.
 *
 * The values below are copied 1:1 from his repunch_rules.py / refund_check.py / ticket.py (a port of the Apps Script
 * v5.2). Each exists because something went wrong in production (his DOCUMENTATION.md section 5.2): read the comment
 * before changing one. The rules themselves: modules/d2c-repunch/rules.ts.
 */

/** Base code, then _1, then _2: three attempts at most. */
export const REPUNCH_MAX_SUFFIX = 2;

/** Only when neither the item nor the order carries one (Uniware: shippingMethodCode can not be empty, code 1001). */
export const REPUNCH_DEFAULT_SHIPPING_METHOD = 'STD';

/** Engine cooldown: an order repunched in the last N days is skipped. Rapid may lower it or set 0 (= off). */
export const REPUNCH_COOLDOWN_DAYS = 3;

/** Rapid's cooldown choices (days; 0 = no cooldown). */
export const REPUNCH_RAPID_COOLDOWN_CHOICES = [0, 1, 3, 7] as const;

/**
 * In-flight guard (skip while the previous repunch is still moving, for N days). Built in his console, left OFF by
 * decision (0). The statuses that count as "still moving" when it is on.
 */
export const REPUNCH_IN_FLIGHT_DAYS = 0;
export const REPUNCH_IN_FLIGHT_STATUSES: readonly string[] = ['in transit', 'pending'];

/** The three D2C channels a repunch is created on (= the definition of a repunch in the data: no flag anywhere). */
export const REPUNCH_TARGET = {
  MCAFFEINE: 'MCAFFEINE_D2C',
  HYPHEN: 'HYPHEN_D2C',
  DND: 'DND_D2C',
} as const;
export type RepunchTarget = (typeof REPUNCH_TARGET)[keyof typeof REPUNCH_TARGET];
export const REPUNCH_TARGETS: readonly RepunchTarget[] = Object.values(REPUNCH_TARGET);

/**
 * Source channel -> D2C target. NEVER guess: an unknown channel is an error (the old code sent every unknown channel to
 * MCAFFEINE_D2C, so a DND order would have been repunched into the wrong brand). Matched case-insensitively.
 */
export const REPUNCH_CHANNEL_ROUTES: readonly { target: RepunchTarget; sources: readonly string[] }[] = [
  { target: REPUNCH_TARGET.MCAFFEINE, sources: ['SHOPIFY', 'FIEN_SHOPIFY', 'HYPD', 'COMPENSATION', 'MCaf_Shopify.in', 'MCAFF_TEST'] },
  { target: REPUNCH_TARGET.HYPHEN, sources: ['HYP_SHOPIFY', 'HYPD_HYPHEN', 'HYP_COMPENSATION', 'HYP_SHOPIFY_IN'] },
  { target: REPUNCH_TARGET.DND, sources: ['DND_COMPENSATION', 'DND_MARKETING', 'DND_SHOPIFY'] },
];

/** Facilities tried in turn for saleorder/get (a JSON 403 = wrong Facility header, try the next). Never sent on create. */
export const REPUNCH_FACILITY_CODES: readonly string[] = [
  'HYP_SRKOL', 'HYP_SRBGLR', 'mCaff_Mumbai2', 'mCaff_Gurgaon3', 'HYP_AHMD', 'HYP_SRLOK2', 'HYP_SRGWHT', 'Omnivio_Noida1', 'HYP_DLNAG',
];

/** Every result a code can end with (a fixed set, so every chart groups cleanly). */
export const REPUNCH_OUTCOME = {
  WILL_PUNCH: 'WILL_PUNCH',
  SUCCESS: 'SUCCESS',
  SKIPPED_DELIVERED: 'SKIPPED_DELIVERED',
  SKIPPED_COOLDOWN: 'SKIPPED_COOLDOWN',
  SKIPPED_REFUNDED: 'SKIPPED_REFUNDED',
  SKIPPED_DUPLICATE_ROW: 'SKIPPED_DUPLICATE_ROW',
  SKIPPED_MAX_SUFFIX: 'SKIPPED_MAX_SUFFIX',
  SKIPPED_NO_ORDER: 'SKIPPED_NO_ORDER',
  SKIPPED_UNKNOWN_CHANNEL: 'SKIPPED_UNKNOWN_CHANNEL',
  SKIPPED_NEWER_EXISTS: 'SKIPPED_NEWER_EXISTS',
  SKIPPED_BAD_DATE: 'SKIPPED_BAD_DATE',
  SKIPPED_IN_FLIGHT: 'SKIPPED_IN_FLIGHT',
  FAILED: 'FAILED',
  BLOCKED_WAF: 'BLOCKED_WAF',
} as const;
export type RepunchOutcome = (typeof REPUNCH_OUTCOME)[keyof typeof REPUNCH_OUTCOME];
export const REPUNCH_OUTCOMES: readonly RepunchOutcome[] = Object.values(REPUNCH_OUTCOME);

/**
 * "Delivered" is NOT a substring test: a bare "DELIVER" match called 15 of 34 real courier statuses delivered
 * (UNDELIVERED, RTO_DELIVERED, DELIVERY_FAILED, OUT_FOR_DELIVERY ...), i.e. exactly the orders that need a repunch.
 * These markers are checked FIRST; any of them = not delivered.
 */
export const REPUNCH_NOT_DELIVERED_MARKERS: readonly string[] = [
  'UNDELIVER', 'UN_DELIVER', 'NOT_DELIVER', 'NON_DELIVER', 'FAIL', 'RTO', 'RETURN', 'REVERSE', 'CANCEL', 'REFUS', 'REJECT',
  'LOST', 'DAMAG', 'DESTROY', 'MISROUTE', 'PENDING', 'ATTEMPT', 'SCHEDUL', 'OUT_FOR', 'IN_TRANSIT', 'INTRANSIT',
];

/** Only these named fields of a Uniware order / package are read for delivered evidence (never "any key with status"). */
export const REPUNCH_STATUS_FIELDS: readonly string[] = [
  'shippingCourierStatus', 'shipping_courier_status', 'courierStatus', 'deliveryStatus', 'shippingPackageStatus', 'statusCode', 'status', 'packageStatus',
];

/** Created-time keys in the order they are trusted. */
export const REPUNCH_CREATED_KEYS: readonly string[] = [
  'created', 'createdDate', 'created_time', 'createdTime', 'uniware_created_time', 'uniwareCreatedTime', 'createDateTime',
  'createdDateTime', 'createdAt', 'orderDate', 'displayOrderDateTime', 'orderDateTime',
];

/**
 * Refunds (PEP_CLS.refund_all_brands.platform_order_number): the brand prefix is kept or dropped depending on the brand
 * (measured over 400 Completed refunds each: MCaff only stripped, HYP only as-is, Fien BOTH), so every form is indexed.
 */
export const REPUNCH_REFUND_BRAND_PREFIXES: readonly string[] = ['MCaff', 'HYP', 'Fien'];
/** Completed = the money went back; Initiated = a refund is in flight (blocks too). Failed / Rejected never block. */
export const REPUNCH_REFUND_BLOCKING: readonly string[] = ['completed', 'initiated'];

/** A Precheck ticket is permission to punch THIS list NOW: 30 minutes. */
export const REPUNCH_TICKET_TTL_SECONDS = 30 * 60;

/** Uniware error markers. */
export const REPUNCH_UC = {
  DUPLICATE: ['DUPLICATE_SALE_ORDER', 'Duplicate request for saleOrder'],
  MISSING_REQUIRED: 'MISSING_REQUIRED_PARAMETERS',
  /** A 403 body with one of these is the firewall (stop), not Uniware's own JSON (wrong facility, try another). */
  WAF_MARKERS: ['Error403', '<script', '<html', '<!DOCTYPE'],
} as const;

/** Paste errors / ticket refusals shown to the operator (same words as his console). */
export const REPUNCH_TEXT = {
  BAD_DATE: (code: string, raw: string) => `${code}: could not read the date "${raw.slice(0, 24)}"`,
  NO_DATE: (n: number) => `${n} line(s) have no date: set one in "Date for lines without one", or put a date on each line`,
  TICKET_MISSING: 'This run has no checks ticket: run the checks first, then repunch from the same screen',
  TICKET_INVALID: 'The checks ticket is not valid: run the checks again',
  TICKET_UNREADABLE: 'The checks ticket could not be read: run the checks again',
  TICKET_EXPIRED: (minutes: number) => `The checks have expired (they are good for ${minutes} minutes): run them again`,
  TICKET_OTHER_PERSON: (by: string, who: string) => `These checks were run by ${by}, not ${who}: run them yourself before repunching`,
  TICKET_OTHER_LIST: (n: number, signed: number | string) =>
    `These are not the orders the checks approved. ${n} code(s) were submitted; the checks covered ${signed}. Run the checks again for the list you want to repunch.`,
} as const;

/*
 * Night copy (2026-12-17, user: the data lives in OUR DB). Port of his etl.py + backfill_from_sheet.py, but incremental
 * (his rebuilt everything each time). Two warehouse traps it keeps: `Created` is the real repunch time but NOT indexed
 * (filtering on it alone scans 69M rows and drops the connection), so every query filters on an indexed column (Order
 * Date, Channel Name, Display Order Code); and the sale-order export lost ~36% of repunches that the courier tracking
 * table still has, so the repunch list is the UNION of both.
 */
export const D2C_REPUNCH_COPY = {
  /** app_state key: last run, the newest order date copied, counts, error. */
  KEY: 'd2c-repunch-copy',
  /** First run (no state): copy repunches with an order date from here (his config `since`). */
  DEFAULT_SINCE: '2026-07-01',
  /** Each night re-reads this many days before the newest order date already copied (late rows, status changes). */
  OVERLAP_DAYS: 3,
  /** Courier rows are re-read for repunches created in the last N days (their shipments still move). Used only while
   *  the tracking table has no index on its last-updated column (else: every code whose row changed, any age). */
  TRACKING_REFRESH_DAYS: 45,
  /**
   * Rows change long after the order (Kunal 18 Dec: never deleted, updated / added late; 17 Dec: 2,270 repunch sale
   * orders aged 4-45 days were updated in one day). Each night also re-reads what changed since the last run: sale
   * orders by `Time_stamp` (indexed), courier rows by `last_updated` (only when indexed). Read back this many hours
   * before the saved mark (clock / batch skew; a re-read row is harmless).
   */
  CHANGED_OVERLAP_HOURS: 6,
  SO_CHANGED_COLUMN: 'Time_stamp',
  TRACKING_CHANGED_COLUMN: 'last_updated',
  /** With TRACKING_CHANGED_COLUMN in one index = the changed codes come from the index alone (no row reads). */
  TRACKING_CODE_COLUMN: 'uni_Display_Order_Code',
  /** Display codes per IN (...) lookup on the tracking table (idx on the display code). */
  CHUNK: 800,
  /** Rows per insert in our DB. */
  WRITE_BATCH: 1000,
  START_IST: { HOUR: 3, MINUTE: 0 },
  END_HOUR_IST: 7,
  CHECK_MS: 10 * 60_000,
  /** Warehouse tables (schema.table on the same RDS host as POST_FG). */
  SOURCES: {
    SALE_ORDERS: 'mcaff_prod.uniware_api_sale_orders_all',
    TRACKING: 'mcaff_prod.lmd_courier_tracking',
    /** pep_ops copy (74 rows), NOT mcaff_custom's (38, misses every DND courier). */
    COURIER_GROUPS: 'pep_ops.cost_courier_group_master',
    /** No indexes on it: one full scan per night, never per order. */
    REFUNDS: 'PEP_CLS.refund_all_brands',
  },
  /** A courier not in the master. */
  UNMAPPED_GROUP: 'Unmapped',
} as const;

/** Where a repunch row came from: the sale-order export, or recovered from courier tracking. */
export const REPUNCH_ORIGIN = { SALE_ORDERS: 'sale_orders', TRACKING: 'tracking' } as const;
/** How it was punched: 'pipeline' = carries the sheet / console signature (a reason or a requester email), else 'other'. */
export const REPUNCH_SOURCE = { PIPELINE: 'pipeline', OTHER: 'other' } as const;
/** Who wrote an attempt / run row: imported from his console, or made here. */
export const REPUNCH_ROW_ORIGIN = { CONSOLE: 'console', POSTFG: 'postfg' } as const;
/** A reason is a short single token (Intransit_delay, NDR_delay ...); longer = Shopify cart metadata in Gift Message. */
export const REPUNCH_REASON_MAX = 40;

/*
 * Read pages (2026-12-17, port of his /api/meta, /api/summary, /api/explorer, /api/order): Analytics + Explorer & Lookup
 * read only OUR copies (d2c_repunch_*). Filters are a whitelist: a filter name only ever reaches SQL as one of these
 * columns. Several values = ?reason=A&reason=B; '(none)' selects empty.
 */
export const D2C_REPUNCH_ROUTES = {
  BASE: '/d2c-repunch',
  META: '/meta',
  SUMMARY: '/summary',
  EXPLORER: '/explorer',
  ORDER: '/order/:code',
  LOOKUP: '/lookup',
  ENGINE_CONFIG: '/engine/config',
  PREFLIGHT: '/engine/preflight',
  PREFLIGHT_JOB: '/engine/preflight/:jobId',
  RUN: '/engine/run',
  RUNS: '/engine/runs',
  RUN_ONE: '/engine/runs/:runId',
  RUN_STOP: '/engine/runs/:runId/stop',
  RAPID_PREFLIGHT: '/rapid/preflight',
  RAPID_PREFLIGHT_JOB: '/rapid/preflight/:jobId',
  RAPID_RUN: '/rapid/run',
} as const;

export const REPUNCH_FILTERS = {
  channel: 'channel',
  reason: 'reason',
  courier: 'rp_courier_group',
  status: 'rp_status',
  requester: 'requested_by',
  state: 'state',
  suffix: 'suffix',
  source: 'source',
  origin: 'origin',
  origStatus: 'orig_status',
} as const;
export type RepunchFilterKey = keyof typeof REPUNCH_FILTERS;
export const REPUNCH_FILTER_KEYS = Object.keys(REPUNCH_FILTERS) as RepunchFilterKey[];
export const REPUNCH_NONE = '(none)';

export const REPUNCH_QUERY = { FROM: 'from', TO: 'to', GRAIN: 'grain', SEARCH: 'search', PAGE: 'page', SIZE: 'size', SORT: 'sort', DESC: 'desc' } as const;
export const REPUNCH_GRAINS = ['day', 'week', 'month'] as const;
export type RepunchGrain = (typeof REPUNCH_GRAINS)[number];
/** MySQL DATE_FORMAT per grain (week = ISO year-week). */
export const REPUNCH_GRAIN_FORMAT: Record<RepunchGrain, string> = { day: '%Y-%m-%d', week: '%x-W%v', month: '%Y-%m' };
export const REPUNCH_SORTS = ['created_at', 'display_order_code', 'reason', 'rp_courier_group', 'rp_status', 'requested_by', 'channel', 'value'] as const;
export const REPUNCH_LIMITS = { PAGE_SIZE: 100, MAX_PAGE_SIZE: 500, SEARCH_MAX: 80, OPTIONS: 400, TOP: 40, TOP_SHORT: 20, NDR_TOP: 15, CACHE_MS: 60_000 } as const;

/** courier_final_status values (the courier feed's own words). */
export const REPUNCH_STATUS = { DELIVERED: 'Delivered', RTO: 'RTO', MOVING: ['In Transit', 'Pending'] } as const;
/** Night-copy checks (his verify_snapshot.py thresholds; volume floors left out: our copy starts 1 Jul). */
export const REPUNCH_COPY_HEALTH = {
  MIN_COURIER_GROUPS: 8,
  NO_AWB_PCT_MAX: 3,
  DELIVERED_PCT_MIN: 60,
  /** The delivered rate is judged only from this many Delivered + RTO repunches up. */
  MIN_CLOSED: 500,
  MIN_REASONS: 14,
} as const;

/** Labels for empty values in the charts. */
export const REPUNCH_EMPTY = { NO_AWB: '(no AWB)', NOT_FOUND: '(not found)', NONE: '(none)', NOT_CAPTURED: '(not captured)', UNKNOWN: '(unknown)', NO_ORIGINAL: '(no original found)', NO_NDR: '(no NDR recorded)' } as const;

/*
 * Engine (2026-12-17, port of his uc_client.py + repunch_worker.py). Uniware calls go one at a time, at most one every
 * GAP_MS (his measured-safe ~85 / min, shared by preflight + runs). A 403 whose body is the firewall's page = a block:
 * stop and pause 15 min, doubling to 60 min; a JSON 403 on saleorder/get = wrong Facility header, try the next.
 */
export const REPUNCH_UC_CLIENT = {
  SEARCH: '/services/rest/v1/oms/saleOrder/search',
  GET: '/services/rest/v1/oms/saleorder/get',
  CREATE: '/services/rest/v1/oms/saleOrder/create',
  GAP_MS: 700,
  HTTP_TIMEOUT_MS: 90_000,
  TOKEN_REFRESH_MS: 20 * 60_000,
  WAF_PAUSE_MS: 15 * 60_000,
  WAF_PAUSE_MAX_MS: 60 * 60_000,
  RETRIES: 2,
} as const;

/** Bulk order lookup (his /api/details): copy answers any number up to MAX; Uniware asked only within the caps. */
export const REPUNCH_LOOKUP = {
  MAX_CODES: 2000,
  /** Codes not in the copy, one search each (~0.7 s): 150 stays well inside the 3 min request limit. */
  FILL_MAX: 150,
  /** Live phone / name / address = search + get (the get cycles facilities, ~2.7 s an order measured by him). */
  LIVE_MAX: 50,
  CHUNK: 500,
} as const;

export const REPUNCH_ENGINE = {
  /** Codes per preflight / run (his cap). */
  MAX_CODES: 500,
  /** Rounds of "code taken -> verify -> next suffix" on create (his 6) and field heals per round (his 4). */
  CREATE_ROUNDS: 6,
  HEAL_ROUNDS: 4,
  /** Codes per IN (...) on our copies. */
  CHUNK: 400,
  /** Runs listed on the Run Monitor. */
  RUNS_LIST: 40,
  /** Worker log lines kept in memory for the Run Monitor. */
  LOG_LINES: 200,
  REASON_MAX: 100,
} as const;

export const REPUNCH_RUN_STATE = { QUEUED: 'queued', RUNNING: 'running', DONE: 'done', STOPPED: 'stopped', ERROR: 'error' } as const;
export type RepunchRunState = (typeof REPUNCH_RUN_STATE)[keyof typeof REPUNCH_RUN_STATE];
export const REPUNCH_RUN_KIND = { ENGINE: 'engine', RAPID: 'rapid' } as const;

export const REPUNCH_ENGINE_TEXT = {
  NO_LOGIN: 'The Uniware login for repunching is not set (D2C_REPUNCH_UNIWARE_* in SSM)',
  CREATE_OFF: 'Creating repunches from POST FG is switched off until the old Repunch Console and the sheet stop. Checks still work.',
  WAF: (s: number) => `Uniware's firewall blocked the calls: paused for ${Math.ceil(s / 60)} more minute(s)`,
  NOT_FOUND: (code: string) => `no sale order found for ${code}`,
  NEWER: (code: string, ch: string, when: string) => `${code} already exists on ${ch}, created ${when.slice(0, 16)}, after your date`,
  NEWER_COPY: (code: string, when: string) => `${code} already repunched on ${when.slice(0, 16)}, after your date (from the night copy)`,
  IN_FLIGHT: (code: string, days: number, status: string) => `${code} was repunched ${days.toFixed(1)} day(s) ago and is still ${status.toLowerCase()}`,
  DELIVERED_COPY: (code: string, courier: string, status: string) => `already delivered: ${code} on ${courier}, courier status ${status} (from the night copy)`,
  DELIVERED: (field: string, value: string) => `already delivered: ${field}=${value}`,
  COOLDOWN_COPY: (days: number, code: string) => `repunched ${days.toFixed(1)} day(s) ago as ${code} (from the night copy)`,
  COOLDOWN: (days: number, code: string, cd: number) => `repunched ${days.toFixed(1)} day(s) ago as ${code} (cooldown ${cd} d)`,
  COOLDOWN_MINE: (code: string, when: string) => `POST FG punched ${code} at ${when}`,
  MAX_SUFFIX: (code: string) => `base, _1 and _2 all exist for ${code}`,
  UNKNOWN_CHANNEL: (ch: string, known: string) => `channel ${ch || '(none)'} is not in any routing list. Known: ${known}`,
  BAD_DATE: 'could not read that date: use DD-MM-YYYY or YYYY-MM-DD',
  CREATED: (so: string, ch: string) => `created ${so} on ${ch}`,
  RECOVERED: (so: string) => `recovered: an earlier attempt did land as ${so}`,
  TAKEN_RECENT: (so: string, days: number) => `${so} already exists, created ${days.toFixed(1)} day(s) ago`,
  GAVE_UP: 'gave up after repeated duplicate escalation',
  STOPPED: 'stopped by the user',
  RESTARTED: 'the server restarted during this run: codes after the last logged one were not attempted',
  REFUND_COPY_ONLY: 'Refund check used the night copy only (refunds since the last copy are not seen)',
} as const;
