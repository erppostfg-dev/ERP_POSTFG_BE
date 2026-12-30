/*
 * Open PO Working (2026-12-02, step 1 = masters + settings; handoff PromptForClaude/Open_PO_Working/OPEN_PO_WORKING.md).
 * Rules and masters live in POST_FG (never read from the planners' Excel; the Excel is loaded ONCE by npm run opw:load).
 * Own NEW tables only (TABLES.OPW_*): nothing existing is changed by this feature.
 */

/** How a channel's POs take stock (allocation order B2B -> B2C -> D2C, design lib/working.ts). */
export const OPW_PO_TYPES = ['B2B', 'B2C', 'D2C'] as const;
export type OpwPoType = (typeof OPW_PO_TYPES)[number];

/**
 * PO working board (user 2026-12-15): how a channel's POs reach it. Drop-in = we deliver to the channel's warehouse (last
 * dispatch day = appointment - transit days); Pickup = the channel picks up from our warehouse (Amazon, Flipkart: ready on
 * the appointment day, no transit days of ours). Empty = Drop-in.
 */
export const OPW_DELIVERY = { DROP_IN: 'Drop-in', PICKUP: 'Pickup' } as const;
export const OPW_DELIVERY_TYPES = [OPW_DELIVERY.DROP_IN, OPW_DELIVERY.PICKUP] as const;
/** The mode shown for a pickup PO (the channel collects it; no lane of ours). */
export const OPW_PICKUP_MODE = 'Pickup';

/**
 * PO working board (user 2026-12-15): every open PO is Critical, Priority or Normal; stock goes in that order (then the
 * earliest last dispatch day, picking started, channel priority, bigger PO). Critical = the last dispatch day is today (or
 * has passed); Priority = it is within PRIORITY_DAYS after today, or a planner escalated the PO; Normal = the rest. The
 * board's 'channel goes out of stock within 10 days (SOH / DRR)' rule waits for channel SOH + DRR (backlog C15).
 */
export const OPW_CLASS = {
  CRITICAL: 'critical', PRIORITY: 'priority', NORMAL: 'normal',
  /** Last dispatch day within today + 1 .. today + PRIORITY_DAYS = Priority. */
  PRIORITY_DAYS: 2,
  LABEL: { critical: 'Critical', priority: 'Priority', normal: 'Normal' } as Record<string, string>,
  RANK: { critical: 0, priority: 1, normal: 2 } as Record<string, number>,
  /** Note on an escalation (and on taking it back). */
  NOTE_MAX: 500,
} as const;
export type OpwClass = 'critical' | 'priority' | 'normal';

/*
 * Destinations (user 2026-12-03, logistics' tat_master.xlsx): a lane = warehouse -> RATE CITY (logistics' TAT cities:
 * Chennai, Pune, Rest of South ...). A PO's delivery location finds its rate city by its PINCODE first
 * (opw_pincode_rate_cities), else by its CITY as spelt on the location (opw_city_rate_cities). Zones are not used.
 */

/** Transport modes, cheapest first (the engine picks the cheapest mode that meets the critical date). */
export const OPW_MODES = ['PTL', 'FTL', 'Train', 'Air'] as const;

/**
 * Rollout step A (2026-12-16, PRD 'Open PO Working: rollout improvements' 1 + 2): working / dispatch dates, the mode
 * picked again on every change, Critical reasons. Pure rules in modules/po-working/opw-dates.ts.
 */
export const OPW_DATES = {
  /** The mode tried first is the cheapest (PRD: PTL -> Train -> Air); FTL (full truck) only when nothing else is there. */
  MODE_ORDER: ['PTL', 'Train', 'Air', 'FTL'],
  AIR: 'Air',
  WORKING_BEFORE_DISPATCH: 1,
  /** Pickup: ready (dispatch) = appointment - 1, working = appointment - 2. */
  PICKUP_READY_DAYS: 1,
  PICKUP_WORKING_DAYS: 2,
  FIELD: { WORKING: 'working', DISPATCH: 'dispatch' },
  CRITICAL: { DISPATCH_TODAY: 'dispatch_today', AIR_ONLY: 'air_only', APPOINTMENT_AT_RISK: 'appointment_at_risk', CHANNEL_OUT: 'channel_out' },
  CRITICAL_TEXT: {
    dispatch_today: 'Dispatch today', air_only: 'Air only', appointment_at_risk: 'Appointment at risk',
  } as Record<string, string>,
  CHANNEL_OUT_TEXT: (sku: string, days: number, more: number) => `Channel runs out of ${sku} ${days < 1 ? 'today' : `in ${days} d`}${more ? ` (+${more} SKUs)` : ''}`,
} as const;
export type OpwDateField = 'working' | 'dispatch';

/** The masters of Open PO Working (address :type, opw_change_logs.master). */
export const OPW_MASTER = {
  CHANNEL_RULE: 'channel-rules',
  WAREHOUSE: 'warehouses',
  RATE_CITY: 'rate-cities',
  LANE: 'lanes',
  PINCODE: 'pincodes',
  CITY: 'cities',
  SKU_PACK: 'sku-packs',
  /** 2026-12-08: transfer days per warehouse pair (from mother -> to warehouse); missing pair = setting transferDays. */
  TRANSFER_DAY: 'transfer-days',
  /** Step 5 (2026-12-07): planners' virtual stock (promised, not in Uniware yet) per mother warehouse x SKU. */
  VIRTUAL_STOCK: 'virtual-stock',
  /** Step 5: planners' remark per mother warehouse x SKU on the SKU short tab. */
  SKU_REMARK: 'sku-remarks',
  /** The settings (one app_state value): history only. */
  SETTINGS: 'settings',
} as const;
export type OpwMaster = (typeof OPW_MASTER)[keyof typeof OPW_MASTER];
/** Step 10 (2026-12-07): the planners' masters an editor of the page may change; every other master + the settings need
 * CAPABILITY.OPW_RULES (rules & masters). */
export const OPW_PLANNER_MASTERS: readonly string[] = [OPW_MASTER.VIRTUAL_STOCK, OPW_MASTER.SKU_REMARK];

export const OPW_LOG_ACTION = { CREATED: 'created', UPDATED: 'updated', ACTIVATED: 'activated', DEACTIVATED: 'deactivated' } as const;
export const OPW_LOG_SOURCE = { SCREEN: 'screen', BULK: 'bulk_upload', EXCEL_LOAD: 'excel_load' } as const;

/** Limits of the master fields. */
export const OPW_LIMITS = {
  PRIORITY: { min: 1, max: 9 },
  /** Minimum fill % of a channel (below it the channel cancels the whole PO). */
  FILL_PCT: { min: 1, max: 100 },
  /** Buffer / putaway days of a warehouse. */
  WH_DAYS: { min: 0, max: 30 },
  TAT_DAYS: { min: 0, max: 60 },
  /** Days after the PO date taken as the appointment when a PO has none (channel rule; Blinkit 9, others 10, pickup 5). */
  ASSUME_DAYS: { min: 0, max: 60 },
  TABLES: { min: 0, max: 500 },
  UNITS_PER_TABLE: { min: 1, max: 100_000 },
  CASE_PACK: { min: 1, max: 100_000 },
  /** Virtual stock units per entry. */
  VIRTUAL_QTY: { min: 1, max: 10_000_000 },
  /** Note on a virtual stock entry / an SKU remark. */
  NOTE_MAX: 500,
  CITY_MAX: 100,
  RATE_CITY_MAX: 50,
  GROUP_MAX: 50,
  REMARK_MAX: 1000,
  /** Rows per bulk upload. */
  BULK_ROWS: 5000,
  /** History rows per answer. */
  HISTORY_MAX: 500,
} as const;

