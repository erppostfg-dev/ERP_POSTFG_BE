/*
 * Cancel / re-punch a sale order from POST FG (user 2026-12-16: "we create the sale order here, so cancel and re-punch
 * happen here too; for B2B and bulk"). One flow for every PO POST FG made a sale order for (channel POs and bulk orders):
 *   1. a person with PO review edit asks: Cancel (with the PO Overview cancel status, e.g. "Cancelled Shipment -
 *      Channel") or Re-punch (reason; B2B may also change lines / location, bulk keeps its lines);
 *   2. the COPT team approves in Approvals (admin / developer as backup);
 *   3. the old sale order must be cancelled in Uniware: by the API (UNIWARE_CANCEL_ENABLED, off until the Uniware admin
 *      confirms the permission) or by hand in Uniware (a sale order read sees CANCELLED, or COPT ticks "cancelled by
 *      hand"). Already CANCELLED in Uniware = nothing to do;
 *   4. Cancel = the PO is closed (the team's status columns get the chosen cancel status, a bulk receiver / order is
 *      cancelled); Re-punch = the same PO gets the next code (old code + _1 .. _5) and a new CSV, LOCKED (no CSV download,
 *      no mark uploaded, no Create in Uniware) until the old code is confirmed cancelled, so both are never live at once.
 *   Dispatched in Uniware = no cancel / re-punch. Nothing is deleted: uniware_cancels + the submission rows are history.
 */
export const SO_ACTION = { CANCEL: 'cancel', REPUNCH: 'repunch' } as const;
export type SoAction = (typeof SO_ACTION)[keyof typeof SO_ACTION];

export const SO_CANCEL = {
  /** Uniware's cancel call (documentation.unicommerce.com/docs/saleorder-cancel.html): before dispatch only. */
  CANCEL_SO: '/services/rest/v1/oms/saleOrder/cancel',
  /** Uniware takes 100 characters of reason. */
  REASON_MAX: 100,
  /** Worker: API cancels one at a time; the API user is shared. */
  CALL_GAP_MS: 500,
  /** A failed API cancel is tried this many times in all, then it waits for a hand cancel. */
  MAX_ATTEMPTS: 3,
  /** Every N minutes a "cancel by hand" row is read in Uniware (read only) to see it cancelled. */
  CHECK_MINUTES: 15,
  /** Rows read per check round. */
  CHECK_BATCH: 50,
  NOTE_MAX: 500,
  /** master_shipment_statuses values that close a PO: the cancel statuses (by their text, as PEPIMS's list). */
  STATUS_MATCH: /cancel/i,
  ROUTE_CANCEL: '/:uploadId/cancel',
  ROUTE_HAND_DONE: '/so-cancels/:id/cancelled-by-hand',
  LOG_REMARK_CANCEL: (code: string, status: string) => `Sale order ${code} cancelled from POST FG (${status})`,
  LOG_REMARK_CANCELLED: (code: string, how: string) => `${code} confirmed cancelled in Uniware (${how})`,
} as const;

export const SO_CANCEL_STATUS = {
  /** Waiting for the API (switch on). */
  QUEUED: 'queued',
  CANCELLING: 'cancelling',
  /** Waiting for someone to cancel it in Uniware (API off, refused, or failed). */
  BY_HAND: 'by_hand',
  /** Confirmed cancelled in Uniware: the re-punched code is free to use. */
  CANCELLED: 'cancelled',
  /** Never was in Uniware (CSV never downloaded, never created): nothing to cancel. */
  NOT_NEEDED: 'not_needed',
} as const;
export type SoCancelStatus = (typeof SO_CANCEL_STATUS)[keyof typeof SO_CANCEL_STATUS];
/** Still blocks the new code / is still open work. */
export const SO_CANCEL_OPEN: readonly SoCancelStatus[] = [SO_CANCEL_STATUS.QUEUED, SO_CANCEL_STATUS.CANCELLING, SO_CANCEL_STATUS.BY_HAND];

/** How the cancel was confirmed. */
export const SO_CANCEL_HOW = { API: 'api', UNIWARE: 'seen_in_uniware', HAND: 'ticked_by_hand' } as const;
export type SoCancelHow = (typeof SO_CANCEL_HOW)[keyof typeof SO_CANCEL_HOW];
export const SO_CANCEL_HOW_LABEL: Record<SoCancelHow, string> = {
  api: 'cancelled by POST FG through the Uniware API',
  seen_in_uniware: 'seen cancelled in Uniware',
  ticked_by_hand: 'ticked "cancelled by hand"',
};

/** Body fields of POST /po-review/:uploadId/cancel. */
export const SO_CANCEL_BODY = { STATUS: 'status', REASON: 'reason', NOTE: 'note' } as const;

