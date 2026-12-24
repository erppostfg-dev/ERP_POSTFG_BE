import { EntityManager, In, IsNull, LessThan, Or } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import {
  APPROVER_ROLES, BULK_EVENT, BULK_ORDER_STATUS, ERROR_CODES, LOG_SOURCE, PO_REVIEW_REMARK_MAX, PO_TEAM, REVIEW_SUBMISSION_STATUS,
  REVIEW_SUBMISSION_TYPE, SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, SO_ACTION, SO_CANCEL, SYSTEM_ACTOR, SO_CANCEL_HOW, SO_CANCEL_HOW_LABEL,
  SO_CANCEL_OPEN, SO_CANCEL_STATUS, SO_REASON_LABEL, STATUS_STAGE, UNIWARE_CREATE_STATUS, UPLOAD_STATUS, SoAction, SoApproval, SoCancelHow,
  SoCancelStatus, SoReason,
} from '../../constants';
import {
  BulkOrder, BulkOrderReceiver, MasterPurchaseOrder, MasterShipmentStatus, PoReviewSubmission, PoUpload, ReviewFixes, ShipmentLog,
  UniwareCancel, UniwareCreate,
} from '../../entities';
import { AppError, appError } from '../../utils/AppError';
import { logError } from '../../utils/classify-error';
import { log } from '../../utils/logger';
import { autoCreateRepunched } from './so-auto-create';
import { addEvent } from '../bulk-orders/bulk-orders.service';
import { flushChanges } from '../po-overview/po-overview.live';
import { bumpReview } from '../po-review/po-review.live';
import { readSaleOrder } from '../po-uniware-sync/sale-order';
import { isThrottled, poUniwareClient, refusalMessages, UniwarePoster } from '../po-uniware-sync/uniware-client';
import { newApproval, notifyAsked, readStage } from './so-stage';
import { SoUniwareState, soReady } from './so-state';

/*
 * Cancel a sale order from POST FG + the Uniware side of every cancel / re-punch (2026-12-16, constants/so-actions.ts).
 *   requestCancel  (PO review editor) -> po_review_submissions (approval, pending, fixes.cancel): Approvals kind "cancel".
 *   approveCancel  (COPT / admin / developer) -> the PO closed: its planning + warehouse status = the chosen cancel status
 *                  (History rows), a bulk receiver / order cancelled; the old code recorded in uniware_cancels.
 *   recordUniwareCancel  (cancel + re-punch approval): what must happen in Uniware: already CANCELLED there = done; never
 *                  in Uniware (CSV never downloaded, never created, never seen) = not needed; else the API cancels it
 *                  (UNIWARE_CANCEL_ENABLED) or the team does it by hand.
 *   worker         API cancels one at a time (read first: already cancelled = done, dispatched = by hand; read back after),
 *                  and every SO_CANCEL.CHECK_MINUTES the "by hand" rows are read (read only) to see them cancelled.
 *   cancelledByHand  COPT / admin / developer tick it when Uniware is done (e.g. the read cannot see it).
 * Restart-safe: a row left "cancelling" goes back to "queued"; a cancel is never sent for a code already cancelled.
 */

const LOG = '[so-cancel]';

export interface SoActor { id: number; email: string }
interface DecideAuth { roles: string[]; user: { id: number; email: string; poTeam?: string | null } }

/** Tick "cancelled by hand": the COPT team, or an admin / developer (2026-12-16). Since re-punch v2 step 1 (2026-12-23) the
 *  approval itself follows the order's stage (so-approval.service.ts). */
export const canDecideSoAction = (auth: DecideAuth | undefined): boolean =>
  !!auth && (auth.roles.some((r) => (APPROVER_ROLES as readonly string[]).includes(r)) || auth.user.poTeam === PO_TEAM.COPT);

/** The kind of a submission: a cancel / re-punch of a sale order, or null (a PO review). */
export const soActionOf = (fixes: ReviewFixes | null | undefined): SoAction | null =>
  fixes?.cancel ? SO_ACTION.CANCEL : fixes?.repunch ? SO_ACTION.REPUNCH : null;

