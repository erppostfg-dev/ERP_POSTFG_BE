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
export const SO_CANCEL_BODY = { STATUS: 'status', NOTE: 'note' } as const;

/*
 * Settings > Sale orders (2026-12-16, user): Re-punch on / off, Cancel on / off, and for each "needs approval". One set
 * for B2B and bulk. Off = button hidden + request refused (409 SO_ACTION_OFF). Approval off = COPT / admin / developer act
 * at once (the request is recorded and approved in the same step, remark AUTO_REMARK); others still ask (Approvals).
 * Changed by admin / developer (Users & Roles rule). Stored in app_state (no migration).
 */
export const SO_SETTINGS = {
  KEY: 'so-actions:settings',
  FIELDS: ['repunchEnabled', 'repunchApproval', 'cancelEnabled', 'cancelApproval'] as const,
  DEFAULTS: { repunchEnabled: true, repunchApproval: true, cancelEnabled: true, cancelApproval: true },
  HISTORY_MAX: 20,
  ROUTE: '/so-settings',
  LABEL: { cancel: 'Cancel sale order', repunch: 'Re-punch' } as Record<SoAction, string>,
  AUTO_REMARK: 'Approval not needed (Settings > Sale orders)',
} as const;
export type SoSettingKey = (typeof SO_SETTINGS.FIELDS)[number];
export type SoSettings = Record<SoSettingKey, boolean> & {
  updatedBy: string | null; updatedAt: string | null;
  history: { field: SoSettingKey; to: boolean; by: string; at: string }[];
};