/*
 * Settings > Sale orders (2026-12-16, user): Re-punch on / off, Cancel on / off, and for each "needs approval". One set
 * for B2B and bulk. Off = button hidden + request refused (409 SO_ACTION_OFF). Approval off = COPT / admin / developer act
 * at once (the request is recorded and approved in the same step, remark AUTO_REMARK); others still ask (Approvals).
 * Changed by admin / developer (Users & Roles rule). Stored in app_state (no migration).
 */
export const SO_SETTINGS = {
  KEY: 'so-actions:settings',
  // re-punch v2 step 2 (2026-12-23, user: 'put an option to enable both bell and email'): notifyBell / notifyEmail for
  // every cancel / re-punch message; portalRequests = the Bulk portal's 'Request cancellation / change' button
  // PRD piece 7 (2026-12-24): autoCreateRepunch = the new code goes to Create in Uniware once the old one is cancelled (OFF)
  // 2026-12-31 (user): createEnabled = Create in Uniware ON / OFF without a redeploy (the server's UNIWARE_CREATE_ENABLED
  // stays the main lock); OFF = nothing queued stays waiting, the team uploads the CSV; createReason is shown to them
  FIELDS: ['repunchEnabled', 'repunchApproval', 'cancelEnabled', 'cancelApproval', 'notifyBell', 'notifyEmail', 'portalRequests', 'autoCreateRepunch', 'createEnabled'] as const,
  DEFAULTS: { repunchEnabled: true, repunchApproval: true, cancelEnabled: true, cancelApproval: true, notifyBell: true, notifyEmail: false, portalRequests: true, autoCreateRepunch: false, createEnabled: true },
  CREATE_REASON: 'createReason',
  CREATE_REASON_MAX: 200,
  AUTO_CREATE_BY: 'auto after the old code was cancelled',
  HISTORY_MAX: 20,
  ROUTE: '/so-settings',
  LABEL: { cancel: 'Cancel sale order', repunch: 'Re-punch' } as Record<SoAction, string>,
  AUTO_REMARK: 'Approval not needed (Settings > Sale orders)',
} as const;
export type SoSettingKey = (typeof SO_SETTINGS.FIELDS)[number];
export type SoSettings = Record<SoSettingKey, boolean> & {
  updatedBy: string | null; updatedAt: string | null;
  /** Why Create in Uniware is off (null = on, or no reason typed). */
  createReason: string | null;
  /** Create in Uniware is allowed on this server at all (UNIWARE_CREATE_ENABLED). */
  createOnServer: boolean;
  history: { field: SoSettingKey; to: boolean; by: string; at: string; reason?: string }[];
};

/*
 * Re-punch v2 step 1 (PRD tab 'B2B Order Repunching' + the PM's answers, 2026-12-23):
 *   - the request reads the sale order LIVE in Uniware (saleorder/get, read only) and blocks a dispatched / complete one;
 *   - the approver follows the order's stage: package CREATED (or no package yet on a CREATED order) = Operations Manager,
 *     PICKING / PICKED / PACKED / READY_TO_SHIP (or PROCESSING with no package) = Warehouse Manager; packages in both
 *     stages = both approve, each their part; one rejection rejects the request; nothing happens until every part says yes;
 *   - the Warehouse Manager decides only for their own warehouses (user_facilities), all when none is assigned;
 *   - admin / developer stay as backup (may decide every part); COPT no longer approves, gets a bell for every request
 *     and still ticks "cancelled by hand";
 *   - a reason (fixed list) and a remark are required for every cancel and re-punch.
 * Not in step 1: hold / unhold, switch facility (Uniware admin first), linked orders, portal requests.
 */
export const SO_REASON = {
  PRICE: 'price_issue',
  WRONG_FACILITY: 'wrong_facility',
  WRONG_SKU_QTY: 'wrong_sku_or_quantity',
  ORDER_CHANGED: 'order_changed',
  ADDRESS: 'address_or_receiver_change',
  DUPLICATE: 'duplicate_order',
  CHANNEL_CANCELLED: 'channel_cancelled_po',
  OTHER: 'other',
} as const;
export type SoReason = (typeof SO_REASON)[keyof typeof SO_REASON];
export const SO_REASON_LABEL: Record<SoReason, string> = {
  price_issue: 'Price issue',
  wrong_facility: 'Wrong facility',
  wrong_sku_or_quantity: 'Wrong SKU or quantity',
  order_changed: 'Order changed by customer or channel',
  address_or_receiver_change: 'Address or receiver change',
  duplicate_order: 'Duplicate order',
  channel_cancelled_po: 'Channel cancelled the PO',
  other: 'Others',
};
/** Which request each reason may be used for (PRD table "Reasons and remarks"). */
export const SO_REASON_FOR: Record<SoReason, readonly SoAction[]> = {
  price_issue: [SO_ACTION.CANCEL, SO_ACTION.REPUNCH],
  wrong_facility: [SO_ACTION.REPUNCH],
  wrong_sku_or_quantity: [SO_ACTION.CANCEL, SO_ACTION.REPUNCH],
  order_changed: [SO_ACTION.CANCEL, SO_ACTION.REPUNCH],
  address_or_receiver_change: [SO_ACTION.REPUNCH],
  duplicate_order: [SO_ACTION.CANCEL],
  channel_cancelled_po: [SO_ACTION.CANCEL],
  other: [SO_ACTION.CANCEL, SO_ACTION.REPUNCH],
};
export const soReasonsFor = (action: SoAction): { value: SoReason; label: string }[] =>
  (Object.keys(SO_REASON_LABEL) as SoReason[]).filter((r) => SO_REASON_FOR[r].includes(action)).map((value) => ({ value, label: SO_REASON_LABEL[value] }));

