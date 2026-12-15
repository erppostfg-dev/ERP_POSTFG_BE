/*
 * The quick-commerce / B2B in-transit + SOH report (user, 2026-12-01/02; plan ~/.claude/plans/qc-intransit-report-plan-v2.md).
 * A SEPARATE report from the D2C one, built with the SAME stages and rules (user 2026-12-02: "the same logic as the
 * in-transit one"): Final Status (shipments.ts), Export-B2B quantities, combined in-transit, Final SKU / Split1 /
 * Split2 / Sheet35 (final-sku.ts), Entity. Only its inputs (the portals' SOH and GRN files) and channels are its own.
 * Never spread into the D2C INPUT_CATALOG / INTRANSIT_SOURCE.
 */

/** A QC channel: its report name, the names PEPIMS / Uniware give it, its input files. */
export interface QcChannel {
  /** Report name (Channel Name / Channel type of its rows, a Final Sheet35(2) column). */
  name: string;
  /** Channel names in PEPIMS's Shipment_Status / PO_Format (exact). */
  pepims: readonly string[];
  /** Channel names in our masters (intransit_channel_sku_map.channel, master_channel_skus.channel_name), lower case. */
  master: readonly string[];
  /** Its stock-on-hand file, null = no source (shown on the Summary). */
  soh: string | null;
  /** Its GRN file (the merged history), null = none. */
  grn: string | null;
}

export const QC_CHANNELS: readonly QcChannel[] = [
  { name: 'Zepto', pepims: ['Zepto'], master: ['zepto'], soh: 'Zepto_SOH.csv', grn: 'Zepto_GRN.csv' },
  { name: 'Blinkit', pepims: ['Blinkit'], master: ['blinkit'], soh: 'Blinkit_SOH.csv', grn: 'Blinkit_GRN.csv' },
  { name: 'Instamart', pepims: ['Scootsy Logistics'], master: ['scootsy logistics', 'instamart'], soh: 'Instamart_SOH.csv', grn: 'Instamart_GRN.csv' },
  { name: 'Nykaa', pepims: ['Nykaa'], master: ['nykaa'], soh: 'Nykaa_SOH.csv', grn: 'Nykaa_GRN.csv' },
  { name: 'Purplle', pepims: ['Purplle SOR'], master: ['purplle sor', 'purplle'], soh: null, grn: 'Purplle_GRN.csv' },
  { name: 'BigBasket', pepims: ['BigBasket'], master: ['bigbasket'], soh: null, grn: 'BigBasket_GRN.csv' },
];

/**
 * A PO delivered more than this many days ago with no GRN counts as received (user 2026-12-01, kept 2026-12-02: 10
 * days for every QC channel; the D2C report uses 5 for Amazon / Flipkart / Myntra). Env QC_DELIVERED_DAYS overrides.
 */
export const QC_DELIVERED_DAYS = 10;

/**
 * The QC report's Stock Types of an in-transit line (user, 2026-12-10): the line's Final Status, in this order (the
 * stock on hand is 'SOH'). 'Intransit' is only the lines whose status is Intransit.
 */
export const QC_STATUS_ORDER = ['Working', 'Working Hold', 'RTS', 'Intransit', 'Manual Check'] as const;
export type QcStatus = (typeof QC_STATUS_ORDER)[number];
/** A line with no PEPIMS shipment status (the PO is in PO_Format only) counts as this, as Intransit_Stock does. */
export const QC_NO_STATUS: QcStatus = 'Manual Check';

/**
 * The B2B report's Stock Types in the order of the flow (user, 2026-12-11): what Uniware has not allocated yet, then
 * the PO's stage (Working, Working Hold, RTS, Dispatched), Manual Check (stage unknown); stock on hand ('SOH') apart.
 *   - 'Unallocated (Uniware)' = the Open PO Qty (Unallocated + Unfulfillable) of Working / Working Hold lines as rows
 *     of its own, counted in Total Units. A Manual Check line counts its Open PO Qty in its own units (Manual Check =
 *     all the units of POs whose stage is not known). The Open PO Qty column stays beside the status rows as a memo
 *     (never added again).
 *   - 'Dispatched' is the Final Status 'Intransit' (renamed in the B2B workbook only; D2C keeps 'Intransit').
 *   - Total In-transit = Working + RTS + Dispatched (QC_TOTAL_INTRANSIT); Working Hold and Manual Check are apart.
 */