/** An Indian pincode: 6 digits, not starting with 0. */
export const OPW_PINCODE_RE = /^[1-9]\d{5}$/;

/** app_state key of the settings. */
export const OPW_SETTINGS_KEY = 'opw:settings';

/** The settings and their defaults (design lib/working.ts; user 2 Dec). */
export const OPW_DEFAULT_SETTINGS = {
  /** B2B POs take only stock with at least this many months of shelf life left. */
  b2bMinShelfMonths: 18,
  /** B2C channels: replenish for this many days of their sales. */
  b2cReplenishDays: 15,
  /** PM 8 Dec: replenish days for mother -> child warehouse transfers (MUM_WAREHOUSE2 -> mCaff_Mumbai3 ...). */
  replenishDaysMwhToCwh: 35,
  /** PM 8 Dec: replenish days for Amazon / Myntra / Flipkart. */
  replenishDaysMarketplace: 45,
  /** Cost of recalling one unit (Rs), used in the loss of a "Recall" option. */
  recallCostPerUnit: 6,
  /** PM design 29 Dec: waiting for inward must save at least this % of the PO value ... */
  holdMinSavePct: 5,
  /** ... or this many Rs, whichever is more (waiting only for today's putaway is always fine). */
  holdMinSaveValue: 20_000,
  /** PM design 29 Dec: a hold that lands later than PO date + this many days is not recommended when sending now lands in time (0 = off). */
  deliveryTargetDays: 10,
  /** Days to move stock between our warehouses. */
  transferDays: 2,
  /** A load below this weight (kg) cannot go FTL. */
  ftlMinKg: 400,
  /** The engine's daily run (IST, HH:MM). */
  dailyRunTime: '08:00',
  /** Step 6: which option wins when two lose the same, B2B POs (no PO type = B2B). Allocate always comes first. */
  tieOrderB2b: 'hold,transfer,appointment_change,cancel_short',
  /** Step 6: the same for the other PO types (B2C / D2C ...): cancelling the short qty first (the design). */
  tieOrderB2c: 'cancel_short,hold,transfer,appointment_change',
  /** Step 7: reasons a planner picks when the final action is not the recommended one (the design's list), one per line on the screen. */
  overrideReasons: 'Stock expected sooner;Channel relationship;Data incorrect;Other',
} as const;
/** The settings that are text (the rest are numbers). */
export const OPW_TEXT_SETTINGS = ['dailyRunTime', 'tieOrderB2b', 'tieOrderB2c', 'overrideReasons'] as const;
/** Settings that do not change the plan: saving them does not run the engine again. */
export const OPW_NO_RERUN_SETTINGS: readonly string[] = ['overrideReasons'];
/** Override reasons: separator in the stored value, how many, length of one. */
export const OPW_REASONS = { SEP: ';', MIN: 1, MAX: 15, LEN: 60 } as const;
/** Options a tie order lists (each exactly once). */
export const OPW_TIE_OPTIONS = ['hold', 'transfer', 'appointment_change', 'cancel_short'] as const;
export type OpwSettings = { -readonly [K in keyof typeof OPW_DEFAULT_SETTINGS]: (typeof OPW_DEFAULT_SETTINGS)[K] extends string ? string : number };

/** Range of each number setting. */
export const OPW_SETTING_RANGE: Record<Exclude<keyof OpwSettings, (typeof OPW_TEXT_SETTINGS)[number]>, { min: number; max: number; int?: boolean }> = {
  b2bMinShelfMonths: { min: 0, max: 60, int: true },
  b2cReplenishDays: { min: 0, max: 120, int: true },
  replenishDaysMwhToCwh: { min: 0, max: 120, int: true },
  replenishDaysMarketplace: { min: 0, max: 120, int: true },
  recallCostPerUnit: { min: 0, max: 10_000 },
  holdMinSavePct: { min: 0, max: 100 },
  holdMinSaveValue: { min: 0, max: 10_000_000 },
  deliveryTargetDays: { min: 0, max: 120, int: true },
  transferDays: { min: 0, max: 30, int: true },
  ftlMinKg: { min: 0, max: 100_000 },
};
export const OPW_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Addresses under /po-working. */
export const OPW_ROUTES = {
  BASE: '/po-working',
  SETTINGS: '/settings',
  SETTINGS_HISTORY: '/settings/history',
  LIST: '/masters/:type',
  ADD: '/masters/:type',
  EDIT: '/masters/:type/:id',
  ACTIVE: '/masters/:type/:id/active',
  HISTORY: '/masters/:type/:id/history',
  BULK_CHECK: '/masters/:type/bulk/check',
  BULK_APPLY: '/masters/:type/bulk/apply',
  OPTIONS: '/options',
  STOCK_STATUS: '/stock/status',
  STOCK: '/stock',
  STOCK_REFRESH: '/stock/refresh',
  OPEN_POS: '/open-pos',
  COMPLETE_POS: '/complete-pos',
  ENGINE_STATUS: '/engine/status',
  ENGINE_RUN: '/engine/run',
  ENGINE_PO: '/engine/pos/:uid',
  SKU_SHORT: '/sku-short',
  SKU_SHORT_POS: '/sku-short/pos',
  PARTIAL_LINES: '/partial-lines',
  /** Rollout item 8 (read only for now): every transfer the engine suggests, per lane x SKU. */
  TRANSFERS: '/transfers',
  TRANSFER_DRAFTS: '/transfers/drafts',
  /** Rollout item 7: send the short qty of ticked POs to a manufacturer (own table; PreFG pick-up not built). */
  MFG_REQUESTS: '/mfg-requests',
  MFG_REQUEST_CANCEL: '/mfg-requests/:id/cancel',
  /** 2026-12-17: the planning team answers a request in POST_FG (planned date + qty, or cannot). */
  MFG_REQUEST_REPLY: '/mfg-requests/:id/reply',
  /** Planning email: settings (admin / developer, Users & Roles > Settings > Open PO Working) + send the waiting ones now. */
  PLANNING_SETTINGS: '/planning/settings',
  PLANNING_SEND: '/planning/send',
  /** Item 9: picklists in Uniware (preview reads only; create writes shipping packages + a picklist). */
  PICKLISTS: '/picklists',
  PICKLIST_PREVIEW: '/picklists/preview',
  PICKLIST_SETTINGS: '/picklists/settings',
  FINAL_ACTIONS: '/final-actions',
  FINAL_ACCEPT: '/final-actions/accept',
  /** 2026-12-30: decide per SKU (one PO; one SKU on many POs). */
  SKU_DECISION_PO: '/sku-decisions/pos/:uid',
  SKU_DECISIONS: '/sku-decisions',
  SKU_DECISION_SKU: '/sku-decisions/sku',
  FINAL_PO: '/final-actions/pos/:uid',
  /** POSTFG-64: one action for a whole group of partial POs. */
  GROUP_ACTIONS: '/group-actions',
  FINAL_ACCURACY: '/final-actions/accuracy',
  CAPACITY: '/capacity',
  CAPACITY_POS: '/capacity/pos',
  PACKAGES_PO: '/packages/pos/:uid',
  /** Board 2026-12-15: escalate a PO (Priority) / take it back. */
  ESCALATIONS: '/escalations',
  /** Rollout step A: edit / reset a PO's working or dispatch date. */
  DATES: '/dates',
} as const;

