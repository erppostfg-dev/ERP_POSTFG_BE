/*
 * Operations Analytics (2026-12-15, user): POs received in a period, by channel or by SKU, with qty, PO value and GMV.
 * Page /operations/analytics (viewer). Read only, from the PO Overview tables (master / details_purchase_orders).
 * "Received" = a saved PO (our pipeline, Bulk, D2C transfer or PEPIMS import) whose PO date is in the period; replaced
 * copies (statusActive Inactive, e.g. sent back at Verify) are left out; cancelled POs count (they were received).
 * Numbers are as ordered: qty, poValue, gmv of each line (not the updated ones).
 */
export const ANALYTICS_ROUTES = {
  BASE: '/analytics',
  PO_RECEIVED: '/po-received',
  PO_RECEIVED_OPTIONS: '/po-received/options',
} as const;

/** ?view= : one row per channel, per SKU, or per PO (the drill-down, needs a channel or SKU filter). */
export const ANALYTICS_VIEW = { CHANNEL: 'channel', SKU: 'sku', PO: 'po' } as const;
export type AnalyticsView = (typeof ANALYTICS_VIEW)[keyof typeof ANALYTICS_VIEW];
export const ANALYTICS_VIEWS: readonly AnalyticsView[] = Object.values(ANALYTICS_VIEW);

/** SKU status from the PEP SKU master switch (user 2026-12-15: On = Continued). */
export const SKU_STATUS = { CONTINUED: 'Continued', DISCONTINUED: 'Discontinued', NOT_IN_MASTER: 'Not in master' } as const;
export type SkuStatus = (typeof SKU_STATUS)[keyof typeof SKU_STATUS];
export const SKU_STATUSES: readonly SkuStatus[] = Object.values(SKU_STATUS);

export const ANALYTICS_QUERY = {
  FROM: 'from',
  TO: 'to',
  VIEW: 'view',
  PO_GROUP: 'poGroup',
  CHANNEL: 'channel',
  BRAND: 'brand',
  SKU: 'sku',
  STATUS: 'status',
} as const;

export const ANALYTICS_LIMITS = {
  /** Longest period one request may ask for (days, both ends counted). */
  MAX_DAYS: 400,
  /** Rows of the PO drill-down. */
  MAX_PO_ROWS: 2000,
  /** Shared answer per filter set (s): numbers move only when POs are saved. */
  CACHE_SECONDS: 60,
  /** Periods that ended before today (IST) barely change: kept longer (s) (user 2026-12-15: low server / DB load). */
  PAST_CACHE_SECONDS: 3600,
  /** Dropdown values (s). */
  OPTIONS_CACHE_SECONDS: 300,
} as const;

/* ---- Bulk orders + PO lists tabs (2026-12-15, user: "what all made from the bulk orders, lists of POs to download") */
export const ANALYTICS_ROUTES_MORE = {
  BULK: '/bulk-orders',
  PO_LIST: '/po-list',
  /** PRD piece 5 (2026-12-24): POs shipped from another warehouse than the master's. */
  FACILITY_EXCEPTIONS: '/facility-exceptions',
} as const;

/** How a saved PO reached Uniware (first match wins, in this order). */
export const UNIWARE_HOW = {
  OUTSIDE: 'Made outside POST_FG',
  D2C: 'D2C transfer',
  CREATED: 'Created by POST_FG',
  UPLOADED: 'Downloaded and uploaded',
  WAITING: 'Not in Uniware yet',
} as const;
export type UniwareHow = (typeof UNIWARE_HOW)[keyof typeof UNIWARE_HOW];
export const UNIWARE_HOWS: readonly UniwareHow[] = Object.values(UNIWARE_HOW);

export const ANALYTICS_LIST_QUERY = { HOW: 'how', LINES: 'lines', TYPE: 'type', SUMMARY: 'summary' } as const;

export const ANALYTICS_LIST_LIMITS = {
  /** POs per answer (screen + Excel). */
  MAX_POS: 20000,
  /** Lines per answer (the Excel's Lines sheet). */
  MAX_LINES: 150000,
  /** Bulk orders per answer. */
  MAX_BULK_ORDERS: 5000,
} as const;

/* Insights view (2026-12-15, user: "show all of these so people understand at a glance"). */
export const ANALYTICS_INSIGHTS_ROUTE = '/insights';
export const INSIGHTS = {
  MONTHS: 12,
  MOVERS: 5,
  TOP_SKUS: 10,
  /** A mover needs at least this much PO value in one of the two periods (no noise from tiny SKUs). */
  MOVER_MIN_VALUE: 10000,
  /** A PO counts as cancelled: planning status or Uniware's own status. */
  CANCELLED_PLANNING: 'Cancelled',
  CANCELLED_UNIWARE_PREFIX: 'CANCELLED',
  /** Speed buckets (hours from the PO email / upload to the sale order). */
  FAST_HOURS: 4,
  SLOW_HOURS: 24,
} as const;