/** Who approves which part of a request. */
export const SO_PART = { OPS: 'ops', WAREHOUSE: 'warehouse' } as const;
export type SoPart = (typeof SO_PART)[keyof typeof SO_PART];
export const SO_PART_LABEL: Record<SoPart, string> = { ops: 'Operations Manager', warehouse: 'Warehouse Manager' };
/** The role of each part (admin / developer decide every part as backup: APPROVER_ROLES). */
export const SO_PART_ROLE: Record<SoPart, string> = { ops: 'operations-manager', warehouse: 'warehouse-manager' };

export const SO_STAGE = {
  /** Package statuses Operations decides (the floor has not started). */
  OPS_PACKAGES: ['CREATED'] as readonly string[],
  /** Package statuses the warehouse decides (the floor may be working on it). */
  WAREHOUSE_PACKAGES: ['PICKING', 'PICKED', 'PACKED', 'READY_TO_SHIP'] as readonly string[],
  /** Packages left out of the decision (they are gone already). */
  IGNORED_PACKAGES: ['CANCELLED'] as readonly string[],
  /** Sale order statuses that block a request. CANCELLED does not: nothing to cancel, a re-punch / close is still allowed. */
  BLOCKED_ORDER: ['COMPLETE'] as readonly string[],
  CANCELLED: 'CANCELLED',
  PROCESSING: 'PROCESSING',
  /** Where the answer came from: Uniware now, the PO sync's last read (Uniware not reachable / laptop), never in Uniware. */
  SOURCE: { LIVE: 'live', SYNC: 'sync', NONE: 'not_in_uniware' } as const,
  /** Approvals link in the bells. */
  LINK: '/approvals',
  PROCESSED_LINK: '/operations/po-review?tab=processed',
} as const;
export type SoStageSource = (typeof SO_STAGE.SOURCE)[keyof typeof SO_STAGE.SOURCE];

/** The order's stage when the request was raised (or re-read at the last approval). */
export interface SoStageInfo {
  source: SoStageSource;
  readAt: string;
  soStatus: string | null;
  packages: { code: string; status: string }[];
  parts: SoPart[];
  facility: string | null;
}
export interface SoPartDecision { part: SoPart; status: 'pending' | 'approved'; byId: number | null; by: string | null; at: string | null; remark: string | null }
/** Stored in po_review_submissions.fixes.approval (JSON, no migration). */
export interface SoApproval { stage: SoStageInfo; parts: SoPartDecision[]; reason: SoReason | null; reasonLabel: string | null;
  /** Step 2: when the one reminder bell went out (SO_REMIND). */
  remindedAt?: string | null;
  /** Step 2: asked from the Bulk portal (the requester's messages link to the portal). */
  portal?: boolean;
  /** Step 3: approved after picking started = the warehouse puts the picked stock back (Uniware admin 24 Dec). */
  putback?: SoPutback | null;
}

/*
 * Re-punch v2 step 3 (2026-12-24, Uniware admin answers):
 *   - every B2B sale order lands on HOLD; the warehouse unholds it + makes the picklist -> no hold call by POST FG.
 *   - switch facility only while the SALE ORDER status is CREATED (not after picking): a 'wrong facility' re-punch whose
 *     only change is the location (other warehouse) moves the SAME code there (saleorder/facility/switch) when
 *     UNIWARE_SWITCH_FACILITY_ENABLED; off / refused / moved on = the normal re-punch (new code, old one cancelled).
 *   - cancel after picking: the stock does not go back by itself -> the warehouse puts it back and ticks it here.
 */
