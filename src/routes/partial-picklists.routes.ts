import { NextFunction, Request, Response, Router } from 'express';
import { ACCESS_LEVEL, PAGE, PARTIAL_PICKLISTS } from '../constants';
import { requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { applyPartialPicklists, checkPartialPicklists } from '../modules/partial-picklists/partial-picklists.service';

/*
 * Partial picklists upload (2026-12-31; constants/partial-picklists.ts). Editor on PO Overview whose team may edit Pick List No:
 *   POST /partial-picklists/check  { fileName, rows: [{ poNumber, pickListNo, uid?, _row? }] } -> every row's plan, nothing saved
 *   POST /partial-picklists        the same + seen? { uid: old value }  -> the good rows saved, the others with why
 */
const router = Router();
const editor = [requireAuth, requirePage(PAGE.PO_OVERVIEW, ACCESS_LEVEL.EDITOR)];
const send = (fn: typeof checkPartialPicklists) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ data: await fn((req.body ?? {}) as Record<string, unknown>, req.auth!.user, req.auth!.roles) });
  } catch (err) {
    next(err);
  }
};

router.post(PARTIAL_PICKLISTS.ROUTES.CHECK, ...editor, send(checkPartialPicklists));
router.post(PARTIAL_PICKLISTS.ROUTES.APPLY, ...editor, send(applyPartialPicklists));

export default router;