export const QC_STOCK = { UNALLOCATED: 'Unallocated (Uniware)', DISPATCHED: 'Dispatched', SOH: 'SOH' } as const;
export const QC_FLOW = [QC_STOCK.UNALLOCATED, 'Working', 'Working Hold', 'RTS', QC_STOCK.DISPATCHED, 'Manual Check'] as const;
export type QcFlowType = (typeof QC_FLOW)[number];
export const QC_TOTAL_INTRANSIT: readonly QcFlowType[] = ['Working', 'RTS', QC_STOCK.DISPATCHED];
/** The Stock Type of a counted line's Final Status. */
export const QC_STOCK_TYPE_OF: Readonly<Record<QcStatus, QcFlowType>> = {
  Working: 'Working', 'Working Hold': 'Working Hold', RTS: 'RTS', Intransit: QC_STOCK.DISPATCHED, 'Manual Check': 'Manual Check',
};

/**
 * Open PO Qty (user, 2026-12-10): what Uniware still has to allocate or cannot fulfil (Export-B2B Unallocated +
 * Unfulfillable Quantity) on sale orders of POs not yet shipped. RTS / Intransit lines count none (a leftover there is
 * a short shipment); COMPLETE / CANCELLED sale orders count none; never more than ordered - cancelled - already
 * counted in transit. Counted in Total Units, GMV and COGS; combos split like the stock.
 */
export const QC_OPEN_PO = {
  COLUMN: 'Open PO Qty',
  STATUSES: ['Working', 'Working Hold', 'Manual Check'] as readonly QcStatus[],
  CLOSED_ORDERS: ['COMPLETE', 'CANCELLED'] as readonly string[],
  /** POs named in the "open qty on 2+ live sale orders" warning. */
  WARN_LIST: 5,
} as const;

/** The channel-code master of the QC report (masters-export.ts exportQcCodeMap): one row per (channel, code). */
export const QC_CODE_MAP_FILE = 'QC Code Map.csv';
export const QC_CODE_MAP_COLUMNS = ['Channel', 'Code', 'EAN', 'SKU Code', 'Source', 'Consider'] as const;
/** QC Code Map sources, in the order they are tried after the D2C Channel SKU Mapping. */
export const QC_CODE_SOURCE = {
  CHANNEL_SKU_MAPPING: 'Channel SKU Mapping',
  INTRANSIT_MAP: 'In-transit channel SKU map',
  CHANNEL_MASTER: 'Channel SKU master',
  PEPIMS_LINES: 'PEPIMS PO lines',
  EAN_CHANNEL: 'EAN (channel SKU master)',
  EAN_PRODUCT: 'EAN (product master)',
  CONFLICT: 'Conflict (PEPIMS lines give several SKUs)',
  NOT_MAPPED: 'Not mapped',
} as const;

/**
 * The QC input files: [name, required columns] (header names after trimming). Each is the source's own file saved as
 * CSV (a portal download, a GRN mail's sheet, or the merged GRN history).
 */
export const QC_INPUT_CATALOG: readonly (readonly [string, readonly string[]])[] = [
  ['Zepto_SOH.csv', ['City', 'SKU Code', 'SKU Name', 'EAN', 'Units']],
  ['Zepto_GRN.csv', ['PO Code', 'GRN Quantity']],
  ['Blinkit_SOH.csv', ['backend_facility_name', 'item_id', 'item_name', 'backend_inv_qty', 'frontend_inv_qty']],
  ['Blinkit_GRN.csv', ['po_number', 'Item Code', 'Quantity - GRN']],
  ['Instamart_SOH.csv', ['City', 'FacilityName', 'SkuCode', 'SkuDescription', 'WarehouseQtyAvailable']],
  ['Instamart_GRN.csv', ['POCODE', 'EXTERNPOCODE', 'GRNRCVDQTY']],
  ['Nykaa_SOH.csv', ['Location Name', 'Product Code', 'Product Name', 'Barcode', 'Lot Qty (SOH)']],
  ['Nykaa_GRN.csv', ['PO Number', 'GRN Qty', 'GRN Status']],
  ['Purplle_GRN.csv', ['PO NUMBER', 'GRN QUANTITY (SUM)']],
  ['BigBasket_GRN.csv', ['PO No', 'Sku Code', 'Accepted Quantity']],
];

