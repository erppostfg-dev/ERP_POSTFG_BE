/*
 * PO Overview API (2026-10-14): GET /po-overview/... lists our POs at shipment level (master_purchase_orders) and at
 * line level (details_purchase_orders), with the columns PEPIMS's dashboard computes (final status, TAT, critical
 * dispatch date, current appointment date, delivery type, channel type). Read-only for now.
 */

/** Paths inside the po-overview router (full URL /api/v1/po-overview/<path>). */
export const PO_OVERVIEW_ROUTES = {
  SHIPMENTS: '/shipments',
  SHIPMENT: '/shipments/:uid',
  LINES: '/lines',
  FILTER_OPTIONS: '/filter-options',
  COLUMNS: '/columns',
  /** Editing (2026-10-14): save changed fields, the change history, the dropdown lists. */
  SHIPMENT_HISTORY: '/shipments/:uid/history',
  EDIT_OPTIONS: '/edit-options',
  /** Live updates: Server-Sent Events, and the "changes since" fallback the screen polls when SSE is down. */
  EVENTS: '/events',
  CHANGES: '/changes',
  /** Uniware sale order status (2026-11-06): GET = last run, POST { uids? } = Sync now. */
  UNIWARE_SYNC: '/uniware-sync',
  /** On / off switch of the sync (2026-12-01): GET = state, PUT { enabled } = admin / developer. */
  UNIWARE_SYNC_SETTINGS: '/uniware-sync/settings',
  /** Download every row of the filtered list (2026-12-07): CSV / Excel streamed in small batches (PO_OVERVIEW_EXPORT). */
  SHIPMENTS_EXPORT: '/shipments/export',
  LINES_EXPORT: '/lines/export',
} as const;

/*
 * Live updates (self-healing, user 2026-10-14): the server pushes "shipment X changed" over SSE after every save;
 * screens re-read only that row. Missed messages are replayed from shipment_logs (the log id is the message id), and
 * a screen whose SSE goes quiet polls /changes every POLL_MS until SSE is back.
 */
export const LIVE = {
  /** A ping event this often, so screens can tell a silent connection from a quiet one. */
  HEARTBEAT_MS: 25_000,
  /** The server checks shipment_logs this often for rows written by another process (scripts, a second server). */
  WATCH_MS: 10_000,
  /** At most this many changes per replay / poll answer (the screen asks again for the rest). */
  BATCH_MAX: 500,
  /** SSE event names. */
  EVENT_SHIPMENT: 'shipment',
  EVENT_PING: 'ping',
} as const;

/** Longest text a remark / text field may hold when edited (TEXT columns; VARCHAR columns use their own length). */
export const EDIT_TEXT_MAX = 5000;

/** Status columns -> the stage whose master_shipment_statuses values they may hold. */
export const STATUS_FIELD_STAGE: Record<string, 'planning' | 'warehouse' | 'logistics'> = {
  statusPlanning: 'planning',
  statusWarehouse: 'warehouse',
  statusLogistics: 'logistics',
};

/** Transporter columns -> their link column (set from master_courier_partners on save). */
export const TRANSPORTER_FIELD_LINK: Record<string, 'firstTransporterId' | 'secondTransporterId' | 'thirdTransporterId'> = {
  firstTransporter: 'firstTransporterId',
  secondTransporter: 'secondTransporterId',
  thirdTransporter: 'thirdTransporterId',
};

/** Changing this field needs a remark from master_appointment_remarks (list appointment_change), as in PEPIMS. */
export const APPOINTMENT_FIELD = 'currentAppointmentDate';

/** Paging: PEPIMS loads 200 rows per request. */
export const PO_OVERVIEW_LIST = { DEFAULT_PAGE_SIZE: 200, MAX_PAGE_SIZE: 500 } as const;

/** Query parameter names (also the `field` of a VALIDATION_FAILED detail). Multi-value filters repeat the parameter. */
export const PO_OVERVIEW_QUERY = {
  Q: 'q',
  SKU_CODE: 'skuCode',
  DOCKET_NO: 'docketNo',
  BRAND: 'brand',
  CHANNEL: 'channel',
  PO_GROUP: 'poGroup',
  FACILITY: 'facility',
  LOCATION: 'location',
  STATUS_PLANNING: 'statusPlanning',
  STATUS_WAREHOUSE: 'statusWarehouse',
  STATUS_LOGISTICS: 'statusLogistics',
  STATUS_FINAL: 'statusFinal',
  TRANSPORTER: 'transporter',
  NOT_ASSIGNED: 'notAssigned',
  PO_DATE_FROM: 'poDateFrom',
  PO_DATE_TO: 'poDateTo',
  WORKING_DATE_FROM: 'workingDateFrom',
  WORKING_DATE_TO: 'workingDateTo',
  DISPATCH_DATE_FROM: 'dispatchDateFrom',
  DISPATCH_DATE_TO: 'dispatchDateTo',
  APPOINTMENT_DATE_FROM: 'appointmentDateFrom',
  APPOINTMENT_DATE_TO: 'appointmentDateTo',
  /** What Uniware says (2026-12-01, po_uniware_state): Yes / No, and the Uniware step (UW_FILTER). */
  UW_DIFFERS: 'uwDiffers',
  UW_STEP: 'uwStep',
  PAGE: 'page',
  PAGE_SIZE: 'pageSize',
  /** Download (2026-12-07): format csv | xlsx, col = "field|kind|Label" (repeated, in order), file name, check = 1. */
  FORMAT: 'format',
  COL: 'col',
  NAME: 'name',
  CHECK: 'check',
} as const;