export const soActionOfSubmission = async (id: string): Promise<SoAction | null> => {
  const s = await AppDataSource.getRepository(PoReviewSubmission).findOne({ select: ['id', 'fixes'], where: { id, type: REVIEW_SUBMISSION_TYPE.APPROVAL } });
  return soActionOf(s?.fixes);
};

/** The PO Overview cancel statuses the request may choose (the planning list's "Cancelled ..." values, in its order). */
export const cancelStatuses = async (): Promise<string[]> => {
  const rows = await AppDataSource.getRepository(MasterShipmentStatus).find({
    select: ['value'], where: { stage: STATUS_STAGE.PLANNING, isActive: true }, order: { sortOrder: 'ASC', id: 'ASC' },
  });
  return rows.map((r) => r.value).filter((v) => SO_CANCEL.STATUS_MATCH.test(v));
};

// ---- the Uniware side (cancel + re-punch approvals) ---------------------------------------------------------------------

/** Was this code ever in Uniware (or may it be)? Seen by the sync, created by the API, marked uploaded, or its CSV taken. */
const mayBeInUniware = async (m: EntityManager, upload: PoUpload, code: string, state: SoUniwareState): Promise<boolean> => {
  if (state.seen || upload.uniwareUploadedAt || upload.csvDownloadedAt) return true;
  return (await m.getRepository(UniwareCreate).count({
    where: { uploadId: upload.id, saleOrderCode: code, status: In([UNIWARE_CREATE_STATUS.CREATED, UNIWARE_CREATE_STATUS.EXISTS]) },
  })) > 0;
};

export interface RecordCancelIn {
  upload: PoUpload; poUid: string; submissionId: string; action: SoAction; code: string; newCode: string | null;
  facility: string | null; state: SoUniwareState; by: SoActor;
}

/** Inside the approval's transaction: the record of what must happen to the old code in Uniware. */
export const recordUniwareCancel = async (m: EntityManager, x: RecordCancelIn): Promise<SoCancelStatus> => {
  const now = new Date();
  const status: SoCancelStatus = x.state.cancelled ? SO_CANCEL_STATUS.CANCELLED
    : !(await mayBeInUniware(m, x.upload, x.code, x.state)) ? SO_CANCEL_STATUS.NOT_NEEDED
      : env.uniwareCancel.enabled ? SO_CANCEL_STATUS.QUEUED
        : SO_CANCEL_STATUS.BY_HAND;
  await m.getRepository(UniwareCancel).insert({
    uploadId: x.upload.id, poUid: x.poUid, submissionId: x.submissionId, action: x.action, saleOrderCode: x.code, newCode: x.newCode,
    facility: x.facility, status, how: x.state.cancelled ? SO_CANCEL_HOW.UNIWARE : null, requestedBy: x.by.id, requestedAt: now,
    cancelledAt: x.state.cancelled ? now : null,
  });
  return status;
};

/**
 * Inside the approval's transaction: the bulk order of this PO follows. Cancel = its receiver(s) on this sale order
 * cancelled, the order cancelled once no receiver is left on a live sale order; re-punch = the receiver(s) / order take
 * the new code, courier tracking cleared (it belonged to the old code).
 */