/**
 * The ONE-TIME load from the planners' Excel (npm run opw:load; user 2026-12-02): sheet "Channel TAT" = Channel /
 * Main-Channel / Closing TAT. Only our own channels are loaded (party names skipped, listed); a value someone already set
 * is never overwritten. After the load the Excel is never read again.
 */
export const OPW_EXCEL = {
  SHEET: 'Channel TAT',
  COL_CHANNEL: 'channel',
  COL_GROUP: 'main-channel',
  COL_TAT: 'closing tat',
} as const;
/** PO type suggested from the planners' channel group (Planning corrects it on the screen). */
export const OPW_TYPE_BY_GROUP: Record<string, OpwPoType> = {
  'quick-commerce': 'B2B', offline: 'B2B', reliance: 'B2B', smytten: 'B2B', 'avenue full box': 'B2B', 'internal transfer': 'B2B',
  international: 'B2B', others: 'B2B',
  amazon: 'B2C', flipkart: 'B2C', myntra: 'B2C', nykaa: 'B2C', purplle: 'B2C',
  website: 'D2C',
};

/**
 * Logistics' TAT file (npm run opw:load-tat; tat_master.xlsx, 3 Dec 2026): one row per pincode x warehouse it is served
 * from, days per mode, "NA" = mode not used. Loaded into rate cities + pincodes + lanes (bulk rules: a filled cell
 * changes the value, so a corrected file can be loaded again). Same lane with different days on different pincodes =
 * the SLOWEST (worst case, user default 3 Dec), listed for logistics.
 */
export const OPW_TAT_FILE = {
  COL_PINCODE: 'consignee pin code',
  COL_RATE_CITY: 'rates city',
  COL_WAREHOUSE: 'wh served from',
  /** Mode -> column (lane field key). */
  MODES: { ptlDays: 'surface - ptl', ftlDays: 'surface - ftl', trainDays: 'train', airDays: 'air' },
  NOT_USED: ['na', 'n/a', '-', ''],
  /** The file's warehouse short names -> our facility codes (BHW = Bhiwandi). */
  WAREHOUSES: { GGN: 'GGN_WAREHOUSE', BHW: 'MUM_WAREHOUSE2' } as Record<string, string>,
  /** Warehouses not in the file that ship from the same building (user default 3 Dec): copy that warehouse's lanes. */
  SAME_BUILDING: { HYP_B2B_GGN: 'GGN_WAREHOUSE', HYP_B2B_MUM2: 'MUM_WAREHOUSE2' } as Record<string, string>,
  /** Small words kept lower case in a rate city name (REST OF NORTH -> Rest of North). */
  LOWER_WORDS: ['of', 'and'],
} as const;

/**
 * Daily stock (step 2, 2026-12-07; modules/po-working/opw-stock.ts). Read from the in-transit robot's daily Uniware
 * files in S3 (inventory/Daily Inputs/..., stored every morning; read only, Ajay's files are never changed). One load =
 * the newest copy of the three files on or before a day -> opw_stock_loads + its rows. Only the mother warehouses
 * (master_facilities intransit_type MWH, no parent, active) are kept for stock; open B2B sale orders for every facility.
 */
export const OPW_STOCK = {
  FILES: {
    SHELFWISE: 'Export-Shelfwise Inventory.csv',
    SNAPSHOT: 'Export-Inventory Snapshot.csv',
    SALE_ORDERS: 'Export-B2B Sale Orders.csv',
  },
  /**
   * Optional 4th file (step 4, 2026-12-07): Uniware purchase orders (90 days) = stock coming in with its delivery date.
   * A day without it still loads (incoming purchases then unknown, counts.purchases.missing = true).
   */
  PURCHASE_FILE: 'Purchase_Order.csv',
  /** Purchase orders still to arrive (pending qty > 0). */
  OPEN_PURCHASE_STATUSES: ['CREATED', 'APPROVED'],
  /** master_facilities.intransit_type of a mother warehouse (stock the engine allocates). */
  MOTHER_TYPE: 'MWH',
  /** Shelfwise: only this inventory type is usable; GOOD shelves switched off for allocation / sync are not. */
  GOOD_TYPE: 'GOOD_INVENTORY',
  TRUE: 'true',
  /** Sale orders done or dropped: not kept (the rest = open). */
  CLOSED_SO_STATUSES: ['COMPLETE', 'CANCELLED'],
  /** A shelf row's kind (opw_stock_batches.kind). */
  KIND: { USABLE: 'usable', BAD: 'bad', QC_REJECTED: 'qc_rejected', ALLOCATION_OFF: 'allocation_off', SYNC_OFF: 'sync_off' },
  /** Shelf life buckets on the screen (months left at the data day); fresh = the setting b2bMinShelfMonths. */
  SHORT_MONTHS: 6,
  /** The server looks for newer files this often (not on a laptop). */
  CHECK_MINUTES: 60,
  /**
   * Stale stock (user 2026-12-17, build what you recommend; files missed 29 Nov + 4-6 Dec): the newest loaded data day more
   * than this many days before today (IST) = the engine plans on old stock -> red note on the page + once a day a bell to
   * the roles below (Demand Planner added 17 Dec: they act on the plan).
   */
  STALE_AFTER_DAYS: 1,
  STALE_TELL_ROLES: ['admin', 'developer', 'demand-planner'] as readonly string[],
  STALE_TOLD_KEY: 'opw-stock:stale-told',
  STALE_LINK: '/operations/po-working?tab=stock',
  STALE_TEXT: (day: string, days: number) => `Open PO Working is planning on old stock: the newest Uniware daily file is from ${day} (${days} days ago). Check the robot's daily Uniware export in S3.`,
  /** Rows written per INSERT. */
  INSERT_CHUNK: 1000,
  /** Load status. */
  STATUS: { LOADING: 'loading', LOADED: 'loaded', FAILED: 'failed' },
  TRIGGER: { TIMER: 'timer', BUTTON: 'button', SCRIPT: 'script' },
  /** GET /stock: rows per page (max). */
  PAGE_MAX: 500,
} as const;
export type OpwStockKind = (typeof OPW_STOCK.KIND)[keyof typeof OPW_STOCK.KIND];

