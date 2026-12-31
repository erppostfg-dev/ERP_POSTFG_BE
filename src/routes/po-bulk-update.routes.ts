import { NextFunction, Request, Response, Router } from 'express';
import { ACCESS_LEVEL, PAGE, PO_BULK_UPDATE } from '../constants';
import { requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { applyBulkUpdate, checkBulkUpdate } from '../modules/po-bulk-update/po-bulk-update.service';

/*
 * PO Overview bulk update (2026-12-31; constants/po-bulk-update.ts). Editor on PO Overview; only their own columns:
 *   POST /po-bulk-update/check  { fileName, rows: [{ poNumber, uid?, <field>?, appointmentRemark?, _row? }] } -> every row's plan, nothing saved
 *   POST /po-bulk-update        the same + seen? { uid: { field: old value } } -> the good rows saved, the others with why
 */
const router = Router();
const editor = [requireAuth, requirePage(PAGE.PO_OVERVIEW, ACCESS_LEVEL.EDITOR)];
const send = (fn: typeof checkBulkUpdate) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ data: await fn((req.body ?? {}) as Record<string, unknown>, req.auth!.user, req.auth!.roles) });
  } catch (err) {
    next(err);
  }
};

router.post(PO_BULK_UPDATE.ROUTES.CHECK, ...editor, send(checkBulkUpdate));
router.post(PO_BULK_UPDATE.ROUTES.APPLY, ...editor, send(applyBulkUpdate));

export default router;