export const bulkFollow = async (m: EntityManager, poUid: string, action: SoAction, from: string, to: string | null, by: SoActor, note: string | null) => {
  const recRepo = m.getRepository(BulkOrderReceiver);
  const mine = await recRepo.find({ where: { poUid } });
  const order = mine.length
    ? await m.getRepository(BulkOrder).findOneBy({ id: String(mine[0].orderId) })
    : await m.getRepository(BulkOrder).findOneBy({ poUid });
  if (!order) return;
  const now = new Date();
  const noTracking = { awb: null, courier: null, courierStatus: null, trackingLink: null, dispatchedAt: null, deliveredAt: null, invoiceCode: null, trackingCheckedAt: null };
  if (action === SO_ACTION.CANCEL) {
    if (mine.length) await recRepo.update({ poUid }, { receiverStatus: BULK_ORDER_STATUS.CANCELLED });
    const all = await recRepo.find({ select: ['id', 'saleOrderCode', 'receiverStatus'], where: { orderId: String(order.id) } });
    const live = all.filter((r) => r.saleOrderCode && r.receiverStatus !== BULK_ORDER_STATUS.CANCELLED);
    if (!live.length) await m.getRepository(BulkOrder).update({ id: order.id }, { status: BULK_ORDER_STATUS.CANCELLED, updatedAt: now });
    await addEvent(m, String(order.id), BULK_EVENT.SO_CANCELLED, by.id, note, { code: from, orderCancelled: !live.length });
    return;
  }
  if (mine.length) await recRepo.update({ poUid }, { saleOrderCode: to, receiverStatus: BULK_ORDER_STATUS.PROCESSING, ...noTracking });
  if (order.saleOrderCode === from) await m.getRepository(BulkOrder).update({ id: order.id }, { saleOrderCode: to, ...noTracking, updatedAt: now });
  await addEvent(m, String(order.id), BULK_EVENT.SO_REPUNCHED, by.id, note, { from, to });
};

// ---- cancel request + decision ------------------------------------------------------------------------------------------

export interface CancelBody { status: string; reason: SoReason; note: string }

/** POST /po-review/:uploadId/cancel (PO review editor): -> Approvals, kind cancel. Nothing changes until approved. */
export const requestCancel = async (uploadId: string, body: CancelBody, by: SoActor, opts: { portal?: boolean } = {}): Promise<{ status: string; submissionId: string; approval: SoApproval }> => {
  const statuses = await cancelStatuses();
  if (!statuses.includes(body.status)) throw appError(ERROR_CODES.SO_CANCEL_STATUS_INVALID, statuses.join(' / '));
  const r = await soReady(uploadId);
  if (r.blocked) throw r.blocked;
  // re-punch v2 step 1: the order as it is in Uniware NOW decides whether it may go ahead and who approves
  const stage = await readStage(r.code, r.facility, r.state);
  if (stage.blocked) throw appError(ERROR_CODES.SO_STAGE_BLOCKED, r.code, stage.blocked);
  const note = body.note.trim();
  const reasonLabel = SO_REASON_LABEL[body.reason];
  const approval = { ...newApproval(stage.info, body.reason, reasonLabel), ...(opts.portal ? { portal: true } : {}) };
  const fixes: ReviewFixes = {
    location: null, lines: [], issues: [],
    cancel: { status: body.status, note, fromCode: r.code, fromPoUid: String(r.upload.poUid), uniwareStatus: stage.info.soStatus ?? r.state.status, reason: body.reason, reasonLabel },
    approval,
  };
  let submissionId = '';
  await AppDataSource.transaction(async (m) => {
    const u = await m.getRepository(PoUpload).findOne({ where: { id: uploadId }, lock: { mode: 'pessimistic_write' } });
    if (!u || u.status !== UPLOAD_STATUS.COMPLETED || String(u.poUid) !== String(r.upload.poUid)) throw appError(ERROR_CODES.REPUNCH_NOT_READY, uploadId, u?.status ?? '');
    const repo = m.getRepository(PoReviewSubmission);
    const waiting = await repo.findOne({ select: ['id'], where: { uploadId, type: REVIEW_SUBMISSION_TYPE.APPROVAL, status: REVIEW_SUBMISSION_STATUS.PENDING } });
    if (waiting) throw appError(ERROR_CODES.REPUNCH_PENDING, uploadId, String(waiting.id));
    const row = await repo.save(repo.create({
      uploadId, type: REVIEW_SUBMISSION_TYPE.APPROVAL, status: REVIEW_SUBMISSION_STATUS.PENDING, poNumber: u.poNumber, channel: u.channel,
      changes: { cancel: true, ...fixes.cancel }, fixes, submittedBy: by.id, submittedAt: new Date(),
      submitRemark: [`Cancel (${body.status})`, reasonLabel, note].filter(Boolean).join(': ').slice(0, PO_REVIEW_REMARK_MAX),
    }));
    submissionId = String(row.id);
  });
  log.info(LOG_SOURCE.APP, `${LOG} ${uploadId}: cancel of ${r.code} asked by ${by.email} (request ${submissionId}, waits for ${approval.parts.map((p) => p.part).join(' + ')}, ${stage.info.source})`);
  bumpReview();
  await notifyAsked(SO_ACTION.CANCEL, approval, r.code, r.upload.poNumber ?? '', by);
  return { status: REVIEW_SUBMISSION_STATUS.PENDING, submissionId, approval };
};

