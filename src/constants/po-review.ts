import { ROLES, RoleKey } from './auth';
import { REVIEW_SUBMISSION_STATUS } from './db';

/*
 * PO review API (API contract "PO review", 2026-10-09): GET /po-review lists po_uploads by status, one row per PO.
 */

/** Query defaults and limits for the list. */
export const PO_REVIEW_LIST = {
  DEFAULT_PAGE_SIZE: 25,
  /** The Processed tab loads a whole date range at once (user, 2026-10-09: up to 500). */
  MAX_PAGE_SIZE: 500,
} as const;

/** Query parameter names (also the `field` of a VALIDATION_FAILED detail). */
export const PO_REVIEW_QUERY = {
  STATUS: 'status',
  CHANNEL: 'channel',
  Q: 'q',
  FROM: 'from',
  TO: 'to',
  PAGE: 'page',
  PAGE_SIZE: 'pageSize',
  /** 2026-12-09: only POs changed since this cursor (meta.cursor of the last answer); see REVIEW_DELTA. */
  CHANGED_SINCE: 'changedSince',
} as const;

/**
 * GET /po-review?changedSince=<cursor> (2026-12-09, user: "don't overwhelm"): a live change sends only the POs changed
 * since the screen's last load (was: every open screen reloaded every row, ~400 MB / day on prod). The cursor is the
 * DATABASE's clock (no time-zone mix-up), handed out in meta.cursor of every list answer and read back as it was given.
 */
export const REVIEW_DELTA = {
  /** The cursor as handed out: 'YYYY-MM-DD HH:MM:SS' (database time). */
  CURSOR_PATTERN: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
  CURSOR_RULE: "the meta.cursor of an earlier answer ('YYYY-MM-DD HH:MM:SS')",
  /** updated_at keeps whole seconds: look this many seconds before the cursor (a row may come twice, never be missed). */
  OVERLAP_SEC: 2,
  /** More changed POs than this = answer meta.full (the screen loads its whole list once instead). */
  MAX_IDS: 500,
} as const;

/** from / to are calendar days (YYYY-MM-DD), taken in Indian time. */
export const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** po_uploads.id in a URL: digits only (anything else is answered as "no such upload"). */
export const UPLOAD_ID_PATTERN = /^\d{1,19}$/;

/** Download links of the review panel (PO file, processed.json, CSV) stay valid this long. */
export const PO_REVIEW_LINK_MINUTES = 15;

/** Remarks are stored in po_issues.remark / po_issue_actions.remark (varchar 500). */
export const PO_REVIEW_REMARK_MAX = 500;

/** Body field names of resubmit / reject (also the `field` of a VALIDATION_FAILED detail). */
export const PO_REVIEW_BODY = {
  LOCATION: 'location',
  DETAILS_CHANNEL_ID: 'location.detailsChannelId',
  LINES: 'lines',
  LINE_NO: 'lineNo',
  PEP_CODE: 'pepCode',
  QTY: 'qty',
  MRP: 'mrp',
  RATE: 'rate',
  /** Price check (2026-10-30): 'ours' | 'channel' per line, and update the master with the PO's value. */
  PRICE_FROM: 'priceFrom',
  MRP_FROM: 'mrpFrom',
  UPDATE_MASTER: 'updateMaster',
  ACCEPT: 'accept',
  /** 2026-11-23: accept a PO total difference that only appears after the price check choices (needs the remark). */
  ACCEPT_TOTAL: 'acceptTotal',
  /** Facility selection (2026-12-24): { code, reason, note?, updateMaster? } = ship this PO from another warehouse. */
  FACILITY: 'facility',
  ISSUE_ID: 'issueId',
  REMARK: 'remark',
} as const;

/*
 * PO review approvals (user, 2026-10-15): the reviewer submits the fixed PO, an approver approves (PO is created) or
 * rejects it on the Approvals page. Approvers = these roles (admin + developer while testing; prod: PROD_CHECKLIST).
 * An approver may approve their own submission for now (one user on dev; prod: PROD_CHECKLIST).
 */
export const APPROVER_ROLES: readonly RoleKey[] = [ROLES.ADMIN, ROLES.DEVELOPER];

/** The tabs of the Approvals page (GET /approvals/po-reviews?status=). */
export const APPROVAL_LIST_STATUSES = [REVIEW_SUBMISSION_STATUS.PENDING, REVIEW_SUBMISSION_STATUS.APPROVED, REVIEW_SUBMISSION_STATUS.REJECTED] as const;

/**
 * Approvals list (user 2026-11-02): what kind of approval a submission is, worked out from its fixes (no DB column):
 * master_update = at least one price check line takes the channel's value AND updates our master on approval;
 * review = only this PO is changed (location, lines, accepted issues, price check without a master change).
 * More kinds come later (appointment change, qty update ...): add them here and in kindOf (po-review-approvals.service).
 */