export const QC_REPORT_NAME = 'QC_InTransit_SOH_Report.xlsx';

// ---- server (R1 step 2, 2026-12-02) ------------------------------------------------------------------------------

/** The QC input files that are GRN files (kept as a merged history), and the SOH ones (a copy per day). */
export const QC_GRN_FILES: readonly string[] = QC_CHANNELS.flatMap((c) => (c.grn ? [c.grn] : []));
export const QC_SOH_FILES: readonly string[] = QC_CHANNELS.flatMap((c) => (c.soh ? [c.soh] : []));

/**
 * The GRN history (plan v2 "GRN history"): a new GRN file replaces the history rows of each group it holds (newest
 * wins), other rows stay; rows older than QC_GRN_KEEP_DAYS (by the day they came in, column QC_GRN_RECEIVED_COLUMN) go.
 *   Zepto     PO + GRN Code      (the portal gives at most a month at a time)
 *   Blinkit   PO                 (one PO per mail; no GRN date in the file)
 *   Instamart PO                 (the 30-day mail)
 *   Nykaa     PO + GRN Number
 *   Purplle   PO                 (PO-level sums)
 *   BigBasket PO + GRN No        (one mail per GRN)
 */
export const QC_GRN_GROUP: Readonly<Record<string, readonly string[]>> = {
  'Zepto_GRN.csv': ['PO Code', 'GRN Code'],
  'Blinkit_GRN.csv': ['po_number'],
  'Instamart_GRN.csv': ['POCODE'],
  'Nykaa_GRN.csv': ['PO Number', 'GRN Number'],
  'Purplle_GRN.csv': ['PO NUMBER', 'DID INV'], // one row per invoice of a PO (2026-12-03)
  'BigBasket_GRN.csv': ['PO No', 'GRN No'],
};
export const QC_GRN_KEEP_DAYS = 95;
export const QC_GRN_RECEIVED_COLUMN = 'Received On';
/** A day's SOH copy is used for this many days after it (then the channel has no SOH). */
export const QC_INPUT_DAYS = 30;

/**
 * GRN reports that come by mail to the intake mailbox (via the SupplyPO group, so searched by subject phrases; 2026-12-01).
 * Each new mail is merged into its file's history, oldest first; a mail already merged is never read again.
 */
export const QC_GRN_MAILS: readonly { file: string; subject: readonly string[]; attachment: RegExp }[] = [
  // "GRN REPORT | PEP TECHNOLOGIES PRIVATE LIMITED | Last 30 Days" (phrases: the whole subject never matches as one)
  { file: 'Instamart_GRN.csv', subject: ['GRN REPORT', 'PEP TECHNOLOGIES', 'Last 30 Days'], attachment: /\.xlsx$/i },
  { file: 'Blinkit_GRN.csv', subject: ['PAN India GRN'], attachment: /Consolidated-GRN-Report.*\.xlsx$/i },
  { file: 'BigBasket_GRN.csv', subject: ['GRN Completed for'], attachment: /\.xlsx$/i },
];
/** How far back the mailbox is searched for GRN mails. */
export const QC_GRN_MAIL_DAYS = 35;

/** A QC build's steps (options.step), besides the D2C ones it shares (building, saving, done). */
export const QC_STEP = {
  READING_MAILS: 'reading GRN mails',
  READING_PEPIMS: 'fetching pepims',
  FETCHING_PORTALS: 'fetching portal files',
  READING_UNIWARE: 'fetching Uniware exports',
} as const;

// ---- portal robots (R2, 2026-12-03; plan ~/.claude/plans/qc-r2-robots-plan-v2.md) ------------------------------------

/** The portals whose files a B2B build for today fetches by robot, in the order they are opened. */
export const QC_PORTALS = ['zepto', 'purplle', 'instamart', 'nykaa', 'blinkit'] as const;
export type QcPortal = (typeof QC_PORTALS)[number];
export type QcPortalReportKind = 'soh' | 'grn';

/** One report a robot asks a portal for, and the QC file it becomes. */
export interface QcPortalReport {
  portal: QcPortal;
  report: QcPortalReportKind;
  file: string;
  /** The portal's own name of the report (Zepto's Report Type). */
  portalName: string;
}