const lockedPending = async (m: EntityManager, id: string): Promise<PoReviewSubmission> => {
  const s = await m.getRepository(PoReviewSubmission).findOne({ where: { id, type: REVIEW_SUBMISSION_TYPE.APPROVAL }, lock: { mode: 'pessimistic_write' } });
  if (!s) throw appError(ERROR_CODES.SUBMISSION_NOT_FOUND, id);
  if (s.status !== REVIEW_SUBMISSION_STATUS.PENDING) throw appError(ERROR_CODES.SUBMISSION_NOT_PENDING, id, s.status);
  return s;
};

/** No longer possible: the request closes as returned (with the reason); a technical error leaves it pending. */
export const returnSoRequest = async (id: string, err: unknown): Promise<never> => {
  if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
  await AppDataSource.transaction(async (m) => {
    const locked = await lockedPending(m, id);
    await m.getRepository(PoReviewSubmission).save({ ...locked, status: REVIEW_SUBMISSION_STATUS.RETURNED, decidedAt: new Date(), decisionRemark: err.message.slice(0, PO_REVIEW_REMARK_MAX) });
  });
  log.warn(LOG_SOURCE.APP, `${LOG} request ${id}: returned: ${err.message}`);
  bumpReview();
  throw appError(ERROR_CODES.REPUNCH_RETURNED, 1).withDetails({ reason: err.message });
};

/** Still the same sale order, nothing closed / waiting, not dispatched (the request is the only pending one). */
const stillCancellable = async (uploadId: string, poUid: string, code: string) => {
  const r = await soReady(uploadId);
  if (String(r.upload.poUid) !== poUid || r.code !== code) throw appError(ERROR_CODES.REPUNCH_NOT_READY, uploadId, `now on ${r.code || 'no sale order'}`);
  // the pending request is this one: any other block counts
  if (r.blocked && !(r.blocked instanceof AppError && r.blocked.code === 'REPUNCH_PENDING')) throw r.blocked;
  return r;
};

