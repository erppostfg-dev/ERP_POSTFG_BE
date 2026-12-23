import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import {
  ERROR_CODES, REPUNCH, REVIEW_SUBMISSION_STATUS, REVIEW_SUBMISSION_TYPE, SO_ACTION, SO_CANCEL_OPEN, SoAction, SoCancelHow,
  SoCancelStatus, TABLES, UPLOAD_STATUS,
} from '../../constants';
import { MasterPurchaseOrder, PoReviewSubmission, PoUpload, UniwareCancel } from '../../entities';
import { AppError, appError } from '../../utils/AppError';

/*
 * What POST FG knows about a sale order before a cancel / re-punch (2026-12-16, constants/so-actions.ts): Uniware's last
 * answer from the PO sync (po_uniware_state, read only), the PO's cancel / re-punch record (uniware_cancels) and whether
 * a request already waits. Shared by the re-punch + cancel services, the CSV hand-off and Create in Uniware.
 */

/** Uniware's last answer for this code (the PO sync's row; nothing read means not seen in Uniware yet). */
export interface SoUniwareState { seen: boolean; status: string | null; cancelled: boolean; dispatched: boolean }

export const uniwareStateOf = async (poUid: string, code: string): Promise<SoUniwareState> => {
  const [r] = await AppDataSource.query<{ s: string | null; f: number | string | null; q: number | string | null; d: unknown }[]>(
    `SELECT so_status s, fully_dispatched f, qty_dispatched q, dispatch_date d FROM ${TABLES.PO_UNIWARE_STATE} WHERE po_uid = ? AND so_code = ?`,
    [poUid, code],
  );
  if (!r) return { seen: false, status: null, cancelled: false, dispatched: false };
  return { seen: true, status: r.s, cancelled: r.s === 'CANCELLED', dispatched: Number(r.f) === 1 || Number(r.q) > 0 || !!r.d };
};

/** The newest cancel / re-punch record of an upload (what the lists show and what locks its CSV). */
export interface SoRecord {
  id: string; action: SoAction; status: SoCancelStatus; how: SoCancelHow | null; code: string; newCode: string | null;
  error: string | null; requestedAt: Date; cancelledAt: Date | null;
}

export const soRecordsOf = async (uploadIds: string[]): Promise<Map<string, SoRecord>> => {
  const out = new Map<string, SoRecord>();
  if (!uploadIds.length) return out;
  const rows = await AppDataSource.getRepository(UniwareCancel).find({
    select: ['id', 'uploadId', 'action', 'status', 'how', 'saleOrderCode', 'newCode', 'error', 'requestedAt', 'cancelledAt'],
    where: { uploadId: In(uploadIds) }, order: { id: 'ASC' },
  });
  for (const r of rows) {
    out.set(String(r.uploadId), {
      id: String(r.id), action: r.action, status: r.status, how: r.how, code: r.saleOrderCode, newCode: r.newCode,
      error: r.error, requestedAt: r.requestedAt, cancelledAt: r.cancelledAt,
    });
  }
  return out;
};

/** Why the PO's sale order may not be used now: cancelled from POST FG (closed), or its old code still live in Uniware. */
export const soLockOf = (r: SoRecord | undefined): AppError | null =>
  !r ? null
    : r.action === SO_ACTION.CANCEL ? appError(ERROR_CODES.SO_CLOSED, r.code)
      : SO_CANCEL_OPEN.includes(r.status) ? appError(ERROR_CODES.SO_CANCEL_WAITING, r.code)
        : null;

/** First lock among the uploads (CSV download / mark uploaded / Create in Uniware). */
export const firstSoLock = async (uploadIds: string[]): Promise<{ uploadId: string; error: AppError } | null> => {
  const recs = await soRecordsOf(uploadIds);
  for (const id of uploadIds) {
    const error = soLockOf(recs.get(id));
    if (error) return { uploadId: id, error };
  }
  return null;
};

/**
 * May this PO's sale order be cancelled / re-punched now? Processed with a sale order, nothing waiting, not closed, the
 * old code not waiting for its Uniware cancel, not dispatched in Uniware. `limit` = the re-punch count is used up (a
 * cancel is still possible).
 */
export const soReady = async (uploadId: string) => {
  const upload = await AppDataSource.getRepository(PoUpload).findOneBy({ id: uploadId });
  if (!upload) throw appError(ERROR_CODES.UPLOAD_NOT_FOUND, uploadId);
  if (upload.status !== UPLOAD_STATUS.COMPLETED || !upload.poUid) throw appError(ERROR_CODES.REPUNCH_NOT_READY, uploadId, upload.status);
  const po = await AppDataSource.getRepository(MasterPurchaseOrder).findOne({ select: ['uid', 'orderNo1', 'facility'], where: { uid: upload.poUid } });
  const code = po?.orderNo1 ?? '';
  const m = REPUNCH.SUFFIX.exec(code);
  const attempt = m ? Number(m[2]) + 1 : 1;
  const toCode = REPUNCH.code(m ? m[1] : code, attempt);
  const pending = await AppDataSource.getRepository(PoReviewSubmission).findOne({
    select: ['id'], where: { uploadId, type: REVIEW_SUBMISSION_TYPE.APPROVAL, status: REVIEW_SUBMISSION_STATUS.PENDING },
  });
  const state = code ? await uniwareStateOf(String(upload.poUid), code) : { seen: false, status: null, cancelled: false, dispatched: false };
  const lock = soLockOf((await soRecordsOf([uploadId])).get(uploadId));
  // closed / waiting / dispatched first: an approval (its own request is the pending one) still sees them
  const blocked =
    !code ? appError(ERROR_CODES.REPUNCH_NOT_READY, uploadId, upload.status)
      : lock ?? (state.dispatched ? appError(ERROR_CODES.SO_DISPATCHED, code)
        : pending ? appError(ERROR_CODES.REPUNCH_PENDING, uploadId, String(pending.id)) : null);
  const limit = attempt > REPUNCH.MAX ? appError(ERROR_CODES.REPUNCH_LIMIT, code, REPUNCH.MAX) : null;
  return { upload, code, toCode, attempt, facility: po?.facility ?? null, state, blocked, limit, pendingId: pending ? String(pending.id) : null };
};
