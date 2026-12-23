import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import {
  ACCESS_LEVEL, BULK_EVENT, ERROR_CODES, LOG_SOURCE, REVIEW_SUBMISSION_TYPE, SO_ACTION, SO_PORTAL, SO_REASON_LABEL,
  SoPortalAction, SoReason, soReasonsFor,
} from '../../constants';
import { BulkOrder, BulkOrderReceiver, PoReviewSubmission, ReviewFixes, User } from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { allows } from '../auth/access.service';
import { BulkLineChange, checkBulkChange } from '../bulk-orders/bulk-process.service';
import { addEvent, BulkActor, needAnyBulk, needType, typeOfOrder } from '../bulk-orders/bulk-orders.service';
import { requestRepunch } from '../po-review/po-review-repunch.service';
import { cancelStatuses, requestCancel, soActionOf } from './so-cancel.service';
import { assertSoActionOn, getSoSettings } from './so-settings';

/*
 * Re-punch v2 step 2 (PM point 9, 2026-12-23): "request cancellation like request order" from the Bulk portal.
 *   askFromPortal   the person who placed the order, or anyone who places / approves orders of its type, asks to
 *                   CANCEL a placed order (one receiver, or every receiver with a sale order) or to CHANGE one receiver's
 *                   sale order (lower qty / remove lines). Each sale order = the same request as in POST FG (live stage
 *                   check, Operations / Warehouse Manager approves, bells); the requester's messages link to the portal.
 *   portalRequests  the order's requests (pending / decided) for the order's panel.
 * Settings > Sale orders: portalRequests (the button) + the cancel / re-punch switches.
 */

const B = SO_PORTAL.BODY;

export interface PortalAskResult { receiverNo: number | null; saleOrderCode: string; status: 'pending' | 'refused'; submissionId?: string; waitingFor?: string[]; error?: string }

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The cancel status a portal cancel takes in PO Overview: a customer / channel one first, else the first cancel status. */
const portalCancelStatus = async (): Promise<string> => {
  const all = await cancelStatuses();
  const s = all.find((x) => SO_PORTAL.CANCEL_STATUS_PREFER.test(x)) ?? all[0];
  if (!s) throw appError(ERROR_CODES.SO_CANCEL_STATUS_INVALID, 'none set in PO Overview');
  return s;
};

const parseChange = (body: Record<string, unknown>): BulkLineChange[] => {
  const out: BulkLineChange[] = [];
  const lines = body[B.LINES] ?? [];
  const remove = body[B.REMOVE_LINES] ?? [];
  if (!Array.isArray(lines) || !Array.isArray(remove)) throw appError(ERROR_CODES.SO_PORTAL_BAD_LINES, `${B.LINES}: [{ lineNo, qty }], ${B.REMOVE_LINES}: [lineNo]`);
  for (const x of lines) {
    const l = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    out.push({ lineNo: Number(l.lineNo), qty: Number(l.qty) });
  }
  for (const n of remove) out.push({ lineNo: Number(n), qty: null });
  return out;
};