/** Shelfwise / snapshot / sale order columns read (= the robot's export headers, constants/intransit-uniware-exports.ts). */
export const OPW_STOCK_COLUMNS = {
  SHELFWISE: {
    FACILITY: 'Facility', SKU: 'Item Type SKU Code', NAME: 'Item Type Name', TYPE: 'Inventory Type', ALLOCATION: 'Inventory Allocation',
    SYNC: 'Inventory Sync', QTY: 'Quantity', BLOCKED: 'Quantity Blocked', EXPIRY: 'Expiry',
  },
  SNAPSHOT: {
    FACILITY: 'Facility', SKU: 'Item SkuCode', NAME: 'Item Type Name', INVENTORY: 'Inventory', OPEN_SALE: 'Open Sale',
    PUTAWAY: 'Putaway Pending', IN_TRANSFER: 'Stock In Transfer', OPEN_PURCHASE: 'Open Purchase',
  },
  SALE_ORDERS: {
    CODE: 'Sale Order Code', PO: 'Display Order Code', SKU: 'Item SKU Code', CHANNEL_PRODUCT: 'Channel Product ID', CHANNEL: 'Channel Name',
    ORDER_AT: 'Order Date as dd/mm/yyyy hh:MM:ss', STATUS: 'Sale Order Status', TOTAL: 'Total Quantity', UNALLOCATED: 'Unallocated Quantity',
    UNFULFILLABLE: 'Unfulfillable Quantity', ALLOCATED: 'Allocated Quantity', CANCELLED: 'Cancelled Quantity', IN_PROCESS: 'In Process Quantity',
    COMPLETE: 'Complete Quantity', FACILITY: 'Facility',
  },
  PURCHASE: {
    CODE: 'PO Code', DELIVERY: 'Delivery Date', SKU: 'Item SkuCode', PENDING: 'Pending Quantity', FACILITY: 'Facility', STATUS: 'Purchase Order Status',
  },
} as const;

/**
 * Open PO Working step 3 (2026-12-07): the PO level list = open POs from PO Overview (read only).
 * Open = Active, no dispatch date, no team status saying cancelled / dispatched / delivered / lost, PO date within
 * MAX_AGE_DAYS, group in GROUPS. Deadline (user 2026-12-07, in this order): Current Appointment Date -> First Appointment
 * Date (COPT) -> PO Expiry Date (labelsLink, a clean yyyy-mm-dd only) -> PO date + the channel's closing TAT.
 * Critical dispatch = deadline - lane days of the first mode in MODES the lane has (step 4 picks the cheapest mode
 * that meets the date; until then PTL first).
 */
/**
 * Tester 2026-12-16 (user: 'build what we can without anyone'): where a PO's rate city came from, in this order. Bulk
 * orders have no location row: the order's / receiver's own pincode, then city. D2C POs' location rows carry no address
 * but are named after the city (Mumbai2, Gurgaon3): the name without its trailing number, as a city or a rate city.
 */
export const OPW_RATE_CITY_FROM = {
  PINCODE: 'Location pincode', CITY: 'Location city', ORDER_PINCODE: 'Order pincode', ORDER_CITY: 'Order city', LOCATION_NAME: 'Location name',
  /** 2026-12-17: last try = the pincode's state (all-India pincode list) as a row of the Cities master (e.g. Odisha -> Rest of East). */
  STATE: 'Pincode state',
} as const;
/** Bulk PO numbers: <order no.> or <order no.>-R<n> (one sale order per receiver, n = the nth receiver). */
export const OPW_BULK_RECEIVER_SUFFIX = /^(.*)-R(\d+)$/;

export const OPW_OPEN = {
  MAX_AGE_DAYS: 180,
  GROUPS: ['Channel', 'D2C', 'Marketing', 'Institutional'],
  CANCELLED_PREFIX: 'Cancelled',
  CLOSED_WAREHOUSE: ['Dispatched', 'RTO Received', 'Shipment Lost', 'Internal Transfer'],
  CLOSED_LOGISTICS: ['Dispatched', 'OFD', 'Delivered POD Pending', 'Delivered', 'RTO Initiated', 'RTO Delivered', 'Shipment Lost', 'Partner Pickup', 'Internal Transfer'],
  /** Planning statuses shown instead of the warehouse one (the PO is not being worked). */
  PLANNING_FIRST: ['Hold', 'Not Confirmed'],
  // projected (user 2026-12-15) = no appointment: PO date + the channel's 'days to assume' (the expiry wins when earlier)
  DEADLINE: { APPOINTMENT: 'appointment', FIRST_APPOINTMENT: 'first_appointment', NEEDED_BY: 'needed_by', PROJECTED: 'projected', EXPIRY: 'expiry', CLOSING_TAT: 'closing_tat', NONE: 'none' },
  MODES: [
    { key: 'ptl', label: 'PTL', col: 'ptl_days' },
    { key: 'train', label: 'Train', col: 'train_days' },
    { key: 'ftl', label: 'FTL', col: 'ftl_days' },
    { key: 'air', label: 'Air', col: 'air_days' },
  ],
  /** Max rows in one answer (the screen filters in the browser); more = truncated true. */
  MAX_ROWS: 5000,
  /** PO uids per lines query. */
  IN_CHUNK: 1000,
} as const;
export type OpwDeadlineSource = (typeof OPW_OPEN.DEADLINE)[keyof typeof OPW_OPEN.DEADLINE];

/**
 * Open PO Working step 4 (2026-12-07): the engine = MINIMISE LOSS (user). Loss = value we cannot send (short units x the
 * PO's unit price; the WHOLE PO when the channel's minimum fill % is not reached or it takes no partial dispatch). Every
 * rule comes from the masters (channel rules: PO type, priority, closing TAT, minimum fill %, partial allowed; warehouses:
 * tables, units per table per day, buffer days, putaway days; settings: B2B shelf life, transfer days, recall cost):
 * nothing is guessed; an empty rule is listed as missing on the PO and the engine works on without it (no minimum fill,
 * partial allowed, no capacity limit, buffer / putaway 0) and says so. Read only: never writes PO Overview or Uniware.
 * Order (user 2026-12-07): earliest critical dispatch -> partial picklist first (started in Uniware) -> channel priority ->
 * bigger PO value. DRR / days of cover = backlog C15 (B2C loss = cancelled PO value until then).
 */