export const QC_PORTAL_REPORTS: readonly QcPortalReport[] = [
  { portal: 'zepto', report: 'soh', file: 'Zepto_SOH.csv', portalName: 'Vendor Inventory_F' },
  { portal: 'zepto', report: 'grn', file: 'Zepto_GRN.csv', portalName: 'GRN' },
  { portal: 'purplle', report: 'grn', file: 'Purplle_GRN.csv', portalName: 'PO' },
  { portal: 'instamart', report: 'soh', file: 'Instamart_SOH.csv', portalName: 'Stock On Hand' },
  // R3 (2026-12-08): Nykaa SOH + GRN in ONE login a day; Blinkit SOH (its GRN comes by mail)
  { portal: 'nykaa', report: 'soh', file: 'Nykaa_SOH.csv', portalName: 'Inventory Details' },
  { portal: 'nykaa', report: 'grn', file: 'Nykaa_GRN.csv', portalName: 'GRN Report' },
  { portal: 'blinkit', report: 'soh', file: 'Blinkit_SOH.csv', portalName: 'SOH Details Excel' },
];

/** Where each portal is (checked in the lab, 2026-11-19 .. 12-01). */
export const QC_PORTAL_URLS = {
  zepto: { login: 'https://brands.zepto.co.in/login', reports: 'https://brands.zepto.co.in/vendor/reports' },
  purplle: { login: 'https://purplle.finapiq.com/signIn', home: 'https://purplle.finapiq.com/vda?tab=vendor_portal', grn: 'https://purplle.finapiq.com/vda?tab=for_verification' },
  instamart: { login: 'https://partner.instamart.in/', downloads: 'https://partner.instamart.in/im-vendor/downloads' },
  nykaa: {
    login: 'https://seller.nykaa.com/login',
    history: 'https://seller.nykaa.com/download-history',
    grn: 'https://seller.nykaa.com/warehouse/grn-listing',
    inventory: 'https://seller.nykaa.com/planning/catalogue/listing',
  },
  blinkit: { login: 'https://partnersbiz.com/', soh: 'https://partnersbiz.com/app/soh', requests: 'https://partnersbiz.com/app/report-requests' },
} as const;

/** The saved login of each portal (s3/caches.ts CACHE_FILES). */
export const QC_PORTAL_SESSION_FILE: Readonly<Record<QcPortal, string>> = {
  zepto: 'zepto-session.json',
  purplle: 'purplle-session.json',
  instamart: 'instamart-session.json',
  nykaa: 'nykaa-session.json',
  blinkit: 'blinkit-session.json',
};

/**
 * Portals that must run in Chrome's new headless (the full browser, hidden) whatever QC_ROBOT_BROWSER says: Nykaa's
 * bot check refused the headless shell (lab, 2026-11-19 / 12-01).
 */
export const QC_PORTAL_NEEDS_NEW_HEADLESS: readonly QcPortal[] = ['nykaa'];

/**
 * Portals the robot only visits with a person's login (Connect Nykaa on the B2B page, 2026-12-14): Nykaa's reCAPTCHA
 * picture check stops every login from the server, so the server never opens its login form or asks for a code.
 */
export const QC_PERSON_LOGIN_PORTALS: readonly QcPortal[] = ['nykaa'];

/** What the B2B build and page say about the Nykaa login (user 2026-12-14). */
export const QC_NYKAA_LOGIN_TEXT = {
  MISSING: 'Nykaa is not connected - press Connect Nykaa on the B2B report page (log in to seller.nykaa.com in your Chrome first), or upload the Nykaa files by hand.',
  STOPPED: 'The Nykaa login stopped working (someone may have logged out or logged in again) - connect it again and rerun, or upload the files by hand.',
} as const;

/** How a report of a build ended. */
export const QC_PORTAL_STATUS = {
  /** downloaded now */
  FETCHED: 'fetched',
  /** downloaded earlier today */
  ALREADY: 'already',
  /** requested, not ready yet: the earlier copy is used, a later build collects it */
  WAITING: 'waiting',
  LOGIN_NEEDED: 'login_needed',
  FAILED: 'failed',
  SKIPPED: 'skipped',
} as const;
export type QcPortalStatus = (typeof QC_PORTAL_STATUS)[keyof typeof QC_PORTAL_STATUS];

/** No new request after this IST time (a build near midnight would file it under the wrong day). */
export const QC_PORTAL_LAST_CLAIM_IST = '23:45';
/** Ledger entries are kept this long. */
export const QC_PORTAL_LEDGER_DAYS = 7;
