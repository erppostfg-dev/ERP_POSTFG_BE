/*
 * Open Sale SKU Transfer mail -> D2C transfer drafts (2026-12-09, plan ~/.claude/plans/open-sale-mail-plan-v2.md).
 * A daily mail "Open Sale SKU Transfer | Mother WH to Gurgaon3 / Mumbai2 / Kolkata3 | up to <d Mon yyyy>" from the
 * Founder's Office (an .xlsx; its "Transfer detail" sheet lists SKU, mother warehouse, city, qty) becomes one DRAFT
 * transfer per warehouse -> city. User decisions (2026-12-09): drafts only (Ops presses Create SO); the newest mail
 * replaces earlier mail drafts still untouched; "MWH to close first" lines kept with their note in Remarks; only the
 * report's sender is trusted; type Internal, channel McaffeineB2C (Hyphen warehouses too); reference ends |P0 and the
 * Priority is the mail's Remark (user 2026-12-18; was P0 for all since 2026-12-10); bad lines skipped and listed, a failed pair keeps its earlier draft; an earlier draft
 * kept (edited / Create SO tried) gets an overlap note on the new one; an older report is ignored.
 * Drafts are written ONLY on the prod database with D2C_OPEN_SALE_MAIL_LIVE=true (open-sale/mode.ts); anywhere else a
 * run is a dry run that writes nothing but its own record.
 */

export const OPEN_SALE_MAIL = {
  /** The subject (any Fwd: / Re: in front); group 1 = the "up to" date. */
  SUBJECT: /Open Sale SKU Transfer\s*\|\s*Mother WH to [^|]*\|\s*up to\s+(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})/i,
  /** Gmail search (read-only scope); `-from:me` keeps our own summary mails out. */
  QUERY: 'subject:"Open Sale SKU Transfer" has:attachment -from:me',
  /** The one attachment read. */
  ATTACHMENT: /open.?sale.*\.xlsx$/i,
  /** Only these From addresses are used (user decision 4). A code change, on purpose. */
  TRUSTED_SENDERS: ['sadaquat.hussain@mcaffeine.com'] as readonly string[],
  /** Gmail's own Authentication-Results starts with this authserv-id (the first such header is the one to trust). */
  AUTH_SERVER: 'mx.google.com',
  /** Headers read from a mail (the body is never read). */
  HEADERS: ['From', 'Subject', 'Date', 'Message-ID', 'Authentication-Results'] as readonly string[],
  POLL_MINUTES: 15,
  FIRST_DELAY_MS: 90_000,
  /** First run (no record yet): mails of the last N days; later runs: since the last check minus a day. */
  LOOKBACK_DAYS: 3,
  /** At most this many mails looked at per run. */
  MAX_MAILS: 50,
  LOCK: 'd2c-open-sale-mail',
  /** Every draft (user, 2026-12-09). */
  CHANNEL: 'McaffeineB2C',
  /** A per-sender channel override (none today). */
  CHANNEL_BY_SENDER: {} as Readonly<Record<string, string>>,
  /** A route with 2+ Uniware channels: the one to use, by `${SENDER}>${Location}` (none today: such a pair is skipped). */
  UNIWARE_CHANNEL_BY_LANE: {} as Readonly<Record<string, string>>,
  TYPE: 'Internal',
  /**
   * The reference tag of every Open Sale draft: `<prefix>|<date>|<NN>|P0` (user, 2026-12-10). Since 2026-12-18 the
   * draft's Priority is the mail's Remark (OpenSale, LowAgeSku, ...); this is also the Priority of a blank Remark.
   */
  PRIORITY: 'P0',
  /** Group of a draft: `OpenSale <ddMonyyyy> <SENDER>-><Location>`; also how earlier mail drafts are found. */
  GROUP_PREFIX: 'OpenSale ',
  /** Record sizes. */
  KEEP_MAILS: 20,
  KEEP_SEEN: 300,
  KEEP_IGNORED: 10,
  MAX_PROBLEMS: 300,
  NOTIFY_LINK: '/operations/d2c-transfers',
  /** Must never contain "Open Sale SKU Transfer" (it would match our own search). */
  NOTIFY_SUBJECT: (upTo: string) => `POST_FG: Open Sale drafts - up to ${upTo}`,
} as const;

/** The "Transfer detail" sheet (first tab when renamed). Aliases are normalised: lower case, letters + digits only. */
export const OPEN_SALE_SHEET = 'Transfer detail';
export const OPEN_SALE_COLUMNS = {
  rank: { label: 'Priority', aliases: ['priority', 'rank'], required: false },
  sku: { label: 'SKU', aliases: ['sku', 'skucode'], required: true },
  name: { label: 'Name', aliases: ['name', 'skuname'], required: false },
  sender: { label: 'From (Mother WH)', aliases: ['frommotherwh', 'from', 'motherwh'], required: true },
  location: { label: 'To facility', aliases: ['tofacility', 'to', 'tolocation'], required: true },
  qty: { label: 'Transfer qty', aliases: ['transferqty', 'qty'], required: true },
  remark: { label: 'Remark', aliases: ['remark'], required: false },
  note: { label: 'MWH to close first', aliases: ['mwhtoclosefirst'], required: false },
} as const;
export type OpenSaleColumn = keyof typeof OPEN_SALE_COLUMNS;
/** The header row is looked for in the first N rows. */
export const OPEN_SALE_HEADER_SCAN = 10;

/** What happened to a mail (the record's status). */
export const OPEN_SALE_STATUS = {
  APPLIED: 'applied',
  DRY_RUN: 'dry_run',
  REFUSED: 'refused',
  DUPLICATE_FILE: 'duplicate_file',
  OLDER: 'older',
  OLDER_REPORT: 'older_report',
  FAILED: 'failed',
} as const;
export type OpenSaleStatus = (typeof OPEN_SALE_STATUS)[keyof typeof OPEN_SALE_STATUS];

export const OPEN_SALE_MODE = { LIVE: 'live', DRY_RUN: 'dry_run' } as const;
export type OpenSaleMode = (typeof OPEN_SALE_MODE)[keyof typeof OPEN_SALE_MODE];

/** Why an earlier mail draft was not cancelled. */
export const OPEN_SALE_KEPT = {
  EDITED: 'edited by Ops',
  SO_TRIED: 'Create SO tried',
  LANE_FAILED: 'new mail failed for this lane',
} as const;