export const OPW_ENGINE = {
  /** What the engine says about a PO (opw_engine_pos.tag). */
  TAG: {
    READY: 'ready', // everything still to send is in stock now
    HOLD: 'hold', // short now, incoming stock covers more by the critical date: wait
    SHORT: 'short', // short now and nothing more comes in time: send what we have, the rest is lost
    TRANSFER: 'transfer', // another mother warehouse can cover it in time
    AT_RISK: 'at_risk', // below the channel's minimum fill / no partial: the whole PO is lost unless something changes
    LATE: 'late', // the critical dispatch date has passed
    DONE: 'done', // nothing left to send (Uniware: allocated / packed / complete, or closed)
    NOT_MOTHER: 'not_mother', // the PO's warehouse is not a mother warehouse: not worked here
    NO_DEADLINE: 'no_deadline', // no date to work against
  },
  /**
   * Options (step 6, the design's actions): the recommendation is the feasible one with the lowest loss; on a tie
   * Allocate first, then the PO type's order from the settings (tieOrderB2b / tieOrderB2c). TRANSFER = the design's
   * "Recall" (stock from another mother warehouse). SEND_NOW only in runs before step 6 (now Allocate / Cancel short).
   */
  OPTION: { ALLOCATE: 'allocate', CANCEL_SHORT: 'cancel_short', HOLD: 'hold', TRANSFER: 'transfer', APPOINTMENT: 'appointment_change', SEND_NOW: 'send_now' },
  /** Names on the screen and in the explanations. */
  OPTION_LABEL: {
    allocate: 'Allocate', cancel_short: 'Cancel short qty', hold: 'Hold', transfer: 'Recall', appointment_change: 'Appointment change', send_now: 'Send now',
  } as Record<string, string>,
  /** What a missing rule is called on the PO (masters to fill). */
  MISSING: {
    PO_TYPE: 'PO type', PRIORITY: 'Priority', MIN_FILL: 'Minimum fill %', PARTIAL: 'Partial dispatch allowed',
    CAPACITY: 'Packing capacity', BUFFER: 'Buffer days', PUTAWAY: 'Putaway days', LANE: 'Lane', DEADLINE: 'Deadline',
  },
  /** Partial picklist marker in PO Overview's Pick List No ("PKV211876 / PP"). */
  PARTIAL_PICK_RE: /\/\s*PP\s*$/i,
  /** Days looked ahead in a PO's timeline (incoming after this is not counted). */
  HORIZON_DAYS: 60,
  /** Runs (and their PO rows) older than this are removed at the next run (user 2026-12-07: kept 30 days). */
  KEEP_DAYS: 30,
  STATUS: { RUNNING: 'running', DONE: 'done', FAILED: 'failed' },
  /** Tester 2026-12-16: quick edits (dates, escalations) wait this long after the last one, then one run takes them all. */
  EDIT_SETTLE_MS: 3000,
  TRIGGER: { BUTTON: 'button', AFTER_STOCK: 'after_stock', SCRIPT: 'script', VIRTUAL_STOCK: 'virtual_stock', MASTERS: 'masters', SETTINGS: 'settings', FINAL_ACTION: 'final_action', ESCALATION: 'escalation', DATE_EDIT: 'date_edit', MFG_REQUEST: 'mfg_request', PEPIMS_SYNC: 'pepims_sync' },
  /** Step 6: a save to these masters runs the engine again (the rules it plans with); SKU remarks do not change the plan. */
  RERUN_MASTERS: ['channel-rules', 'warehouses', 'rate-cities', 'lanes', 'pincodes', 'cities', 'virtual-stock'] as readonly string[],
  /** PO rows written per INSERT. */
  INSERT_CHUNK: 500,
} as const;
export type OpwTag = (typeof OPW_ENGINE.TAG)[keyof typeof OPW_ENGINE.TAG];
export type OpwOption = (typeof OPW_ENGINE.OPTION)[keyof typeof OPW_ENGINE.OPTION];

/**
 * Open PO Working step 5 (2026-12-07): SKU short = per mother warehouse x SKU, from the engine's newest good run (same
 * numbers as the PO level). Windows by the PO's last dispatch day: this week = up to today + 6, next week = today + 7 to
 * + 13 (rolling, as the design). A row = an SKU whose shelf stock does not cover what the POs in the window still need.
 */
/**
 * Rollout item 8 (2026-12-16, read only): the Transfers tab. A row = from warehouse -> to warehouse x SKU, summed from
 * the engine's newest run (each PO line's transfers). Raising it as a D2C internal transfer waits for the D2C owner.
 */
/**
 * Rollout item 7 (2026-12-16): manufacturer requests from the SKU short drawer. Counted by the engine as stock coming on
 * needed-by (+ putaway) while 'requested'; PreFG picking it up for the FG PO is not built (needs its owner).
 */
export const OPW_MFG = {
  STATUS: { REQUESTED: 'requested', CANCELLED: 'cancelled' },
  QTY: { MIN: 1, MAX: 10_000_000 },
  MAX_POS: 500,
  /** Requests per list answer (newest first). */
  LIST_MAX: 300,
  MANUFACTURER_MAX: 255,
  NOTE_MAX: 500,
  /** Engine 'coming' ref text. */
  REF: (id: number, manufacturer: string | null) => (manufacturer ? `Manufacturer request #${id} · ${manufacturer}` : `Planning request #${id}`),
  /** Planning answered with a date: the engine counts the planned qty on that day. */
  REF_PLANNED: (id: number) => `Planning request #${id} · planned`,
} as const;

/**
 * Planning team email + replies (2026-12-17, user). Settings in app_state (one row), changed only in Users & Roles >
 * Settings > Open PO Working: To / CC, subject + body with {placeholders} (prefilled, editable), when to send (each
 * request at once, or one summary at the chosen IST times; 'Send now' sends the waiting ones any time), which roles hear
 * about new requests (bell) and which hear the planning team's answers (bell; the requester always does).
 */
export const OPW_PLANNING = {
  SETTINGS_KEY: 'opw-planning:settings',
  /** Last summary slot sent (yyyy-mm-dd HH:MM IST), so a slot goes once even across restarts / two servers. */
  SLOT_KEY: 'opw-planning:last-slot',
  MODE: { EACH: 'each', SUMMARY: 'summary' },
  REPLY: { PLANNED: 'planned', CANNOT: 'cannot' },
  MAX_ADDRESSES: 50,
  MAX_TIMES: 6,
  SUBJECT_MAX: 200,
  BODY_MAX: 5000,
  /** Rows in one email (the rest go in the next one). */
  MAX_ROWS: 300,
  /** The summary timer looks every minute. */
  TICK_MS: 60_000,
  /** The planning team's page (link in the email + bell). */
  LINK: '/operations/po-working?tab=planning',
  PLACEHOLDERS: ['{count}', '{units}', '{list}', '{link}', '{sender}', '{date}'],
  DEFAULTS: {
    emails: false,
    to: [] as string[],
    cc: [] as string[],
    subject: 'Open PO Working: {count} SKU(s) needed by planning ({date})',
    body: 'Hi team,\n\nThese SKUs are short for open POs. Please plan them so they reach the warehouse by the date given:\n\n{list}\n\nOpen this link to add your plan (date and qty) or say you cannot make it:\n{link}\n\nThanks,\n{sender}',
    mode: 'summary' as 'each' | 'summary',
    times: ['10:00', '16:00'],
    /** Roles told in the bell when requests are sent to planning. */
    planningRoles: [] as string[],
    /** Roles told in the bell when planning answers (the requester always is). */
    replyRoles: [] as string[],
  },
  TEXT: {
    NEW: (n: number) => `${n} SKU request${n === 1 ? '' : 's'} from Open PO Working waiting for the planning team's plan`,
    REPLY: (sku: string, wh: string, what: string) => `Planning answered ${sku} at ${wh}: ${what}`,
    PLANNED: (qty: number, date: string) => `${qty} unit${qty === 1 ? '' : 's'} by ${date}`,
    CANNOT: 'cannot make it',
  },
} as const;

/**
 * Rollout item 9 (2026-12-17, user: "do the picklist part by looking at create shipment and create picklist in the
 * Uniware API"). Uniware docs: shippingPackage/create { saleOrderCode, saleOrderItemCodes[] } -> shippingPackageCode;
 * picker/picklist/manual/create { shippingPackageCodes[], destination INVOICING | STAGING } or
 * picker/picklist/staging/manual/create { shippingPackageCodes[] } (staging to invoicing) -> picklist { code, status }.
 * Facility header = the PO's warehouse. Settings (destination, max POs) in app_state, admin / developer.
 * 2026-12-24 (user): destination = a default PER WAREHOUSE (warehouses work differently: staging or straight to packing),
 * the general default for warehouses without one, and the person may change it for one press in the preview.
 */
