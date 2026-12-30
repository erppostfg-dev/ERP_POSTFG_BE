import { NextFunction, Request, Response, Router } from 'express';
import { ACCESS_LEVEL, ERROR_CODES, MANUAL_PO, PAGE } from '../constants';
import { USER_ADMIN_ROLES } from '../constants/users';
import { requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { applyManualPos, checkManualPos, manualPoFormat, saveManualPoSettings } from '../modules/manual-po/manual-po.service';
import { appError } from '../utils/AppError';

/*
 * PO upload in the PEPIMS format (2026-12-30; constants/manual-po.ts, modules/manual-po):
 *   GET  /manual-pos/format     { enabled, columns, maxRows, facilities }                    viewer /operations/po-review
 *   POST /manual-pos/check      { fileName, rows, facilities? } -> the plan, nothing saved   editor of PO Review AND PO Overview
 *   POST /manual-pos            the same, saved all or nothing -> 201 { pos }                editor of PO Review AND PO Overview
 *   PUT  /manual-pos/settings   { enabled }                                                  admin / developer
 */
const router = Router();
const viewer = [requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER)];
// the tab is on PO Review, the POs land in PO Overview: both
const editor = [requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), requirePage(PAGE.PO_OVERVIEW, ACCESS_LEVEL.EDITOR)];
const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
const send = (fn: (req: Request) => Promise<unknown>, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(status).json({ data: await fn(req) });
  } catch (err) {
    next(err);
  }
};
const adminOnly = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth?.roles.some((r) => (USER_ADMIN_ROLES as readonly string[]).includes(r))) return next(appError(ERROR_CODES.NOT_A_USER_ADMIN, USER_ADMIN_ROLES.join(' / ')));
  next();
};

router.get(MANUAL_PO.ROUTES.FORMAT, ...viewer, send(() => manualPoFormat()));
router.post(MANUAL_PO.ROUTES.CHECK, ...editor, send((req) => checkManualPos(body(req))));
router.post(MANUAL_PO.ROUTES.APPLY, ...editor, send((req) => applyManualPos(body(req), req.auth!.user.id), 201));
router.put(MANUAL_PO.ROUTES.SETTINGS, requireAuth, adminOnly, send((req) => saveManualPoSettings(body(req))));

export default router;