export const APPROVAL_KIND = { REVIEW: 'review', MASTER_UPDATE: 'master_update', REPUNCH: 'repunch', CANCEL: 'cancel' } as const;
export type ApprovalKind = (typeof APPROVAL_KIND)[keyof typeof APPROVAL_KIND];

/** Filters of GET /approvals/po-reviews beside status / q / page (channel, from, to come from PO_REVIEW_QUERY). */
export const APPROVAL_QUERY = { KIND: 'kind', ISSUE: 'issue', SUBMITTED_BY: 'submittedBy', REOPENED: 'reopened' } as const;

/**
 * Approve / reject several pending submissions at once (user 2026-11-02: the approver checks them one by one, then
 * approves them together). Each runs exactly like the single Approve / Reject, one after another.
 * confirmMasterUpdates must be true when any of them updates the master (the screen warns first).
 */
export const APPROVAL_BULK = { MAX: 50, IDS: 'ids', CONFIRM_MASTER: 'confirmMasterUpdates' } as const;
export const APPROVAL_BULK_RESULT = { APPROVED: 'approved', REJECTED: 'rejected', RETURNED: 'returned', FAILED: 'failed' } as const;

/**
 * Reopen a rejected PO (2026-11-03, user): back to In Review with the checks run again against today's masters, plus
 * one OTHER issue a person accepts (so it always goes through Approvals, never saved by the timed re-check alone).
 */
/** Failed + Rejected, many at once (2026-11-04): routes under /po-review and the most POs per call. */
export const FAILED_ACTIONS = {
  MAX_IDS: 50,
  ROUTES: { RETRY: '/bulk-retry', DISMISS: '/bulk-dismiss', REOPEN: '/bulk-reopen', REREAD: '/bulk-reread' },
  BODY_IDS: 'uploadIds',
  BODY_REMARK: 'remark',
} as const;

export const REOPEN = {
  ISSUE_TEXT: (reason: string | null) => `Reopened after rejection${reason ? ` ("${reason}")` : ''}: check every value, fix what is wrong and submit for approval`,
} as const;

/*
 * Re-punch a sale order (user 2026-11-03): a processed PO whose sale order failed in Uniware gets a NEW code (the same
 * code + _1, _2 ... up to _5, added by the system, never typed) and, when needed, edited lines (SKU / qty / price /
 * MRP, remove a line; no new lines) or another location. The request goes to Approvals (kind repunch); approval updates
 * the saved PO (new code + lines; the old values and CSV kept in S3) and the PO is back to "Pending download".
 */
export const REPUNCH = {
  MAX: 5,
  /**
   * A re-punched code: erp_20261103057_2 -> base erp_20261103057, number 2. Also the typed codes since 2026-12-02
   * (erp_b2b_20261203079_1 -> erp_b2b_20261203079): the base ends in the long date + serial, the re-punch number is 1-2
   * digits (a first code ends in the long number itself, so it never matches).
   */
  SUFFIX: /^(.*_\d{6,})_(\d{1,2})$/,
  code: (base: string, n: number) => `${base}_${n}`,
  /** The new CSV next to processed.json; the old CSV is kept. */
  CSV_NAME: (poNumber: string, date: string, n: number) => `${poNumber}_final_${date}_repunch${n}.csv`,
  JSON_NAME: (n: number) => `repunch_${n}.json`,
  LOG_REMARK: (from: string, to: string, reason: string) => `Re-punch ${from} -> ${to} (${reason})`,
  /** shipment_logs.field of the code change (PO Overview history). */
  LOG_FIELD: 'orderNo1',
  VERIFY_KEPT: (from: string) => `Kept from ${from}: re-punched with the same lines`,
  NOTE_MAX: 500,
} as const;

/** Why a sale order is re-punched (the dialog's list; user 2026-11-03). */
export const REPUNCH_REASON = {
  UNIWARE_ERROR: 'uniware_error',
  SKU_NOT_FOUND: 'sku_not_found',
  SKU_WRONG: 'sku_wrong_or_inactive',
  QTY: 'quantity_issue',
  WRONG_LOCATION: 'wrong_location',
  CUSTOMER_FACILITY: 'customer_facility_issue',
  DUPLICATE_CODE: 'duplicate_code',
  CANCELLATION_REVERT: 'cancellation_revert',
  WAREHOUSE_OPS: 'warehouse_operational_issue',
  OTHER: 'other',
} as const;
export type RepunchReason = (typeof REPUNCH_REASON)[keyof typeof REPUNCH_REASON];
export const REPUNCH_REASON_LABEL: Record<RepunchReason, string> = {
  uniware_error: 'Error thrown by Uniware',
  sku_not_found: 'SKU not found in Uniware',
  sku_wrong_or_inactive: 'SKU code wrong / inactive in Uniware',
  quantity_issue: 'Quantity issue',
  wrong_location: 'Wrong location',
  customer_facility_issue: 'Customer / facility issue in Uniware',
  duplicate_code: 'Duplicate sale order code in Uniware',
  cancellation_revert: 'Cancellation revert',
  warehouse_operational_issue: 'Warehouse operational issues',
  other: 'Other',
};
/** Body fields of POST /po-review/:uploadId/repunch(/check) beside location / lines (PO_REVIEW_BODY). */
export const REPUNCH_BODY = { UNIWARE_CHANNEL: 'uniwareChannel', FACILITY: 'facility', FACILITY_CODE: 'code', REASON: 'reason', NOTE: 'note', REMOVE_LINES: 'removeLines', ACCEPT: 'accept', TYPE: 'type', FIELD: 'field' } as const;

