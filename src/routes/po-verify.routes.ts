import { NextFunction, Request, Response, Router } from 'express';
import { ACCESS_LEVEL, CAPABILITY, ERROR_CODES, PAGE, PO_VERIFY, UPLOAD_ID_PATTERN } from '../constants';
import { hasCapability } from '../modules/auth/access.service';
import { requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { listChannelSettings, sendBack, updateChannelSetting, VerifyBody, verifyDetail, verifyMany, verifyPo, verifyStates } from '../modules/po-verify/po-verify.service';
import { USER_ADMIN_ROLES } from '../constants/users';
import { appError } from '../utils/AppError';

/*
 * PO verification before Uniware (user, 2026-10-22; constants/po-verify.ts). New routes only, the review routes are
 * unchanged:
 *   GET  /po-verify?uploadIds=1,2,3        { required, items: [{ uploadId, state, by, at, remark }] }   viewer
 *   GET  /po-verify/:uploadId              the saved PO next to what the PO says (header, lines, totals)  viewer
 *   POST /po-verify/:uploadId/verify       { remark?, linesChecked?, lineCount? }                         editor
 *   POST /po-verify/:uploadId/send-back    { remark }  cancels the saved PO, back to In Review            editor
 *   GET  /po-verify/settings               the switch per channel (+ verified / sent back counts)       admin / developer
 *   PATCH /po-verify/settings/:channel     { required: true|false }                                       admin / developer
 */

const router = Router();
const viewer = [requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER)];
/** 2026-12-22 (PM): verify / reject = the special permission po-verify:verify (Finance; admin / developer always), on top of
 * seeing PO Processing & Review. Was: editor of the page. */
const requireVerify = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth) return next(appError(ERROR_CODES.UNAUTHENTICATED));
  hasCapability(req.auth.user.id, req.auth.roles, CAPABILITY.PO_VERIFY)
    .then((ok) => next(ok ? undefined : appError(ERROR_CODES.VERIFY_NOT_ALLOWED)))
    .catch(next);
};
const editor = [requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), requireVerify];
/** The checker's remark with who stopped the PO in front (Finance or another verifier). */
const rejectRemark = (req: Request, remark: string): string =>
  `${req.auth!.roles.includes(PO_VERIFY.FINANCE_ROLE) ? PO_VERIFY.REJECTED_BY_FINANCE : PO_VERIFY.REJECTED_AT_VERIFY}${remark}`.slice(0, PO_VERIFY.REMARK_MAX);

const uploadIdOf = (req: Request): string => {
  const { uploadId } = req.params;
  if (!UPLOAD_ID_PATTERN.test(uploadId)) throw appError(ERROR_CODES.UPLOAD_NOT_FOUND, uploadId);
  return uploadId;
};

const remarkOf = (req: Request, required: boolean): string | undefined => {
  const v = (req.body as Record<string, unknown> | undefined)?.[PO_VERIFY.BODY_REMARK];
  const text = typeof v === 'string' ? v.trim() : '';
  if ((required && !text) || text.length > PO_VERIFY.REMARK_MAX) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{
      field: PO_VERIFY.BODY_REMARK,
      code: ERROR_CODES.FIELD_REQUIRED,
      message: `${PO_VERIFY.BODY_REMARK}: ${required ? 'required, ' : ''}at most ${PO_VERIFY.REMARK_MAX} characters`,
    }]);
  }
  return text || undefined;
};

/** Settings: the Users & Roles page's own rule (editor on /admin AND the admin or developer role). */
const requireUserAdmin = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth?.roles.some((r) => (USER_ADMIN_ROLES as readonly string[]).includes(r))) {
    return next(appError(ERROR_CODES.NOT_A_USER_ADMIN, USER_ADMIN_ROLES.join(' / ')));
  }
  next();
};
const admin = [requireAuth, requirePage(PAGE.ADMIN, ACCESS_LEVEL.EDITOR), requireUserAdmin];

// Before /:uploadId, so "settings" is never read as an upload id.
router.get(PO_VERIFY.ROUTES.SETTINGS, ...admin, async (_req, res, next) => {
  try {
    res.json({ data: await listChannelSettings() });
  } catch (err) {
    next(err);
  }
});

router.patch(PO_VERIFY.ROUTES.SETTING, ...admin, async (req, res, next) => {
  try {
    const required = (req.body as Record<string, unknown> | undefined)?.[PO_VERIFY.BODY_REQUIRED];
    if (typeof required !== 'boolean') {
      throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{
        field: PO_VERIFY.BODY_REQUIRED, code: ERROR_CODES.FIELD_REQUIRED, message: `${PO_VERIFY.BODY_REQUIRED}: true or false`,
      }]);
    }
    res.json({ data: await updateChannelSetting(req.params.channel, required, { id: req.auth!.user.id, email: req.auth!.user.email }) });
  } catch (err) {
    next(err);
  }
});