/** POST /bulk-orders/:id/so-request. One result per sale order (a refused one says why; the others still go). */
export const askFromPortal = async (actor: BulkActor & { email: string }, id: string, body: Record<string, unknown>): Promise<PortalAskResult[]> => {
  const r = await needAnyBulk(actor);
  const type = await typeOfOrder(r, id);
  // the order's team (places orders of this type) or its approver
  if (!allows(r.approve, ACCESS_LEVEL.EDITOR)) needType(r, type, ACCESS_LEVEL.EDITOR);
  const settings = await getSoSettings();
  if (!settings.portalRequests) throw appError(ERROR_CODES.SO_PORTAL_OFF);

  const action = text(body[B.ACTION]) as SoPortalAction;
  const soAction = action === SO_PORTAL.ACTION.CHANGE ? SO_ACTION.REPUNCH : SO_ACTION.CANCEL;
  const reason = text(body[B.REASON]) as SoReason;
  const note = text(body[B.NOTE]);
  const bad: { field: string; code: string; message: string }[] = [];
  if (action !== SO_PORTAL.ACTION.CANCEL && action !== SO_PORTAL.ACTION.CHANGE) bad.push({ field: B.ACTION, code: ERROR_CODES.VALIDATION_FAILED, message: `${B.ACTION}: cancel or change` });
  else if (!soReasonsFor(soAction).some((x) => x.value === reason)) bad.push({ field: B.REASON, code: ERROR_CODES.VALIDATION_FAILED, message: `${B.REASON}: one of ${soReasonsFor(soAction).map((x) => x.value).join(', ')}` });
  if (!note) bad.push({ field: B.NOTE, code: ERROR_CODES.SO_REMARK_REQUIRED, message: 'Write a remark: it is required' });
  const rawNo = body[B.RECEIVER_NO];
  const receiverNo = rawNo === undefined || rawNo === null || rawNo === '' ? null : Number(rawNo);
  if (receiverNo !== null && !(Number.isInteger(receiverNo) && receiverNo >= 1)) bad.push({ field: B.RECEIVER_NO, code: ERROR_CODES.VALIDATION_FAILED, message: `${B.RECEIVER_NO}: a receiver number` });
  if (bad.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(bad);
  assertSoActionOn(settings, soAction);

  const order = await AppDataSource.getRepository(BulkOrder).findOneByOrFail({ id });
  const receivers = await AppDataSource.getRepository(BulkOrderReceiver).find({ where: { orderId: id }, order: { receiverNo: 'ASC' } });
  const withSo = receivers.filter((x) => x.saleOrderCode && x.uploadId && x.poUid);
  const targets = receiverNo === null ? withSo : withSo.filter((x) => x.receiverNo === receiverNo);
  if (!targets.length) throw appError(ERROR_CODES.SO_PORTAL_NO_SALE_ORDER, order.poNumber);
  // one sale order per upload (a one-receiver order may have several receiver rows on the same sale order)
  const seen = new Set<string>();
  const list = targets.filter((x) => (seen.has(String(x.uploadId)) ? false : (seen.add(String(x.uploadId)), true)));
  const several = receivers.length > 1;
  if (action === SO_PORTAL.ACTION.CHANGE && list.length !== 1) throw appError(ERROR_CODES.SO_PORTAL_CHANGE_ONE);

  const by = { id: actor.id, email: actor.email };
  const out: PortalAskResult[] = [];
  const status = action === SO_PORTAL.ACTION.CANCEL ? await portalCancelStatus() : '';
  for (const x of list) {
    const recNo = several ? x.receiverNo : null;
    try {
      if (action === SO_PORTAL.ACTION.CANCEL) {
        const a = await requestCancel(String(x.uploadId), { status, reason, note }, by, { portal: true });
        out.push({ receiverNo: recNo, saleOrderCode: x.saleOrderCode!, status: 'pending', submissionId: a.submissionId, waitingFor: a.approval.parts.map((p) => p.part) });
      } else {
        const change = await checkBulkChange(String(x.poUid), parseChange(body));
        const a = await requestRepunch(String(x.uploadId), { reason, note, lines: [], removeLines: [], accept: [] }, by, { portal: true, bulkChange: change });
        out.push({ receiverNo: recNo, saleOrderCode: x.saleOrderCode!, status: 'pending', submissionId: a.submissionId, waitingFor: a.approval.parts.map((p) => p.part) });
      }
    } catch (err) {
      // a change with wrong lines fails the whole call (one sale order); a cancel refused for one receiver lets the others go
      if (action === SO_PORTAL.ACTION.CHANGE) throw err;
      out.push({ receiverNo: recNo, saleOrderCode: x.saleOrderCode!, status: 'refused', error: err instanceof Error ? err.message : String(err) });
    }
  }
  const asked = out.filter((o) => o.status === 'pending');
  if (asked.length) {
    await AppDataSource.transaction((m) => addEvent(m, id, BULK_EVENT.SO_ASKED, actor.id, note, {
      action, receiverNo, reason, reasonLabel: SO_REASON_LABEL[reason], codes: asked.map((o) => o.saleOrderCode),
      ...(action === SO_PORTAL.ACTION.CHANGE ? { lines: parseChange(body) } : {}),
    }));
  }
  log.info(LOG_SOURCE.API, `[so-portal] ${order.poNumber}: ${action} asked by ${actor.email} for ${list.length} sale order(s), ${asked.length} sent`);
  return out;
};

export interface PortalRequest {
  submissionId: string; action: 'cancel' | 'repunch'; saleOrderCode: string; status: string; reason: string | null; note: string | null;
  by: string | null; at: string; decidedAt: string | null; remark: string | null; waitingFor: string[];
  lines: { lineNo: number; pepCode: string; from: number; to: number | null }[];
}

/** GET /bulk-orders/:id/so-requests: the cancel / change requests on the order's sale orders, newest first (viewer of the order). */
export const portalRequests = async (actor: BulkActor, id: string): Promise<PortalRequest[]> => {
  await typeOfOrder(await needAnyBulk(actor), id);
  const receivers = await AppDataSource.getRepository(BulkOrderReceiver).find({ select: { uploadId: true }, where: { orderId: id } });
  const order = await AppDataSource.getRepository(BulkOrder).findOne({ select: { id: true, uploadId: true }, where: { id } });
  const uploads = [...new Set([...receivers.map((x) => x.uploadId), order?.uploadId].filter((x): x is string => !!x).map(String))];
  if (!uploads.length) return [];
  const subs = await AppDataSource.getRepository(PoReviewSubmission).find({ where: { uploadId: In(uploads), type: REVIEW_SUBMISSION_TYPE.APPROVAL }, order: { id: 'DESC' } });
  const mine = subs.filter((s) => soActionOf(s.fixes));
  const people = new Map((mine.length ? await AppDataSource.getRepository(User).find({ select: { id: true, email: true }, where: { id: In([...new Set(mine.map((s) => s.submittedBy).filter((x): x is number => !!x))]) } }) : []).map((u) => [u.id, u.email]));
  return mine.map((s) => {
    const f = s.fixes as ReviewFixes;
    return {
      submissionId: String(s.id), action: soActionOf(f)!, saleOrderCode: f.cancel?.fromCode ?? f.repunch?.fromCode ?? '', status: s.status,
      reason: f.cancel?.reasonLabel ?? f.repunch?.reasonLabel ?? null, note: f.cancel?.note ?? f.repunch?.note ?? null,
      by: s.submittedBy ? people.get(s.submittedBy) ?? null : null, at: s.submittedAt.toISOString(), decidedAt: s.decidedAt?.toISOString() ?? null,
      remark: s.decisionRemark ?? null, waitingFor: (f.approval?.parts ?? []).filter((p) => p.status === 'pending').map((p) => p.part),
      lines: f.repunch?.bulkChange ?? [],
    };
  });
};