/** po_review_submissions.id in a URL. */
export const SUBMISSION_ID_PATTERN = /^\d{1,19}$/;


/** Field names in po_review_submissions.fixes (what the reviewer changed on a line). */
export const REVIEW_FIX_FIELD = { SKU: 'pepCode', QTY: 'qty', MRP: 'mrp', RATE: 'rate' } as const;

/** Live PO Review + Approvals (po-review.live.ts): the screens reload when the review data's version changes. */
export const REVIEW_LIVE = {
  /** While a screen is connected, the server re-reads the version this often (catches other processes). */
  WATCH_MS: 5_000,
  /** SSE event name of a change (the ping is LIVE.EVENT_PING). */
  EVENT_CHANGE: 'review',
  /** Route names, under /po-review and /approvals. */
  EVENTS: '/events',
  STATE: '/live-state',
} as const;

/*
 * Uniware hand-off (user, 2026-10-19): a completed PO waits on the Processed tab until its sale order CSV is
 * DOWNLOADED (amber, days counting) and then someone MARKS it uploaded into Uniware (green); only then does the PO
 * appear in PO Overview. Not-yet-uploaded POs show on Processed whatever date range is picked.
 */
export const UNIWARE_HANDOFF = {
  /** Routes under /po-review. */
  CSV_ONE: '/:uploadId/uniware-csv',
  CSV_MANY: '/uniware-csv',
  MARK_UPLOADED: '/uniware-uploaded',
  /** Most POs in one combined download / one mark. */
  MAX_IDS: 500,
  /** Body field names. */
  BODY_IDS: 'uploadIds',
  BODY_UNDO: 'undo',
} as const;

/*
 * Line items download (user, 2026-10-26): on the Processed tab, tick POs -> every line of them as CSV or Excel (built
 * by the screen from these rows). Read-only: nothing is marked. DB lines + the PO's own JSON in S3 (EAN, MRP, rate,
 * HSN, GST...), joined on the line's position. Kept under ~2 s: at most MAX_IDS POs, S3 read S3_PARALLEL at a time.
 */
export const LINE_ITEMS = {
  /** Route under /po-review. */
  ROUTE: '/line-items',
  /** In Review POs' lines (2026-11-03): from processed.json + each line's open issues (nothing saved yet). */
  REVIEW_ROUTE: '/review-line-items',
  MAX_IDS: 100,
  S3_PARALLEL: 20,
} as const;


/**
 * Re-check of POs in review after a master fix (user, 2026-10-22: "they directly pass and the issue resolves").
 * Validation runs again on each In Review PO (processed.json from S3, today's master). Only issues the master can fix
 * are closed by it; when nothing is left the PO is saved like an approved one (sale order + Uniware CSV, then Verify if
 * its channel is ON). Everything that needs a person (expired, FOC / revised, duplicate, OCR, qty, a Verify remark)
 * always waits. Runs after `masters:load --apply`, every RECHECK_MINUTES in the server (0 = off), and on the
 * "Re-check now" button (In Review tab). Later (backlog 4i): timer off + re-check right after each Masters page save.
 */
export const REVIEW_RECHECK = {
  /** Issue types a master change can fix (the rest are never closed by a re-check). */
  FIXABLE: ['SKU_NOT_MAPPED', 'LOCATION_NOT_MAPPED', 'MRP_MISMATCH', 'PRICE_MISMATCH', 'TOTAL_MISMATCH'] as readonly string[],
  /** Minutes between automatic re-checks when RECHECK_MINUTES is not set. */
  DEFAULT_MINUTES: 30,
  /** First automatic run this long after the server starts. */
  FIRST_DELAY_MS: 60_000,
  REMARK: 'Fixed in master, re-checked automatically',
  ROUTE: '/recheck',
  TRIGGER: { TIMER: 'timer', MASTER_LOAD: 'master_load', BUTTON: 'button', MASTER_ADD: 'master_add', MASTER_EDIT: 'master_edit' },
} as const;