const count = (v: unknown): number | undefined => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined);

router.get(PO_VERIFY.ROUTES.STATES, ...viewer, async (req, res, next) => {
  try {
    const raw = typeof req.query[PO_VERIFY.QUERY_IDS] === 'string' ? (req.query[PO_VERIFY.QUERY_IDS] as string) : '';
    const ids = [...new Set(raw.split(',').map((s) => s.trim()).filter((s) => UPLOAD_ID_PATTERN.test(s)))];
    if (ids.length > PO_VERIFY.MAX_IDS) throw appError(ERROR_CODES.UPLOAD_IDS_REQUIRED);
    res.json({ data: await verifyStates(ids) });
  } catch (err) {
    next(err);
  }
});

router.get(PO_VERIFY.ROUTES.ONE, ...viewer, async (req, res, next) => {
  try {
    res.json({ data: await verifyDetail(uploadIdOf(req)) });
  } catch (err) {
    next(err);
  }
});

/** POST /po-verify/verify { uploadIds: string[] (1..BULK_MAX), remark? }: the POs still to verify are verified. */
router.post(PO_VERIFY.ROUTES.VERIFY_MANY, ...editor, async (req, res, next) => {
  try {
    const ids = (req.body as Record<string, unknown> | undefined)?.[PO_VERIFY.BODY_IDS];
    if (!Array.isArray(ids) || !ids.length || ids.length > PO_VERIFY.BULK_MAX || !ids.every((i) => typeof i === 'string' && UPLOAD_ID_PATTERN.test(i))) {
      throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{
        field: PO_VERIFY.BODY_IDS,
        code: ERROR_CODES.FIELD_REQUIRED,
        message: `${PO_VERIFY.BODY_IDS}: 1 to ${PO_VERIFY.BULK_MAX} upload ids`,
      }]);
    }
    res.json({ data: await verifyMany(ids as string[], remarkOf(req, false), { id: req.auth!.user.id, email: req.auth!.user.email }) });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /po-verify/reject { items: [{ uploadId, remark }] (1..REJECT_MAX) } (2026-12-22, the line items file with Is Verified
 * = Rejected): each PO is sent back to In Review with its remark, one after another; one failing never stops the rest.
 * Answer: { rejected, failed: [{ uploadId, code, message }] }.
 */
router.post(PO_VERIFY.ROUTES.REJECT_MANY, ...editor, async (req, res, next) => {
  try {
    const raw = (req.body as Record<string, unknown> | undefined)?.[PO_VERIFY.BODY_ITEMS];
    const items = Array.isArray(raw) ? raw.map((x) => (x ?? {}) as Record<string, unknown>) : [];
    const bad = !items.length || items.length > PO_VERIFY.REJECT_MAX || items.some((x) => typeof x.uploadId !== 'string' || !UPLOAD_ID_PATTERN.test(x.uploadId)
      || typeof x.remark !== 'string' || !x.remark.trim() || x.remark.trim().length > PO_VERIFY.REMARK_MAX);
    if (bad) {
      throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{
        field: PO_VERIFY.BODY_ITEMS, code: ERROR_CODES.FIELD_REQUIRED,
        message: `${PO_VERIFY.BODY_ITEMS}: 1 to ${PO_VERIFY.REJECT_MAX} of { uploadId, remark } (remark required, at most ${PO_VERIFY.REMARK_MAX} characters)`,
      }]);
    }
    const by = { id: req.auth!.user.id, email: req.auth!.user.email };
    let rejected = 0;
    const failed: { uploadId: string; code: string; message: string }[] = [];
    for (const x of items) {
      try {
        await sendBack(x.uploadId as string, rejectRemark(req, (x.remark as string).trim()), by);
        rejected++;
      } catch (e) {
        const err = e as { code?: string; message?: string };
        failed.push({ uploadId: x.uploadId as string, code: err.code ?? 'ERROR', message: err.message ?? String(e) });
      }
    }
    res.json({ data: { rejected, failed } });
  } catch (err) {
    next(err);
  }
});

router.post(PO_VERIFY.ROUTES.VERIFY, ...editor, async (req, res, next) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const body: VerifyBody = { remark: remarkOf(req, false), linesChecked: count(b.linesChecked), lineCount: count(b.lineCount) };
    res.json({ data: await verifyPo(uploadIdOf(req), body, { id: req.auth!.user.id, email: req.auth!.user.email }) });
  } catch (err) {
    next(err);
  }
});

router.post(PO_VERIFY.ROUTES.SEND_BACK, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await sendBack(uploadIdOf(req), rejectRemark(req, remarkOf(req, true)!), { id: req.auth!.user.id, email: req.auth!.user.email }) });
  } catch (err) {
    next(err);
  }
});

export default router;