export const approveCancel = async (id: string, by: SoActor, remark?: string) => {
  const s = await AppDataSource.getRepository(PoReviewSubmission).findOneBy({ id, type: REVIEW_SUBMISSION_TYPE.APPROVAL });
  if (!s?.fixes?.cancel) throw appError(ERROR_CODES.SUBMISSION_NOT_FOUND, id);
  if (s.status !== REVIEW_SUBMISSION_STATUS.PENDING) throw appError(ERROR_CODES.SUBMISSION_NOT_PENDING, id, s.status);
  const c = s.fixes.cancel;
  const r = await stillCancellable(s.uploadId, c.fromPoUid, c.fromCode).catch((err: unknown) => returnSoRequest(id, err));
  const stageValues = await AppDataSource.getRepository(MasterShipmentStatus).find({ select: ['stage', 'value'], where: { value: c.status, isActive: true } });
  const now = new Date();
  let uniware: SoCancelStatus = SO_CANCEL_STATUS.NOT_NEEDED;
  await AppDataSource.transaction(async (m) => {
    const locked = await lockedPending(m, id);
    const orders = m.getRepository(MasterPurchaseOrder);
    const po = await orders.findOne({ where: { uid: c.fromPoUid }, lock: { mode: 'pessimistic_write' } });
    if (!po || po.orderNo1 !== c.fromCode) throw appError(ERROR_CODES.REPUNCH_NOT_READY, s.uploadId, 'changed meanwhile');
    // PO Overview (option a, user 2026-12-16): the team's status columns get the chosen cancel status (where the master has it)
    const set: Partial<Record<'statusPlanning' | 'statusWarehouse', string>> = {};
    if (stageValues.some((v) => v.stage === STATUS_STAGE.PLANNING) && po.statusPlanning !== c.status) set.statusPlanning = c.status;
    if (stageValues.some((v) => v.stage === STATUS_STAGE.WAREHOUSE) && po.statusWarehouse !== c.status) set.statusWarehouse = c.status;
    if (Object.keys(set).length) {
      await orders.update({ uid: c.fromPoUid }, { ...set, updatedAt: now });
      await m.getRepository(ShipmentLog).insert(Object.entries(set).map(([field, value]) => ({
        shipmentUid: c.fromPoUid, userId: by.id, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: SHIPMENT_LOG_SOURCE.REVIEW, fieldName: field,
        oldValue: po[field as keyof typeof set] ?? null, newValue: value, remark: SO_CANCEL.LOG_REMARK_CANCEL(c.fromCode, c.status).slice(0, PO_REVIEW_REMARK_MAX),
      })));
    }
    uniware = await recordUniwareCancel(m, {
      upload: r.upload, poUid: c.fromPoUid, submissionId: id, action: SO_ACTION.CANCEL, code: c.fromCode, newCode: null,
      facility: r.facility, state: r.state, by,
    });
    await bulkFollow(m, c.fromPoUid, SO_ACTION.CANCEL, c.fromCode, null, by, c.note);
    await m.getRepository(PoReviewSubmission).save({
      ...locked, status: REVIEW_SUBMISSION_STATUS.APPROVED, decidedBy: by.id, decidedAt: now, decisionRemark: remark ?? null, poUid: c.fromPoUid, saleOrderCode: c.fromCode,
    });
  });
  log.info(LOG_SOURCE.APP, `${LOG} request ${id}: cancel of ${c.fromCode} approved by ${by.email} (Uniware: ${uniware})`);
  void flushChanges();
  bumpReview();
  kickSoCancel();
  return { status: REVIEW_SUBMISSION_STATUS.APPROVED, submissionId: id, saleOrderCode: c.fromCode, uniware };
};

/** Reject from Approvals: the request is closed; the PO stays as it is. */
export const rejectSoRequest = async (id: string, remark: string, by: SoActor) => {
  await AppDataSource.transaction(async (m) => {
    const s = await lockedPending(m, id);
    await m.getRepository(PoReviewSubmission).save({ ...s, status: REVIEW_SUBMISSION_STATUS.REJECTED, decidedBy: by.id, decidedAt: new Date(), decisionRemark: remark });
  });
  log.info(LOG_SOURCE.APP, `${LOG} request ${id}: rejected by ${by.email}: ${remark}`);
  bumpReview();
  return { status: REVIEW_SUBMISSION_STATUS.REJECTED, rejectedIssues: [] as string[] };
};

// ---- confirming the Uniware cancel ---------------------------------------------------------------------------------------

const confirm = async (row: UniwareCancel, how: SoCancelHow, by: number | null) => {
  const now = new Date();
  const r = await AppDataSource.getRepository(UniwareCancel).createQueryBuilder().update()
    .set({ status: SO_CANCEL_STATUS.CANCELLED, how, cancelledAt: now, cancelledBy: by, checkedAt: now })
    .where('id = :id AND status IN (:...open)', { id: row.id, open: [...SO_CANCEL_OPEN] }).execute();
  if (!r.affected) return;
  log.info(LOG_SOURCE.APP, `${LOG} ${SO_CANCEL.LOG_REMARK_CANCELLED(row.saleOrderCode, SO_CANCEL_HOW_LABEL[how])}${row.newCode ? `: ${row.newCode} unlocked` : ''}`);
  bumpReview();
  // piece 7: the re-punched code to Create in Uniware by itself (setting + create switch)
  if (row.action === SO_ACTION.REPUNCH) void autoCreateRepunched(String(row.uploadId), row.newCode, { id: by ?? row.requestedBy, email: SYSTEM_ACTOR });
};