/** ?part= of /analytics/insights: each Insights section loads on its own when it scrolls into view (none = all). */
export const INSIGHTS_PART = { GROWTH: 'growth', RISK: 'risk', SPEED: 'speed' } as const;
export type InsightsPart = (typeof INSIGHTS_PART)[keyof typeof INSIGHTS_PART];
export const INSIGHTS_PARTS: readonly InsightsPart[] = Object.values(INSIGHTS_PART);
export const INSIGHTS_LIVE = { WAREHOUSES: 8, BIG_POS: 10 } as const;

/*
 * Night insights = the 'Deep dive' view (2026-12-15, user: "deep overview, heavy calculations on all channels, what is
 * happening in the PO activity, useful for business improvement"; no PEPIMS / data sync any more: everything lives in PO
 * Overview). One run a night on each server's own database (never on a laptop), reads PO Overview (POs, lines, change
 * history), writes ONE app_state row (ANALYTICS_NIGHT.KEY) that the page reads as is. Nothing else is written.
 */
export const ANALYTICS_NIGHT_ROUTE = '/insights/night';
export const ANALYTICS_NIGHT = {
  KEY: 'analytics-night',
  /** Quiet hours: starts 02:00 IST, a server that was down catches up until 07:00 IST. */
  START_IST: { HOUR: 2, MINUTE: 0 },
  END_HOUR_IST: 7,
  /** PO journey, money, gaps: POs with a PO date in the last N days (all PO groups). */
  JOURNEY_DAYS: 180,
  /** Team activity: change history of the last N days. */
  TEAM_DAYS: 30,
  /** Open POs by age (days since PO date): 0-3, 4-7, 8-15, 16+. */
  AGE_BUCKETS: [3, 7, 15],
  /** Dispatched but no invoice: counted once the dispatch is older than this (days). */
  INVOICE_GRACE_DAYS: 2,
  /** A channel 'works with appointments' when this share of its dispatched POs had one. */
  APPT_CHANNEL_SHARE: 0.5,
  /** ...then its open POs older than this (days) with no appointment are a gap. */
  APPT_MIN_AGE_DAYS: 3,
  /** A date typed more than this many days after it happened counts as entered late. */
  LATE_ENTRY_DAYS: 1,
  /** Rows per table on the page. */
  /** An invoice value above this times the PO value is a data error (seen: D2C transfers, 2026-12-15), left out of money. */
  INVOICE_MAX_RATIO: 1.5,
  CHANNEL_ROWS: 12,
  GAP_SAMPLES: 10,
  CHECK_MS: 10 * 60_000,
  /** Windows (days back from yesterday). */
  RECENT_DAYS: 30,
  BEFORE_DAYS: 90,
  RHYTHM_DAYS: 90,
  TREND_MONTHS: 6,
  RUN_RATE_MONTHS: 3,
  /** A channel is 'quiet' when its last PO is older than this many usual gaps (and at least MIN_QUIET_DAYS). */
  QUIET_GAPS: 2,
  MIN_QUIET_DAYS: 3,
  /** Top SKUs (by value, last RHYTHM_DAYS) checked against each channel's orders. */
  WHITESPACE_TOP_SKUS: 20,
  /** Channels with less PO value than this in RHYTHM_DAYS are left out of the per-channel lists. */
  MIN_CHANNEL_VALUE: 50000,
  /** SKUs need this much value in a month to count as a steady grower / faller. */
  MIN_SKU_MONTH_VALUE: 10000,
  STEADY_MONTHS: 3,
  LIST: 10,
  PER_CHANNEL: 8,
  CONCENTRATION_TOP: 5,
} as const;

/** Change-history sources that are a person (the rest = the app / Uniware sync / robots). */
export const PEOPLE_LOG_SOURCES: readonly string[] = ['screen', 'bulk_csv', 'review'];
/** Stage of an open PO in the Deep dive. */
export const OPEN_STAGE = {
  NOT_IN_UNIWARE: 'Not in Uniware yet',
  WAITING: 'In Uniware, not picked',
  PICKING: 'Picking',
  PACKED: 'Packed',
  RTS: 'Ready to ship',
} as const;
export const DATA_GAP = {
  NO_INVOICE: 'Dispatched, no invoice',
  NO_DISPATCH_DATE: 'Dispatched, no dispatch date',
  INVOICE_NO_DISPATCH: 'Invoiced, no dispatch date',
  PAST_EXPIRY: 'Open after the PO expired',
  NO_EXPIRY: 'Open, no expiry date',
  NO_APPOINTMENT: 'Open, no appointment',
  ODD_INVOICE: 'Invoice value looks wrong',
} as const;