export const OPW_PICKLIST = {
  PATH: {
    CREATE_PACKAGE: '/services/rest/v1/oms/shippingPackage/create',
    /** Tenant level (no Facility header). Docs: internal-docs.unicommerce.com/docs/saleorder-b2b-allocate-inventory.html */
    ALLOCATE_B2B: '/services/rest/v1/oms/saleOrder/b2b/allocate/inventory',
    PICKLIST: '/services/rest/v1/oms/picker/picklist/manual/create',
    PICKLIST_STAGING: '/services/rest/v1/oms/picker/picklist/staging/manual/create',
  },
  SETTINGS_KEY: 'opw-picklist:settings',
  DESTINATION: { INVOICING: 'INVOICING', STAGING: 'STAGING', STAGING_TO_INVOICING: 'STAGING_TO_INVOICING' },
  DEFAULTS: { destination: 'INVOICING' as 'INVOICING' | 'STAGING' | 'STAGING_TO_INVOICING', maxPos: 30 },
  MAX_POS_LIMIT: 100,
  /** Warehouse defaults kept at most (one per warehouse) and the warehouse list offered on the Settings card. */
  WAREHOUSE_DEST_MAX: 100,
  WAREHOUSE_LIST_DAYS: 90,
  WAREHOUSE_LIST_MAX: 40,
  /** Where the press's destination came from (shown in the preview). */
  DEST_SOURCE: { WAREHOUSE: 'warehouse', DEFAULT: 'default' },
  WAREHOUSES_PROBLEM: {
    notObject: 'warehouses must be { <warehouse code>: <destination> | null }',
    badCode: 'A warehouse code must be 1 to 64 characters',
    tooMany: (n: number) => `At most ${n} warehouses can have their own destination`,
  },
  /** A shipping package in this status can go into a picklist. */
  PACKAGE_READY: 'CREATED',
  PACKAGE_DEAD: 'CANCELLED',
  /** Uniware's refusal when the items already have a package (allocating stock in Uniware makes one by itself). */
  PACKAGE_EXISTS: /already created/i,
  /** Package statuses that mean picking has started or is done (the PO is skipped). */
  PACKAGE_PICKED: ['PICKING', 'PICKED', 'PACKED', 'READY_TO_SHIP', 'MANIFESTED', 'DISPATCHED', 'SHIPPED', 'DELIVERED'] as readonly string[],
  /** Sale order item status of allocated stock not yet in a shipping package. */
  ITEM_ALLOCATED: 'FULFILLABLE',
  /** Sale order item statuses with no stock reserved yet. */
  ITEM_UNALLOCATED: ['CREATED', 'UNFULFILLABLE'] as readonly string[],
  /** The docs want a package code per allocation; who picks it is asked at Uniware (2026-12-29): ours = the sale order code + this. */
  NEW_PACKAGE_SUFFIX: '-P1',
  STATUS: { RUNNING: 'running', CREATED: 'created', FAILED: 'failed' },
  /** What the preview says per PO. */
  STATE: {
    READY: 'ready', NEEDS_PACKAGE: 'needs_package', PICKED: 'picked', NOT_ALLOCATED: 'not_allocated', NOT_IN_UNIWARE: 'not_in_uniware',
    NO_CODE: 'no_code', OTHER_WAREHOUSE: 'other_warehouse', ERROR: 'error',
  },
  REASON: {
    picked: (codes: string) => `Picking already started in Uniware (${codes})`,
    not_allocated: 'No stock allocated to this sale order in Uniware yet',
    not_in_uniware: 'The sale order is not in Uniware',
    no_code: 'No sale order code on this PO',
    other_warehouse: (wh: string, first: string) => `Another warehouse (${wh}): one picklist is for one warehouse (${first})`,
  },
  LIST_MAX: 100,
  /** Plain words for a Uniware failure (user 2026-12-17: "proper error handling in the FE"): what we tried + why + what to do. */
  STEP: { read: 'read the sale order', allocate: 'allocate the stock', package: 'create the shipping package', picklist: 'create the picklist' },
  PROBLEM: {
    forbidden: (step: string, status: number) => `Uniware did not let our login ${step} (HTTP ${status}). Ask the Uniware admin to give our Uniware user this permission for this warehouse.`,
    notFound: (step: string) => `Uniware does not know this call (${step}, HTTP 404). Tell the developer: the Uniware API path may have changed.`,
    busy: (step: string) => `Uniware is getting too many calls right now (${step}). Wait a minute and press again.`,
    server: (step: string, status: number) => `Uniware had an error of its own while trying to ${step} (HTTP ${status}). Try again in a few minutes; if it stays, tell the developer.`,
    http: (step: string, status: number) => `Uniware answered HTTP ${status} while trying to ${step}.`,
    noAnswer: (step: string) => `Uniware did not answer in time while trying to ${step}. Check in Uniware whether it was done before pressing again.`,
    login: 'Our Uniware login failed (user name / password on the server). Tell the developer.',
    refused: (step: string, why: string) => `Uniware refused to ${step}: ${why}`,
    noReason: (step: string, answer: string) => `Uniware refused to ${step} but gave no reason. Try making it by hand in Uniware to see why, and tell the developer. Uniware's answer: ${answer}`,
    packagesMade: (codes: string) => `Shipping package(s) ${codes} were made in Uniware, the picklist was not. Press again: they are picked up as ready.`,
    noCode: 'Uniware answered OK but sent no picklist code: check Fulfillment > Picklists in Uniware.',
    someLeftOut: (n: number) => `${n} PO(s) were left out (see the list for why).`,
    allocatePart: (got: number, want: number) => `Uniware allocated only ${got} of ${want} units: left out of the picklist so the PO is not split by mistake. Decide in Uniware.`,
    allocateNothing: 'Uniware answered OK but no stock is allocated on the sale order: check it in Uniware.',
    allocateUnread: 'The sale order could not be read again after allocating: check it in Uniware before pressing again.',
  },
} as const;

export const OPW_TRANSFERS = {
  /** suggested = nothing yet; waiting = asked for, on Approvals; in_transfer = a D2C transfer of this route + SKU is not dispatched yet. */
  STATUS: { SUGGESTED: 'suggested', WAITING: 'waiting', IN_TRANSFER: 'in_transfer' },
  /** opw_transfer_requests.status (2026-12-28, POSTFG-64). */
  REQUEST: { PENDING: 'pending', CREATING: 'creating', CREATED: 'created', REJECTED: 'rejected', FAILED: 'failed' },
  /** PM 2026-12-30: these people approve a transfer, so their own needs no approval; anyone else's waits for them (same city too). */
  APPROVER_ROLES: ['demand-planner', 'operations-manager', 'admin', 'developer'] as readonly string[],
  /** May ask for a transfer with only View on the page (the warehouse team). */
  REQUESTER_ROLES: ['warehouse-executive', 'warehouse-manager'] as readonly string[],
  WHY: { ROLE: 'transfers are approved by Demand Planner, Operations Manager or Admin', ASKED: 'you asked for this transfer' },
  MAX_ITEMS: 500, LIST_MAX: 200, REMARK_MAX: 500,
  /** Open D2C transfers looked at (PO date), and when a claim left by a crash may be taken again. */
  OPEN_DAYS: 60, STUCK_MS: 5 * 60_000,
  /** POs listed per row (the row still counts all). */
  MAX_POS_PER_ROW: 200,
} as const;