/*
 * Download every row of the filtered list (2026-12-07, user: "all rows after the filter, even if it takes time, no load
 * on the server or DB"; was: Export saved only the rows the screen had loaded, ~400 of 34,224). The server reads BATCH
 * rows at a time by key (newest first, never OFFSET, no count per batch), waits PAUSE_MS between batches and writes the
 * file while it reads (CSV, or Excel through exceljs' streaming writer), so memory and the DB stay quiet. One download
 * per person, MAX_RUNNING on the server at once. Excel holds at most XLSX_MAX_ROWS rows (CSV has no limit).
 */
export const PO_OVERVIEW_EXPORT = {
  BATCH: 1000,
  PAUSE_MS: 250,
  MAX_RUNNING: 2,
  MAX_COLS: 200,
  LABEL_MAX: 120,
  XLSX_MAX_ROWS: 1_048_575,
  FORMATS: ['csv', 'xlsx'] as readonly string[],
  /** Column kinds whose numbers stay numbers in Excel (the screen's ColKind). */
  NUMERIC_KINDS: ['num', 'money'] as readonly string[],
  KINDS: ['text', 'mono', 'date', 'num', 'money', 'link', 'status'] as readonly string[],
  FIELD_PATTERN: /^[A-Za-z][A-Za-z0-9_]{0,60}$/,
  NAME_PATTERN: /^[A-Za-z0-9_-]{1,60}$/,
  DEFAULT_NAME: { shipments: 'shipment_status', lines: 'po_format_data' },
  CONTENT_TYPE: {
    csv: 'text/csv; charset=utf-8',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  } as Record<string, string>,
} as const;

/**
 * PO Overview filters on what Uniware says (2026-12-01, user: "Uniware columns only by a filter / tab, PEPIMS structure
 * unchanged"). uwDiffers: Yes = the team's value disagrees with Uniware (same rule as the uwDiffers column), No = it
 * does not (or nothing read yet); both = no filter. uwStep: Uniware's warehouse step, or one of the extra states.
 */
export const UW_FILTER = {
  YES: 'Yes',
  NO: 'No',
  STEPS: ['Picking', 'Packed', 'Label Pending', 'RTS', 'Dispatched'] as readonly string[],
  NOT_STARTED: 'Not started in Uniware',
  NOT_IN_UNIWARE: 'Not in Uniware',
  NOT_READ: 'Not read yet',
} as const;
export const UW_STEP_OPTIONS: readonly string[] = [...UW_FILTER.STEPS, UW_FILTER.NOT_STARTED, UW_FILTER.NOT_IN_UNIWARE, UW_FILTER.NOT_READ];

/** A multi-select value meaning "the field is empty" (PEPIMS's "Not Assigned"). */
export const NOT_ASSIGNED = 'Not Assigned';

/** notAssigned=<value>: shipments whose date is still empty (current appointment = currentAppointmentDate and the COPT one). */
export const NOT_ASSIGNED_DATE = {
  WORKING_DATE: 'workingDate',
  DISPATCH_DATE: 'dispatchDate',
  APPOINTMENT_DATE: 'appointmentDate',
  RTS_DATE: 'rtsDate',
} as const;
export type NotAssignedDate = (typeof NOT_ASSIGNED_DATE)[keyof typeof NOT_ASSIGNED_DATE];

/** An empty stage status counts as this when looking up the final status (PEPIMS does the same). */
export const STATUS_WHEN_EMPTY = 'Confirmed';

/** Delivery type when the shipment has none: PEPIMS's rule (exact channel names Amazon / Flipkart pick up). */
export const DELIVERY_TYPE = { PICK_UP: 'Pick up', DROP_IN: 'Drop in' } as const;
export const PICKUP_CHANNELS: readonly string[] = ['amazon', 'flipkart'];