export const SO_SWITCH = {
  API: '/services/rest/v1/oms/saleorder/facility/switch',
  ORDER_STATUS: 'CREATED',
  ITEM_CANCELLED: 'CANCELLED',
  JSON_NAME: (n: number) => `switch_${n}.json`,
  CSV_NAME: (poNumber: string, date: string, n: number) => `${poNumber}_final_${date}_switch${n}.csv`,
  LOG_FIELD: 'facility',
  LOG_REMARK: (code: string, from: string, to: string) => `${code} moved from ${from} to ${to} in Uniware (same code, facility switch)`,
  OFF: 'switch facility in Uniware is off (UNIWARE_SWITCH_FACILITY_ENABLED)',
  NOT_CREATED: (status: string) => `the sale order is ${status} in Uniware (switch only while CREATED)`,
  NOT_FOUND: (code: string, facility: string) => `${code} not found in Uniware at ${facility}`,
  REFUSED: (why: string) => `Uniware refused the switch: ${why}`,
} as const;

/** A request's facility switch: planned at the request, the outcome written at the approval. */
export interface SoSwitchPlan { from: string; to: string; result?: 'switched' | 'fallback'; why?: string | null; at?: string }

/** Picked stock to put back after an approved cancel / re-punch (the Warehouse Manager of that warehouse ticks it). */
export interface SoPutback { facility: string | null; packages: string[]; doneById: number | null; doneBy: string | null; doneAt: string | null }


export const SO_NOTIFY = {
  ASKED: (what: string, code: string, po: string, part: string) => `${what} of ${code} (PO ${po}) waits for you (${part})`,
  ASKED_COPT: (what: string, code: string, po: string, by: string, reason: string) => `${what} of ${code} (PO ${po}) asked by ${by}: ${reason}`,
  PART_DONE: (what: string, code: string, part: string, by: string, waiting: string) => `${what} of ${code}: ${part} part approved by ${by}; waiting for ${waiting}`,
  APPROVED: (what: string, code: string, by: string) => `${what} of ${code} approved by ${by}`,
  REJECTED: (what: string, code: string, by: string, remark: string) => `${what} of ${code} rejected by ${by}: ${remark}`,
  RETURNED: (what: string, code: string, why: string) => `${what} of ${code} closed without a change: ${why}`,
  MOVED: (what: string, code: string, part: string) => `${what} of ${code}: the order moved on in Uniware, now the ${part} must approve too`,
  /** Step 2: one reminder when a request still waits after SO_REMIND.HOURS (PM follow-up 3 default). */
  REMIND: (what: string, code: string, po: string, hours: number, part: string) => `Reminder: ${what} of ${code} (PO ${po}) waits for you (${part}) for over ${hours} h`,
  /** Step 2 (PM point 8 + follow-up 2): the old CSV was downloaded but the order was never seen in Uniware. */
  OLD_CSV: (code: string) => ` Note: the CSV of ${code} was downloaded earlier: do not upload that old file, use the new one.`,
  /** Step 3. */
  SWITCHED: (code: string, from: string, to: string, by: string) => `${code} moved from ${from} to ${to} in Uniware (same code), approved by ${by}`,
  SWITCH_FALLBACK: (why: string) => ` (facility switch not possible: ${why}; re-punched instead)`,
  PUTBACK: (code: string, facility: string) => `Put back the picked stock of ${code} (${facility}) in Uniware, then tick "Put back done" in Approvals`,
  PUTBACK_DONE: (code: string, by: string) => `Picked stock of ${code} put back (ticked by ${by})`,
  SUBJECT: (text: string) => `POST FG: ${text.length > 90 ? `${text.slice(0, 87)}...` : text}`,
} as const;

/** Step 2: a request still waiting after HOURS gets one reminder; the check runs every CHECK_MINUTES (not on a laptop). */
export const SO_REMIND = { HOURS: 24, CHECK_MINUTES: 60 } as const;

/*
 * Re-punch v2 step 2 (PM point 9, 2026-12-23): from the Bulk portal the person who placed the order, or anyone of that
 * order type's team / its approver, asks to CANCEL a placed order (whole order or one receiver) or CHANGE it (one
 * receiver: lower qty / remove lines). It becomes the same request as in POST FG (stage check, approvers, bells).
 */
export const SO_PORTAL = {
  ACTION: { CANCEL: 'cancel', CHANGE: 'change' } as const,
  BODY: { ACTION: 'action', RECEIVER_NO: 'receiverNo', REASON: 'reason', NOTE: 'note', LINES: 'lines', REMOVE_LINES: 'removeLines' } as const,
  /** The PO Overview cancel status a portal cancel uses: the first active one matching this, else the first cancel status. */
  CANCEL_STATUS_PREFER: /customer|requester|channel/i,
  /** Approvals / timeline text. */
  FROM_PORTAL: 'Asked from the Bulk portal',
  CHANGE_LINE: (no: number, sku: string, from: number, to: number | null) => `line ${no} ${sku}: ${from} -> ${to === null ? 'removed' : to}`,
} as const;
export type SoPortalAction = (typeof SO_PORTAL.ACTION)[keyof typeof SO_PORTAL.ACTION];
