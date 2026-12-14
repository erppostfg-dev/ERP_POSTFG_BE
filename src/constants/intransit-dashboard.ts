/*
 * The in-transit Dashboard (2026-12-13, plan v2): a third pill on In-transit Stock. Nothing new is stored on a build:
 * the day totals come from what the builds already keep (B2C result.whSummary, B2B summary = result.channels), the
 * picked day's splits and the SKU drill are worked out in the browser from the build's CSVs.
 */

/** The trend: days asked for (default / most) and where each report's line starts (older builds counted by other rules). */
export const DASH_TREND = {
  DAYS_DEFAULT: 30,
  DAYS_MAX: 90,
  /** The WH table with the D2C rows by facility (2026-11-02): B2C totals before it are not comparable. */
  B2C_START: '2026-11-02',
  /** The first B2B (QC) builds. */
  B2B_START: '2026-12-02',
  /** GET /dashboard/day looks this many days back for the newest final build on or before the day. */
  DAY_LOOK_BACK_DAYS: 90,
} as const;

/** Days a report's rules changed (a marker on the trend: a step there may be the rule, not the stock). */
export const DASH_RULE_CHANGES: readonly { day: string; kind: 'report' | 'qc_report'; text: string }[] = [
  { day: '2026-11-30', kind: 'report', text: 'Entity added (stock per entity by facility)' },
  { day: '2026-12-02', kind: 'report', text: 'Unsynced (quarantined) stock taken out of the WH table' },
  { day: '2026-12-10', kind: 'qc_report', text: 'B2B: units per PO status; open PO units counted' },
  { day: '2026-12-11', kind: 'qc_report', text: 'B2B: the flow layout (Unallocated, Working, Working Hold, RTS, Dispatched, Manual Check)' },
];

/** The sheets whose row count is an issue count, per run kind (counts from sheet_rows; opened in the CSV viewer). */
export const DASH_ISSUE_SHEETS: Readonly<Record<'report' | 'qc_report', readonly string[]>> = {
  report: [
    'Missing_Items_Report', 'Final SKU Not Mapped', 'Final SKU Code Missing', 'SKU not available in Split1', 'SKU not available in Split2',
    'SKU not available in Sheet35(2)', 'PO_Not_Found_in_Export_B2B',
  ],
  qc_report: [
    'Missing_Items_Report', 'Final SKU Not Mapped', 'Final SKU Code Missing', 'SKU not available in Split1', 'SKU not available in Split2',
    'SKU not available in Sheet35(2)', 'PO_Not_Found_in_Export_B2B',
  ],
};

/**
 * Sheets a B2B (QC) build also saves as sheets/<sheet>.csv.gz beside its workbook (2026-12-13, user: yes), for the
 * dashboard's B2B drill and openable issues. Builds before this have only the workbook.
 */
export const QC_DASH_SHEETS = ['Sheet35(2)', 'Code_Mapping', 'PO_Not_Found_in_Export_B2B'] as const;
/** Their folder, in the build's output folder and beside its workbook. */
export const QC_SHEETS_DIR = 'sheets';
/** The warning a B2B build carries when its dashboard sheets were not saved (the build itself is fine). */
export const QC_SHEETS_WARNING = 'The dashboard sheets were not saved';

/** Where a SKU's brand came from (the drill's "Brand from" column). */
export const DASH_BRAND_FROM = { MASTER: 'master', CODE: 'code', UNKNOWN: 'unknown' } as const;
export type DashBrandFrom = (typeof DASH_BRAND_FROM)[keyof typeof DASH_BRAND_FROM];

/**
 * A SKU's brand for the dashboard (user, 2026-12-13), from master_skus.brand_name only (no Common Registry tables: not
 * on prod). DISPLAY: the spellings seen, matched without case or spaces, to one name each (Shades and Drip N Dip are
 * brands of their own). A spelling not listed is shown as the master has it (trimmed). No brand ('' / '0', NO_BRAND)
 * or no master row: guessed from the SKU code (PREFIX_RULES, first match), else Unknown (a list to fix).
 */
export const DASH_BRAND = {
  UNKNOWN: 'Unknown',
  DISPLAY: {
    mcaffeine: 'mCaffeine',
    mcaffiene: 'mCaffeine',
    mcaffeiene: 'mCaffeine',
    'm caffeine': 'mCaffeine',
    hyphen: 'Hyphen',
    fein: 'Fien',
    fien: 'Fien',
    'fien by mcaffeine': 'Fien',
    shades: 'Shades',
    'mcaffeine shades': 'Shades',
    'drip n dip': 'Drip N Dip',
    dnd: 'Drip N Dip',
  } as Readonly<Record<string, string>>,
  PREFIX_RULES: [
    [/^HYP/i, 'Hyphen'],
    [/^(MCAF|MCF)/i, 'mCaffeine'],
    [/MCAF/i, 'mCaffeine'],
  ] as readonly (readonly [RegExp, string])[],
  /** The brands CSV is kept in memory this long. */
  CACHE_MS: 600_000,
  CSV_HEADER: ['SKU Code', 'Brand', 'Brand from'],
} as const;