/** POST /po-review/so-cancels/:id/cancelled-by-hand (COPT / admin / developer): Uniware done by hand. */
export const cancelledByHand = async (id: string, by: SoActor) => {
  const row = await AppDataSource.getRepository(UniwareCancel).findOneBy({ id });
  if (!row) throw appError(ERROR_CODES.SO_CANCEL_NOT_FOUND, id);
  if (!SO_CANCEL_OPEN.includes(row.status)) throw appError(ERROR_CODES.SO_CANCEL_NOT_OPEN, id, row.status);
  await confirm(row, SO_CANCEL_HOW.HAND, by.id);
  return { id, saleOrderCode: row.saleOrderCode, newCode: row.newCode, status: SO_CANCEL_STATUS.CANCELLED };
};

const errorText = (err: unknown): string => (refusalMessages(err) ?? [err instanceof Error ? err.message : String(err)]).join(' | ').slice(0, 2000);
const toHand = (row: UniwareCancel, error: string) =>
  AppDataSource.getRepository(UniwareCancel).update({ id: row.id }, { status: SO_CANCEL_STATUS.BY_HAND, error, checkedAt: new Date() });

/** One queued cancel; throws only a 429 (the round stops). */
const cancelOne = async (row: UniwareCancel, api: UniwarePoster) => {
  const facility = row.facility ?? undefined;
  const before = await readSaleOrder(api, row.saleOrderCode, facility ?? '');
  if (!before) return toHand(row, `${row.saleOrderCode} not found in Uniware${facility ? ` (facility ${facility})` : ''}: check it there and tick "cancelled by hand"`);
  if (before.status === 'CANCELLED') return confirm(row, SO_CANCEL_HOW.UNIWARE, null);
  if (before.packages.some((p) => p.dispatchedAt || p.status === 'DISPATCHED' || p.status === 'DELIVERED')) {
    return toHand(row, `${row.saleOrderCode} is dispatched in Uniware: it cannot be cancelled there`);
  }
  try {
    await api.post(SO_CANCEL.CANCEL_SO, {
      saleOrderCode: row.saleOrderCode, cancelledBySeller: true, cancelOnChannel: false,
      cancellationReason: `POST FG ${row.action === SO_ACTION.REPUNCH ? `re-punch to ${row.newCode ?? ''}` : 'cancel'}`.slice(0, SO_CANCEL.REASON_MAX),
    }, facility);
  } catch (err) {
    if (isThrottled(err)) throw err;
    logError(LOG_SOURCE.APP, `${LOG} ${row.saleOrderCode}: cancel call failed`, err);
    const after = await readSaleOrder(api, row.saleOrderCode, facility ?? '').catch(() => null);
    if (after?.status === 'CANCELLED') return confirm(row, SO_CANCEL_HOW.API, null);
    const again = refusalMessages(err) === null && row.attempts < SO_CANCEL.MAX_ATTEMPTS;
    if (again) return AppDataSource.getRepository(UniwareCancel).update({ id: row.id }, { status: SO_CANCEL_STATUS.QUEUED, error: errorText(err) });
    return toHand(row, `Uniware did not cancel it: ${errorText(err)}`);
  }
  const after = await readSaleOrder(api, row.saleOrderCode, facility ?? '').catch(() => null);
  if (after?.status === 'CANCELLED') return confirm(row, SO_CANCEL_HOW.API, null);
  return toHand(row, `Cancel sent, but Uniware still says ${after?.status ?? 'nothing'}: check it there`);
};