export const OPW_SKU_SHORT = {
  WINDOW: { ALL: 'all', WEEK: 'week', NEXT: 'next' },
  WEEK_DAYS: 7,
  /** Tags whose POs need nothing more from the warehouse (not counted). */
  SKIP_TAGS: ['done', 'not_mother'],
  /** Impacted POs per answer (the drawer). */
  MAX_POS: 500,
  ACTION: {
    COVERED_SHELF: 'Covered by stock on the shelf',
    COVERED_COMING: (what: string) => `Covered: wait for ${what}`,
    COVERED_TRANSFER: (n: number, from: string) => `Recall ${n.toLocaleString('en-IN')} from ${from}`,
    COVERED_VIRTUAL: (day: string) => `Covered by virtual stock (received by ${day}): confirm it comes`,
    OVERDUE: (codes: string, n: number) => `Purchase ${codes} is late (${n.toLocaleString('en-IN')} units): chase it`,
    VIRTUAL_PASSED: 'Virtual stock date has passed: update the date or switch it off',
    SHORT: (n: number) => `Short ${n.toLocaleString('en-IN')} units: raise production / add virtual stock, or cancel the short qty`,
  },
} as const;
export type OpwSkuWindow = (typeof OPW_SKU_SHORT.WINDOW)[keyof typeof OPW_SKU_SHORT.WINDOW];

/**
 * Open PO Working step 7 (2026-12-07): final actions = the planner's decision per open PO (opw_final_actions). A record
 * only: never written to Uniware or the PO tables; the engine respects the current one on its next run (Cancel short ->
 * the PO keeps only its shelf stock; the others keep their place). Picking anything but the recommendation = override:
 * reason (from the settings' list) + remark required. Bulk = accept the recommendation for ticked POs.
 */
export const OPW_FINAL = {
  /** What a planner can pick (send_now is only an old run's option). */
  ACTIONS: ['allocate', 'cancel_short', 'hold', 'transfer', 'appointment_change'] as readonly string[],
  SOURCE: { SINGLE: 'single', BULK: 'bulk' },
  /** 0 = today's putaway (the engine's own hold). */
  HOLD_DAYS: { MIN: 0, MAX: 60 },
  REMARK_MAX: 1000,
  /** POs per bulk accept. */
  BULK_MAX: 500,
  /** Accuracy window (days): default and limits. */
  ACCURACY_DAYS: { DEFAULT: 30, MIN: 1, MAX: 365 },
  /** Activity log entries per PO. */
  LOG_MAX: 200,
  /** Why a bulk accept skipped a PO. */
  SKIP: {
    NOT_IN_RUN: 'not in the newest run',
    NO_RECOMMENDATION: 'no recommendation',
    SAME: 'already decided as recommended',
  },
  /** Text of a final action (Hold n days, Recall from X, Appointment change to d). */
  TEXT: {
    HOLD: (days: number, until: string) => (days > 0 ? `Hold ${days} day${days === 1 ? '' : 's'} (until ${until})` : "Hold for today's putaway"),
    RECALL: (from: string) => `Recall from ${from}`,
    APPOINTMENT: (day: string) => `Appointment change to ${day}`,
  },
  /** The engine's note on a PO whose final action changed its plan. */
  ENGINE_NOTE: {
    CANCEL_SHORT: 'Final action Cancel short qty: only the stock on the shelf now is kept for it; coming / transfer stock goes to the other POs',
    SKU_CANCELLED: (skus: string[]) => `Cancelled by the planner: ${skus.join(', ')}. Their stock goes to the other POs`,
  },
} as const;

/**
 * Open PO Working step 8 (2026-12-07): table capacity = units to pack per channel group per day for one mother warehouse
 * (or all), from the engine's newest good run (same numbers as the PO level). READ ONLY. Column = the PO's pack day
 * (the engine's: dispatch day - buffer, moved later when the tables are full); overdue -> today; beyond the 7 days ->
 * Later; no plan (no recommendation / no deadline) -> No clarity. Capacity = packing tables x units per table per day
 * (Masters & settings > Warehouses); not set = no utilisation. Extra columns: units already allocated / in process in
 * Uniware (not dispatched) and putaway pending (daily stock). Internal-transfer picklist + per-day capacity changes =
 * later (user 2026-12-07).
 */
export const OPW_CAPACITY = {
  DAYS: 7,
  /** allocated = picking in Uniware (not packed yet); packed = packed, not RTS (step 9, from the Uniware sync). */
  COL: { LATER: 'later', NO_CLARITY: 'no_clarity', ALLOCATED: 'allocated', PACKED: 'packed', PUTAWAY: 'putaway' },
  STATUS: { PLANNED: 'planned', PARTIAL: 'partial' },
  /** Channels with no group in the channel rules. */
  OTHERS_GROUP: 'Others',
  /** The row of the putaway pending column (stock, not a channel). */
  PUTAWAY_GROUP: 'Stock putaway',
  /** 'all' (or empty) = every mother warehouse added together. */
  ALL: 'all',
  /** Tags not packed here (not a mother warehouse); done POs only count in the allocated column. */
  SKIP_TAGS: ['not_mother'] as readonly string[],
  DONE_TAG: 'done',
  /** Utilisation colours on the screen (%): amber from WARN, red above FULL. */
  WARN_PCT: 80,
  FULL_PCT: 100,
  /** POs per cell answer. */
  MAX_POS: 500,
} as const;

/**
 * Open PO Working step 9 (2026-12-07, user: option A = READ ONLY): packages + picklists are made in Uniware by the
 * warehouse as today; POST_FG shows Uniware's state. Source: what the PO Uniware sync already stores per PO
 * (po_uniware_state, every 30 min: sale order status, package code + status, courier, AWB, invoice) + the Uniware daily
 * file (allocated / in process / complete qty). Never a Uniware call of its own, never a write. A PO the sync sees fully
 * dispatched / complete counts as done for the engine (its stock goes to the other POs).
 */
export const OPW_PACKAGES = {
  STAGE: {
    NOT_READ: 'not_read', // no Uniware data yet (daily file nor sync)
    NOT_PICKLISTED: 'not_picklisted', // nothing allocated
    PICKLIST_PART: 'picklist_part', // part allocated / in process
    PICKLISTED: 'picklisted', // all that is left is allocated / in process
    PACKED: 'packed', // every live package packed or further
    RTS: 'rts', // every live package ready to ship
    DISPATCHED: 'dispatched', // every package dispatched / the sale order complete
    CANCELLED: 'cancelled_in_uniware', // the sale order is cancelled in Uniware
  },
  /** Sale order statuses that mean "sent" (with fully_dispatched): the engine counts the PO as done. */
  SO_DONE: ['COMPLETE'] as readonly string[],
  SO_CANCELLED: 'CANCELLED',
  /** Package statuses left out (not a live package). */
  DEAD_PACKAGES: ['CANCELLED'] as readonly string[],
  /** The sync's packages text is cut at this length (some packages may be missing then). */
  TEXT_MAX: 255,
  /** The engine's reason on a PO the sync sees dispatched. */
  DONE_REASON: 'Uniware shows it dispatched (Uniware sync): nothing left to send',
} as const;
export type OpwPackStage = (typeof OPW_PACKAGES.STAGE)[keyof typeof OPW_PACKAGES.STAGE];

/**
 * PO status column (PM 2026-12-28): one status per shipping package, the PO = the lowest of its packages. Uniware has no
 * "picklist created" of its own: shown for a package still CREATED that is on a picklist made from POST_FG.
 */
export const OPW_PO_STATUS = {
  STATUS: {
    NOT_IN_UNIWARE: 'not_in_uniware', // no sale order code yet, or the code is not seen in Uniware
    NOT_READ: 'not_read', // has a sale order code, the Uniware sync has not read it
    SO_CREATED: 'so_created', PICKLIST_CREATED: 'picklist_created', PICKING: 'picking', PICKED: 'picked', PACKED: 'packed',
    RTS: 'rts', DISPATCHED: 'dispatched', CANCELLED: 'cancelled',
  },
  /** Lowest first. */
  LADDER: ['so_created', 'picklist_created', 'picking', 'picked', 'packed', 'rts', 'dispatched'] as readonly string[],
  /** As PO Overview shows it (same words as the Open PO Working screen); not read / not in Uniware = empty there. */
  LABEL: {
    so_created: 'SO Created', picklist_created: 'Picklist created', picking: 'Picking', picked: 'Picked', packed: 'Packed', rts: 'RTS', dispatched: 'Dispatched', cancelled: 'Cancelled',
  } as Record<string, string>,
  /** Uniware package status -> ours (anything unknown = so_created). */
  PACKAGE: {
    CREATED: 'so_created', PICKING: 'picking', PICKED: 'picked', PACKED: 'packed', READY_TO_SHIP: 'rts', MANIFESTED: 'rts',
    DISPATCHED: 'dispatched', SHIPPED: 'dispatched', DELIVERED: 'dispatched', RETURN_EXPECTED: 'dispatched', RETURNED: 'dispatched',
  } as Record<string, string>,
} as const;
/** What keeps a PO from going out in full (PM 2026-12-28, POSTFG-64 'Partial POs'): the cause of most of its short units. */
export const OPW_BLOCKER = {
  NO_INWARD: 'no_inward', INWARD_LATE: 'inward_late', INWARD_IN_TIME: 'inward_in_time', OTHER_WAREHOUSE: 'other_warehouse', APPOINTMENT: 'appointment', CAPACITY: 'capacity',
} as const;
export type OpwBlocker = (typeof OPW_BLOCKER)[keyof typeof OPW_BLOCKER];

/** One action for a group of partial POs (PM 2026-12-28, POSTFG-64 item 7; modules/po-working/opw-group-actions.ts). */
/**
 * Decide per SKU (2026-12-30, PM design P2). No split (user 2026-12-30): a PO goes to the channel once, with what we can send,
 * and is closed; several picklists are the warehouse's own matter.
 */
export const OPW_SKU_DECISION = {
  CHOICE: { SHIP: 'ship', HOLD: 'hold', TRANSFER: 'transfer', CANCEL: 'cancel' },
  CHOICES: ['ship', 'hold', 'transfer', 'cancel'],
  NOTHING_LEFT: 'nothing is left to send', SENDS_NOTHING: 'nothing of the PO would be sent',
  NO_SKU: 'the SKU is not open on it any more', NOT_POSSIBLE: 'not possible for its stock',
  NO_TABLE: 'the database update for SKU decisions (migration OpwFinalSkus) has not run yet',
} as const;

/** Days a channel's own stock lasts per SKU (label only): in-transit reports (Sheet35(2)) / DRR. Channel names as the reports write them. */
export const OPW_COVER = {
  DAYS: 7, MIN_DRR: 1, TTL_MS: 60 * 60_000, WAIT_MS: 2_500, ENGINE_WAIT_MS: 20_000,
  SHEET: 'Sheet35(2)', ON_HAND: 'SOH', ON_WAY: ['Intransit', 'Dispatched', 'RTS'] as readonly string[],
  /** The channels whose stock the reports carry. */
  CHANNELS: ['Amazon', 'Flipkart', 'Myntra', 'Blinkit', 'Zepto', 'Nykaa', 'Instamart'] as readonly string[],
  /** Our PO channel -> the reports' name (others the same). */
  PO_CHANNEL: { 'Scootsy Logistics': 'Instamart', 'AMAZON RK WORLD': 'Amazon', 'Flipkart Qcom': 'Flipkart' } as Record<string, string>,
  /** The sales table's name -> the reports' name (after opw-drr's merges). */
  SALES_CHANNEL: { 'Swiggy Instamart': 'Instamart' } as Record<string, string>,
} as const;

export const OPW_GROUP = {
  ACTION: { PLANNING: 'planning', TRANSFER: 'transfer', COPT: 'copt', PARTIAL: 'partial', HOLD: 'hold' },
  /** Override reason of the final actions a group action writes (accuracy shows it). */
  REASON: 'Group action',
  LINK: '/operations/po-working?tab=pos',
  SKIP: {
    NOTHING_TO_ASK: 'nothing short that is not asked already', NO_TRANSFER: 'no free transfer suggested for it', NOTHING_ON_SHELF: 'nothing on the shelf to send', SAME: 'already decided so', NO_HOLD: 'waiting does not help it in time', HOLD_SMALL: 'waiting saves too little or misses the delivery target (limits are in Settings)',
  },
  TEXT: {
    COPT: (pos: string[], date: string) => {
      const shown = pos.slice(0, 15);
      return `Please ask the channel for a new appointment (${date}) for ${pos.length} PO${pos.length === 1 ? '' : 's'}: ${shown.join(', ')}${pos.length > shown.length ? ` and ${pos.length - shown.length} more (Open PO Working, Final action)` : ''}`;
    },
  },
} as const;

/**
 * 'Complete Orders' tab (PM 2026-12-28, POSTFG-64): a PO leaves the open list when every shipment is RTS or further with nothing
 * left to send, or when it is dispatched / cancelled (Uniware or the team's own columns). days = PO date window; the ones
 * still at RTS are always listed.
 */
export const OPW_COMPLETE = {
  DAYS: [7, 15, 30] as readonly number[], DEFAULT_DAYS: 15,
  STATUSES: ['rts', 'dispatched', 'cancelled'] as readonly string[],
  CLOSED_BY: { UNIWARE: 'uniware', TEAM: 'team' },
} as const;
export type OpwPoStatus = (typeof OPW_PO_STATUS.STATUS)[keyof typeof OPW_PO_STATUS.STATUS];

/**
 * DRR first version (user 2026-12-17: the sales tables give the daily run rate, DRR of a day = last 7 days / 7). The _CM table
 * holds every day since 1 Nov 2026 and is indexed on Order_Date; the history table (_Online, to 31 Oct, 60 M rows, no index)
 * is never read at request time. Channel merges / left out = our decision, written in the PM file of 17 Dec.
 */
export const OPW_DRR = {
  SOURCE: 'mcaff_custom.PR_DND_DoD_ProdDump_Online_CM',
  DAYS: 7,
  BRAND_SUFFIXES: ['-HYPHEN', '-DND'] as readonly string[],
  CHANNEL_MERGE: { 'Amazon-Now': 'Amazon', 'Flipkart Min': 'Flipkart' } as Record<string, string>,
  LEFT_OUT: ['Meesho'] as readonly string[],
} as const;