/** API round over the queue (switch on); true = a 429 stopped it. */
export const runCancelRound = async (api: UniwarePoster = poUniwareClient()): Promise<{ throttled: boolean }> => {
  const repo = AppDataSource.getRepository(UniwareCancel);
  const queued = await repo.find({ select: ['id'], where: { status: SO_CANCEL_STATUS.QUEUED }, order: { id: 'ASC' }, take: 50 });
  for (const { id } of queued) {
    const r = await repo.createQueryBuilder().update().set({ status: SO_CANCEL_STATUS.CANCELLING, attempts: () => 'attempts + 1' })
      .where('id = :id AND status = :q', { id, q: SO_CANCEL_STATUS.QUEUED }).execute();
    if (!r.affected) continue;
    const row = await repo.findOneByOrFail({ id });
    try {
      await cancelOne(row, api);
    } catch (err) {
      await repo.update({ id }, { status: SO_CANCEL_STATUS.QUEUED, error: errorText(err) });
      if (isThrottled(err)) return { throttled: true };
      logError(LOG_SOURCE.APP, `${LOG} ${row.saleOrderCode}: unexpected error`, err);
    }
    await new Promise((res) => setTimeout(res, SO_CANCEL.CALL_GAP_MS));
  }
  return { throttled: false };
};

/** Read-only round: "by hand" rows not read for CHECK_MINUTES are read; cancelled there = confirmed. */
export const runCancelCheckRound = async (api: UniwarePoster = poUniwareClient(), now = new Date()): Promise<{ confirmed: number }> => {
  const repo = AppDataSource.getRepository(UniwareCancel);
  const before = new Date(now.getTime() - SO_CANCEL.CHECK_MINUTES * 60_000);
  const rows = await repo.find({ where: { status: SO_CANCEL_STATUS.BY_HAND, checkedAt: Or(IsNull(), LessThan(before)) }, order: { id: 'ASC' }, take: SO_CANCEL.CHECK_BATCH });
  let confirmed = 0;
  for (const row of rows) {
    try {
      const so = await readSaleOrder(api, row.saleOrderCode, row.facility ?? '');
      if (so?.status === 'CANCELLED') {
        await confirm(row, SO_CANCEL_HOW.UNIWARE, null);
        confirmed++;
      } else await repo.update({ id: row.id }, { checkedAt: now });
    } catch (err) {
      if (isThrottled(err)) break;
      logError(LOG_SOURCE.APP, `${LOG} could not read ${row.saleOrderCode}`, err);
    }
    await new Promise((res) => setTimeout(res, SO_CANCEL.CALL_GAP_MS));
  }
  return { confirmed };
};

let running = false;
let timer: NodeJS.Timeout | undefined;
let lastCheck = 0;

/** A round now (API cancels when switched on; the read-only check when due). Never throws. */
export const kickSoCancel = (): void => {
  if (env.laptopMode || running || !env.poUniwareSync.enabled) return;
  running = true;
  void (async () => {
    if (env.uniwareCancel.enabled) await runCancelRound();
    if (Date.now() - lastCheck >= SO_CANCEL.CHECK_MINUTES * 60_000) {
      lastCheck = Date.now();
      await runCancelCheckRound();
    }
  })()
    .catch((err) => logError(LOG_SOURCE.APP, `${LOG} round failed`, err))
    .finally(() => { running = false; });
};

/** server.ts: rows left "cancelling" go back to the queue; a round every minute. Not on a laptop. */
export const startSoCancel = (): { stop: () => void } | undefined => {
  if (env.laptopMode || !env.poUniwareSync.enabled) return undefined;
  void AppDataSource.getRepository(UniwareCancel)
    .update({ status: SO_CANCEL_STATUS.CANCELLING }, { status: SO_CANCEL_STATUS.QUEUED })
    .catch((err) => logError(LOG_SOURCE.APP, `${LOG} could not reset unfinished rows`, err));
  timer = setInterval(kickSoCancel, 60_000);
  log.info(LOG_SOURCE.APP, `${LOG} on (API cancel ${env.uniwareCancel.enabled ? 'ON' : 'OFF: by hand'}; hand cancels read every ${SO_CANCEL.CHECK_MINUTES} min)`);
  return { stop: () => clearInterval(timer) };
};

