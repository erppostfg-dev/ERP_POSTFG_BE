import { Request, Response, Router } from 'express';
import {
  ACCESS_LEVEL,
  CAPABILITY,
  FAILED_ACTIONS,
  DAY_PATTERN,
  ERROR_CODES,
  errorMessage,
  LINE_ITEMS,
  PAGE,
  PO_REVIEW_BODY,
  PO_REVIEW_LIST,
  PO_REVIEW_REMARK_MAX,
  PO_REVIEW_QUERY,
  REVIEW_DELTA,
  PRICE_CHOICE,
  PriceChoice,
  REPUNCH_BODY,
  SO_CANCEL,
  SO_CANCEL_BODY,
  REVIEW_LIVE,
  REVIEW_RECHECK,
  UNIWARE_CREATE,
  UNIWARE_HANDOFF,
  UPLOAD_ID_PATTERN,
  UPLOAD_STATUS,
  UploadStatus,
  UNIWARE_OUTSIDE,
} from '../constants';
import { requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { allows, hasCapability, resolveAccess } from '../modules/auth/access.service';
import { cached } from '../modules/cache/cache.service';
import { CACHE_NS } from '../constants/cache';
import { getPoFile, getPoReview, listPoReview, listPoReviewChanges, PoReviewListQuery, reviewCursor } from '../modules/po-review/po-review.service';
import { bumpReview, reviewEvents, reviewVersion } from '../modules/po-review/po-review.live';
import { recheckInReview } from '../modules/po-review/recheck.service';
import { downloadCombined, downloadOne, markUploaded } from '../modules/po-review/uniware-handoff.service';
import { createStates, previewCreates, queueCreates, takeOutQueued } from '../modules/uniware-create/create.service';
import { lineItems, reviewLineItems } from '../modules/po-review/line-items.service';
import { getRejection, reopenRejected } from '../modules/po-review/po-review-reopen.service';
import { LineCorrection, rejectPo, ResubmitBody, submitForApproval } from '../modules/po-review/po-review-actions.service';
import { getFacilityPick, saveFacilityPick } from '../modules/facility-pick/facility-pick.settings';
import { editProcessedFacility } from '../modules/facility-pick/facility-edit.service';
import { poPanel } from '../modules/po-review/po-panel.service';
import { appError } from '../utils/AppError';
import { dismissFailed, reopenMany, rereadUploads, retryFailed } from '../modules/po-review/po-review-failed.service';
import { ackOutside, bulkResolveOutside, checkNow, liveOutside, outsideStatus, precheckOutside, resolveOutside } from '../modules/uniware-outside/outside.service';
import { checkRepunch, getRepunch, RepunchBody, requestRepunch } from '../modules/po-review/po-review-repunch.service';
import { canDecideSoAction, cancelledByHand, requestCancel } from '../modules/so-actions/so-cancel.service';
import { decideSo } from '../modules/so-actions/so-approval.service';
import { decidesAll, pendingParts } from '../modules/so-actions/so-stage';
import { assertSoActionOn, getSoSettings, saveSoSettings, soApprovalNeeded } from '../modules/so-actions/so-settings';
import { FACILITY_PICK, SO_ACTION, SO_SETTINGS, USER_ADMIN_ROLES, soReasonsFor, type SoReason, type SoSettingKey } from '../constants';

/** The person deciding a sale order request (re-punch v2 step 1: roles + COPT team for the older requests). */
const deciderOf = (req: Request) => ({ id: req.auth!.user.id, email: req.auth!.user.email, roles: req.auth!.roles, poTeam: req.auth!.user.poTeam ?? null });

/*
 * PO review routes (API contract "PO review", 2026-10-09):
 *   GET /po-review   po_uploads of one status (default needs_review), newest first, paged.
 *                     ?status=&channel=&q=&from=YYYY-MM-DD&to=YYYY-MM-DD&page=&pageSize=
 *   GET /po-review/:uploadId   one PO for the review panel (processed.json from S3, issues, our SKU/MRP/rate per line,
 *                              the channel's SKUs, download links). Viewer on /operations/po-review.
 *   GET /po-review/events, /live-state   live updates (SSE) and the version for polling (po-review.live.ts).
 *   GET /po-review/:uploadId/uniware-csv · POST /po-review/uniware-csv · POST /po-review/uniware-uploaded   the Uniware
 *   hand-off (download the sale order CSV, then mark it uploaded; uniware-handoff.service.ts).
 *   POST /po-review/line-items   { uploadIds }   every line of processed POs, for a CSV / Excel download (read-only).
 *   GET /po-review/:uploadId/file   the PO file itself, streamed from S3 (for the panel's PDF viewer). Viewer.
 *   POST /po-review/:uploadId/submit   { location?: { detailsChannelId }, lines?: [{ lineNo, pepCode?, qty?, mrp?, rate? }],
 *                                        accept?: [{ issueId, remark? }], acceptTotal?, remark? }   corrections -> validate -> must pass
 *                                        completely -> pending_approval (Approvals page; 2026-10-15, replaces /resubmit,
 *                                        which saved the PO at once).
 *   POST /po-review/:uploadId/reject   { remark }   the reviewer rejects directly (kept in po_review_submissions).
 *   Editor on /operations/po-review for both. Approve / reject of a submission: routes/approvals.routes.ts.
 */

const router = Router();

export type Problem = { field: string; code: string; message: string };

const STATUSES = Object.values(UPLOAD_STATUS) as string[];
const CHOICES = Object.values(PRICE_CHOICE);

const text = (req: Request, name: string): string | undefined => {
  const v = req.query[name];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};

const parseListQuery = (req: Request): PoReviewListQuery & { since?: string } => {
  const problems: Problem[] = [];

  const status = text(req, PO_REVIEW_QUERY.STATUS) ?? UPLOAD_STATUS.NEEDS_REVIEW;
  if (!STATUSES.includes(status)) {
    problems.push({
      field: PO_REVIEW_QUERY.STATUS,
      code: ERROR_CODES.FIELD_NOT_ONE_OF,
      message: errorMessage(ERROR_CODES.FIELD_NOT_ONE_OF, PO_REVIEW_QUERY.STATUS, STATUSES.join(', ')),
    });
  }

  const day = (name: string): string | undefined => {
    const v = text(req, name);
    if (v && (!DAY_PATTERN.test(v) || Number.isNaN(Date.parse(v)))) {
      problems.push({ field: name, code: ERROR_CODES.FIELD_NOT_DAY, message: errorMessage(ERROR_CODES.FIELD_NOT_DAY, name) });
      return undefined;
    }
    return v;
  };
  const from = day(PO_REVIEW_QUERY.FROM);
  const to = day(PO_REVIEW_QUERY.TO);
  if (from && to && from > to) {
    problems.push({
      field: PO_REVIEW_QUERY.FROM,
      code: ERROR_CODES.FIELD_RANGE_REVERSED,
      message: errorMessage(ERROR_CODES.FIELD_RANGE_REVERSED, PO_REVIEW_QUERY.FROM, PO_REVIEW_QUERY.TO),
    });
  }

  const int = (name: string, fallback: number, max: number): number => {
    const v = text(req, name);
    if (v === undefined) return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > max) {
      problems.push({ field: name, code: ERROR_CODES.FIELD_NOT_INT_RANGE, message: errorMessage(ERROR_CODES.FIELD_NOT_INT_RANGE, name, 1, max) });
      return fallback;
    }
    return n;
  };
  const page = int(PO_REVIEW_QUERY.PAGE, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = int(PO_REVIEW_QUERY.PAGE_SIZE, PO_REVIEW_LIST.DEFAULT_PAGE_SIZE, PO_REVIEW_LIST.MAX_PAGE_SIZE);

  const since = text(req, PO_REVIEW_QUERY.CHANGED_SINCE);
  if (since !== undefined && !REVIEW_DELTA.CURSOR_PATTERN.test(since)) {
    problems.push({ field: PO_REVIEW_QUERY.CHANGED_SINCE, code: ERROR_CODES.FIELD_BAD_FORMAT, message: errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, PO_REVIEW_QUERY.CHANGED_SINCE, REVIEW_DELTA.CURSOR_RULE) });
  }

  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  return {
    since,
    status: status as UploadStatus,
    channel: text(req, PO_REVIEW_QUERY.CHANNEL),
    q: text(req, PO_REVIEW_QUERY.Q),
    from,
    to,
    page,
    pageSize,
  };
};

router.get('/', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    const { since, ...query } = parseListQuery(req);
    // 2026-12-09: a live change asks only what changed since its last load (changedSince = meta.cursor of that answer)
    if (since) {
      const d = await listPoReviewChanges(query, since);
      res.json({ data: d.items, meta: { cursor: d.cursor, removed: d.removed, full: d.full } });
      return;
    }
    // the same page for every viewer: shared cache (part 2, 2026-11-10). The key holds the review version (1 indexed
    // read), so a change by ANY process / server = a new key; our own actions also drop them at once (bumpReview).
    // meta.cursor (2026-12-09) = the database clock taken BEFORE the list was read: the next changedSince.
    const version = await reviewVersion();
    const { items, total, cursor } = await cached(CACHE_NS.PO_REVIEW_LISTS, `${version}:${JSON.stringify(query)}`, async () => {
      const at = await reviewCursor();
      return { ...(await listPoReview(query)), cursor: at };
    });
    res.json({ data: items, meta: { page: query.page, pageSize: query.pageSize, total, cursor } });
  } catch (err) {
    next(err);
  }
});

// Live updates (before /:uploadId): SSE + the version for the screen's polling fallback.
// ---- Settings > Sale orders (2026-12-16): before /:uploadId so "so-settings" is never read as an upload id -----------

/** GET /po-review/so-settings: the cancel / re-punch switches (screens hide what is off). PO review viewer. */
/** GET /po-review/facility-pick/settings: the per-channel 'Pick the facility on each PO' switches (2026-12-24). */
router.get(FACILITY_PICK.ROUTE_SETTINGS, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (_req, res, next) => {
  try {
    res.json({ data: await getFacilityPick() });
  } catch (err) {
    next(err);
  }
});

/** PUT /po-review/facility-pick/settings { channel, on }: Users & Roles rule (editor on /admin + admin / developer). */
router.put(FACILITY_PICK.ROUTE_SETTINGS, requireAuth, requirePage(PAGE.ADMIN, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    if (!req.auth?.roles.some((r) => (USER_ADMIN_ROLES as readonly string[]).includes(r))) throw appError(ERROR_CODES.NOT_A_USER_ADMIN, USER_ADMIN_ROLES.join(' / '));
    const b = (req.body ?? {}) as Record<string, unknown>;
    res.json({ data: await saveFacilityPick(b.channel, b.on, { email: req.auth.user.email }) });
  } catch (err) {
    next(err);
  }
});

router.get(SO_SETTINGS.ROUTE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (_req, res, next) => {
  try {
    res.json({ data: await getSoSettings() });
  } catch (err) {
    next(err);
  }
});

/** PUT /po-review/so-settings { repunchEnabled?, repunchApproval?, cancelEnabled?, cancelApproval? }: Users & Roles rule (editor on /admin + admin / developer). */
router.put(SO_SETTINGS.ROUTE, requireAuth, requirePage(PAGE.ADMIN, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    if (!req.auth?.roles.some((r) => (USER_ADMIN_ROLES as readonly string[]).includes(r))) throw appError(ERROR_CODES.NOT_A_USER_ADMIN, USER_ADMIN_ROLES.join(' / '));
    const problems: Problem[] = [];
    const r = bodyReader(problems);
    const b = r.object(req.body, 'body') ?? {};
    const patch: Partial<Record<SoSettingKey, boolean>> = {};
    for (const k of SO_SETTINGS.FIELDS) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== 'boolean') r.bad(k, 'FIELD_NOT_BOOLEAN', k);
      else patch[k] = b[k];
    }
    const why = b[SO_SETTINGS.CREATE_REASON];
    const reason = typeof why === 'string' ? why.trim().slice(0, SO_SETTINGS.CREATE_REASON_MAX) || null : null;
    if (!problems.length && !Object.keys(patch).length && !reason) r.bad('body', 'FIELD_REQUIRED', SO_SETTINGS.FIELDS.join(' / '));
    if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
    const saved = await saveSoSettings(patch, { email: req.auth.user.email }, reason);
    if (patch.createEnabled === false) await takeOutQueued();
    // open screens show the switch at once
    if (patch.createEnabled !== undefined || reason) bumpReview();
    res.json({ data: saved });
  } catch (err) {
    next(err);
  }
});

router.get(REVIEW_LIVE.EVENTS, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), (req, res, next) => {
  reviewEvents(req, res).catch(next);
});
router.get(REVIEW_LIVE.STATE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (_req, res, next) => {
  try {
    res.json({ data: { version: await reviewVersion() } });
  } catch (err) {
    next(err);
  }
});

// ---- Failed + Rejected, many at once (2026-11-04) -------------------------------------------------------------------

/** { uploadIds: [1..50], remark? (required for dismiss / reopen) }: every bad field reported at once. */
const bulkBody = (body: unknown, remarkRequired: boolean): { ids: string[]; remark: string } => {
  const problems: Problem[] = [];
  const r = bodyReader(problems);
  const b = r.object(body, 'body') ?? {};
  const raw = b[FAILED_ACTIONS.BODY_IDS];
  const ids = Array.isArray(raw) ? [...new Set(raw.map((v) => r.id(v, FAILED_ACTIONS.BODY_IDS)).filter((v): v is string => !!v))] : [];
  if (!ids.length || ids.length > FAILED_ACTIONS.MAX_IDS || !Array.isArray(raw)) {
    problems.push({ field: FAILED_ACTIONS.BODY_IDS, code: ERROR_CODES.FIELD_NOT_ID_LIST, message: errorMessage(ERROR_CODES.FIELD_NOT_ID_LIST, FAILED_ACTIONS.BODY_IDS, FAILED_ACTIONS.MAX_IDS) });
  }
  const remark = r.remark(b[FAILED_ACTIONS.BODY_REMARK], FAILED_ACTIONS.BODY_REMARK, remarkRequired) ?? '';
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  return { ids, remark };
};
const who = (req: Request) => ({ id: req.auth!.user.id, email: req.auth!.user.email });

/** POST /po-review/bulk-retry { uploadIds }: failed POs from the step they failed at, one at a time after the answer. Editor. */
router.post(FAILED_ACTIONS.ROUTES.RETRY, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const { ids } = bulkBody(req.body, false);
    res.json({ data: await retryFailed(ids, who(req)) });
  } catch (err) {
    next(err);
  }
});

/** POST /po-review/bulk-reread { uploadIds }: POs in review / failed rebuilt from their stored OCR output (no OCR cost). Editor. */
router.post(FAILED_ACTIONS.ROUTES.REREAD, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const { ids } = bulkBody(req.body, false);
    res.json({ data: await rereadUploads(ids, who(req)) });
  } catch (err) {
    next(err);
  }
});

/** POST /po-review/bulk-dismiss { uploadIds, remark }: failed POs off the Failed list (kept, with who / why). Editor. */
router.post(FAILED_ACTIONS.ROUTES.DISMISS, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const { ids, remark } = bulkBody(req.body, true);
    res.json({ data: await dismissFailed(ids, remark, who(req)) });
  } catch (err) {
    next(err);
  }
});

/** POST /po-review/bulk-reopen { uploadIds, remark }: rejected POs back to In Review, each like Reopen. Editor. */
router.post(FAILED_ACTIONS.ROUTES.REOPEN, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const { ids, remark } = bulkBody(req.body, true);
    res.json({ data: await reopenMany(ids, remark, who(req)) });
  } catch (err) {
    next(err);
  }
});

// ---- POs punched in Uniware outside POST_FG (2026-11-25, constants/uniware-outside.ts; before /:uploadId) ----------
/** GET /po-review/uniware-outside: POs with a finding per tab, the last check, the button. Viewer. */
router.get(UNIWARE_OUTSIDE.ROUTES.STATUS, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (_req, res, next) => {
  try {
    res.json({ data: await outsideStatus() });
  } catch (err) {
    next(err);
  }
});
/** POST /po-review/uniware-outside/check: read Uniware now (one click per 30 min for the whole team). Editor. 202. */
router.post(UNIWARE_OUTSIDE.ROUTES.CHECK, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    res.status(202).json({ data: await checkNow(req.auth!.user.email) });
  } catch (err) {
    next(err);
  }
});
/** POST /po-review/uniware-outside/precheck { uploadIds }: Uniware read up to now + these POs' findings (warn before an action). Viewer. */
router.post(UNIWARE_OUTSIDE.ROUTES.PRECHECK, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    res.json({ data: await precheckOutside(req.body) });
  } catch (err) {
    next(err);
  }
});
/** POST /po-review/uniware-outside/ack { ids, action, remark? }: went ahead anyway (recorded). Viewer. */
router.post(UNIWARE_OUTSIDE.ROUTES.ACK, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    res.json({ data: await ackOutside(req.body, who(req)) });
  } catch (err) {
    next(err);
  }
});
/** POST /po-review/uniware-outside/bulk-resolve { ids, action, remark }: many findings, one by one. Editor. */
router.post(UNIWARE_OUTSIDE.ROUTES.BULK_RESOLVE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    res.json({ data: await bulkResolveOutside(req.body, who(req)) });
  } catch (err) {
    next(err);
  }
});
/** GET /po-review/uniware-outside/:id/live: this order in Uniware now (one read; cancelled / gone closes it). Viewer. */
router.get(UNIWARE_OUTSIDE.ROUTES.LIVE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    res.json({ data: await liveOutside(String(req.params.id)) });
  } catch (err) {
    next(err);
  }
});
/** POST /po-review/uniware-outside/:id/resolve { action, remark }: reject / use_code / acknowledge / dismiss. Editor. */
router.post(UNIWARE_OUTSIDE.ROUTES.RESOLVE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    res.json({ data: await resolveOutside(String(req.params.id), req.body, who(req)) });
  } catch (err) {
    next(err);
  }
});

router.get('/:uploadId', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    const { uploadId } = req.params;
    if (!UPLOAD_ID_PATTERN.test(uploadId)) throw appError(ERROR_CODES.UPLOAD_NOT_FOUND, uploadId);
    // the CSV link only for editors, and only when unlocked (2026-12-01, audit K1: getPoReview)
    const editor = allows(await resolveAccess(req.auth!.user.id, req.auth!.roles, PAGE.PO_REVIEW), ACCESS_LEVEL.EDITOR);
    res.json({ data: await getPoReview(uploadId, { csvLink: editor }) });
  } catch (err) {
    next(err);
  }
});

router.get('/:uploadId/file', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    const file = await getPoFile(uploadIdOf(req));
    res.setHeader('Content-Type', file.contentType);
    if (file.length !== undefined) res.setHeader('Content-Length', String(file.length));
    res.setHeader('Content-Disposition', `inline; filename="${file.name.replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    file.body.on('error', next);
    file.body.pipe(res);
  } catch (err) {
    next(err);
  }
});

// ---- Resubmit / reject ---------------------------------------------------------------------------------------------

const B = PO_REVIEW_BODY;

/** Field checks on a JSON body; `problems` collects every bad field, so the reviewer sees them all at once. */
export const bodyReader = (problems: Problem[]) => {
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...args: unknown[]) =>
    problems.push({ field, code, message: (errorMessage as (c: string, ...a: unknown[]) => string)(ERROR_CODES[code], ...args) });
  const id = (v: unknown, field: string): string | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    if ((typeof v === 'string' || typeof v === 'number') && /^\d+$/.test(String(v))) return String(v);
    bad(field, 'FIELD_NOT_TEXT', field);
    return undefined;
  };
  const remark = (v: unknown, field: string, required: boolean): string | undefined => {
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
      if (required) bad(field, 'FIELD_REQUIRED', field);
      return undefined;
    }
    if (typeof v !== 'string') return bad(field, 'FIELD_NOT_TEXT', field), undefined;
    if (v.trim().length > PO_REVIEW_REMARK_MAX) return bad(field, 'FIELD_TOO_LONG', field, PO_REVIEW_REMARK_MAX), undefined;
    return v.trim();
  };
  const amount = (v: unknown, field: string): number | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    if (!Number.isFinite(n) || n < 0) return bad(field, 'FIELD_NOT_NUMBER', field), undefined;
    return n;
  };
  const list = (v: unknown, field: string): unknown[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) return bad(field, 'FIELD_NOT_LIST', field), [];
    return v;
  };
  const object = (v: unknown, field: string): Record<string, unknown> | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'object' || Array.isArray(v)) return bad(field, 'FIELD_NOT_OBJECT', field), undefined;
    return v as Record<string, unknown>;
  };
  return { bad, id, remark, amount, list, object };
};

const parseResubmit = (body: unknown): ResubmitBody => {
  const problems: Problem[] = [];
  const r = bodyReader(problems);
  const b = r.object(body, 'body') ?? {};
  const location = r.object(b[B.LOCATION], B.LOCATION);
  const locationId = location ? r.id(location.detailsChannelId, B.DETAILS_CHANNEL_ID) : undefined;

  const lines = r.list(b[B.LINES], B.LINES).map((raw, i): LineCorrection | undefined => {
    const f = (name: string) => `${B.LINES}[${i}].${name}`;
    const l = r.object(raw, `${B.LINES}[${i}]`);
    if (!l) return undefined;
    const lineNo = l[B.LINE_NO];
    if (lineNo === undefined || lineNo === null || lineNo === '') return r.bad(f(B.LINE_NO), 'FIELD_REQUIRED', f(B.LINE_NO)), undefined;
    const pep = l[B.PEP_CODE];
    if (pep !== undefined && (typeof pep !== 'string' || !pep.trim())) r.bad(f(B.PEP_CODE), 'FIELD_NOT_TEXT', f(B.PEP_CODE));
    // price check (2026-10-30): ours | channel per mismatch, update master = true / false
    const choice = (key: string): PriceChoice | undefined => {
      const v = l[key];
      if (v === undefined || v === null || v === '') return undefined;
      if (!(CHOICES as unknown[]).includes(v)) return r.bad(f(key), 'FIELD_NOT_ONE_OF', f(key), CHOICES.join(', ')), undefined;
      return v as PriceChoice;
    };
    const update = l[B.UPDATE_MASTER];
    if (update !== undefined && typeof update !== 'boolean') r.bad(f(B.UPDATE_MASTER), 'FIELD_NOT_BOOLEAN', f(B.UPDATE_MASTER));
    return {
      lineNo: String(lineNo),
      pepCode: typeof pep === 'string' && pep.trim() ? pep.trim() : undefined,
      qty: r.amount(l[B.QTY], f(B.QTY)),
      mrp: r.amount(l[B.MRP], f(B.MRP)),
      rate: r.amount(l[B.RATE], f(B.RATE)),
      priceFrom: choice(B.PRICE_FROM),
      mrpFrom: choice(B.MRP_FROM),
      updateMaster: update === true || undefined,
    };
  });

  const accept = r.list(b[B.ACCEPT], B.ACCEPT).map((raw, i) => {
    const a = r.object(raw, `${B.ACCEPT}[${i}]`);
    if (!a) return undefined;
    const issueId = r.id(a[B.ISSUE_ID], `${B.ACCEPT}[${i}].${B.ISSUE_ID}`);
    if (!issueId) return r.bad(`${B.ACCEPT}[${i}].${B.ISSUE_ID}`, 'FIELD_REQUIRED', `${B.ACCEPT}[${i}].${B.ISSUE_ID}`), undefined;
    return { issueId, remark: r.remark(a[B.REMARK], `${B.ACCEPT}[${i}].${B.REMARK}`, false) };
  });
  const remark = r.remark(b[B.REMARK], B.REMARK, false);
  // facility selection (2026-12-24): { code, reason, note?, updateMaster? }
  const fb = r.object(b[B.FACILITY], B.FACILITY);
  let facility: ResubmitBody['facility'];
  if (fb) {
    const code = typeof fb.code === 'string' ? fb.code.trim() : '';
    if (!code) r.bad(`${B.FACILITY}.code`, 'FIELD_REQUIRED', `${B.FACILITY}.code`);
    const reason = typeof fb.reason === 'string' ? fb.reason : undefined;
    const note = r.remark(fb.note, `${B.FACILITY}.note`, false);
    if (fb.updateMaster !== undefined && typeof fb.updateMaster !== 'boolean') r.bad(`${B.FACILITY}.updateMaster`, 'FIELD_NOT_BOOLEAN', `${B.FACILITY}.updateMaster`);
    facility = { code, reason, note, updateMaster: fb.updateMaster === true || undefined };
  }
  const acceptTotal = b[B.ACCEPT_TOTAL];
  if (acceptTotal !== undefined && typeof acceptTotal !== 'boolean') r.bad(B.ACCEPT_TOTAL, 'FIELD_NOT_BOOLEAN', B.ACCEPT_TOTAL);

  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  return {
    acceptTotal: acceptTotal === true || undefined,
    locationId,
    facility,
    lines: lines.filter((l): l is LineCorrection => !!l),
    accept: accept.filter((a): a is { issueId: string; remark: string | undefined } => !!a),
    remark,
  };
};

const uploadIdOf = (req: Request): string => {
  const { uploadId } = req.params;
  if (!UPLOAD_ID_PATTERN.test(uploadId)) throw appError(ERROR_CODES.UPLOAD_NOT_FOUND, uploadId);
  return uploadId;
};

/**
 * POST /po-review/:uploadId/facility { facilityCode, reason, note?, updateMaster? }: a processed PO ships from another
 * warehouse (CSV never downloaded / not in Uniware; channel switch on). updateMaster: Operations Manager / admin / developer.
 */
router.post(FACILITY_PICK.ROUTE_EDIT, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const uploadId = uploadIdOf(req);
    const problems: Problem[] = [];
    const r = bodyReader(problems);
    const b = r.object(req.body, 'body') ?? {};
    const facilityCode = typeof b.facilityCode === 'string' ? b.facilityCode.trim() : '';
    if (!facilityCode) r.bad('facilityCode', 'FIELD_REQUIRED', 'facilityCode');
    if (typeof b.reason !== 'string' || !b.reason) r.bad('reason', 'FIELD_REQUIRED', 'reason');
    const note = r.remark(b.note, 'note', false);
    if (b.updateMaster !== undefined && typeof b.updateMaster !== 'boolean') r.bad('updateMaster', 'FIELD_NOT_BOOLEAN', 'updateMaster');
    if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
    const by = { id: req.auth!.user.id, email: req.auth!.user.email, roles: req.auth!.roles };
    res.json({ data: await editProcessedFacility(uploadId, { facilityCode, reason: b.reason as string, note, updateMaster: b.updateMaster === true }, by) });
  } catch (err) {
    next(err);
  }
});

/** GET /po-review/:uploadId/panel: the Processed PO side panel (saved PO, lines, Uniware state, Edit facility, one timeline). */
router.get('/:uploadId/panel', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    res.json({ data: await poPanel(uploadIdOf(req), req.auth!.roles) });
  } catch (err) {
    next(err);
  }
});

router.post('/:uploadId/submit', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const uploadId = uploadIdOf(req);
    // Only the values with an error, unless the person's role has "PO Review: edit all fields" (2026-10-22).
    const editAll = await hasCapability(req.auth!.user.id, req.auth!.roles, CAPABILITY.PO_REVIEW_EDIT_ALL);
    res.json({ data: await submitForApproval(uploadId, parseResubmit(req.body), { id: req.auth!.user.id, email: req.auth!.user.email }, editAll) });
  } catch (err) {
    next(err);
  }
});

router.post('/:uploadId/reject', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const uploadId = uploadIdOf(req);
    const problems: Problem[] = [];
    const remark = bodyReader(problems).remark((req.body as Record<string, unknown> | undefined)?.[B.REMARK], B.REMARK, true);
    if (problems.length || !remark) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
    res.json({ data: await rejectPo(uploadId, remark, { id: req.auth!.user.id, email: req.auth!.user.email }) });
  } catch (err) {
    next(err);
  }
});

// ---- Rejected POs: why, and reopen (2026-11-03, user) ---------------------------------------------------------------

/** GET /po-review/:uploadId/rejection: why it was rejected (who / where / reason), the errors rejected with it, what the
 *  reviewer had changed (approver rejections) and every earlier reopen. Viewer. */
router.get('/:uploadId/rejection', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    res.json({ data: await getRejection(uploadIdOf(req)) });
  } catch (err) {
    next(err);
  }
});

/** POST /po-review/:uploadId/reopen { remark }: a rejected PO back to In Review (checks again against today's masters +
 *  one issue to accept), to be fixed and submitted for approval again. Editor; any number of times. */
router.post('/:uploadId/reopen', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const uploadId = uploadIdOf(req);
    const problems: Problem[] = [];
    const remark = bodyReader(problems).remark((req.body as Record<string, unknown> | undefined)?.[B.REMARK], B.REMARK, true);
    if (problems.length || !remark) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
    res.json({ data: await reopenRejected(uploadId, remark, { id: req.auth!.user.id, email: req.auth!.user.email }) });
  } catch (err) {
    next(err);
  }
});

// ---- Re-punch a processed PO's sale order (2026-11-03, user) --------------------------------------------------------

// re-punch v2 step 1 (2026-12-23): the PRD's reasons; a remark is required for every request
const REASONS = soReasonsFor(SO_ACTION.REPUNCH).map((r) => r.value) as string[];
const CANCEL_REASONS = soReasonsFor(SO_ACTION.CANCEL).map((r) => r.value) as string[];
const remarkRequired = (problems: Problem[], field: string) =>
  problems.push({ field, code: ERROR_CODES.SO_REMARK_REQUIRED, message: errorMessage(ERROR_CODES.SO_REMARK_REQUIRED) });
const RB = REPUNCH_BODY;

/** { reason, note?, location?: { detailsChannelId }, facility?: { code } (ship from, 2026-12-28), lines?: [{ lineNo, pepCode?, qty?, rate?, mrp? }], removeLines?: [lineNo],
 *  accept?: [{ type, lineNo?, field?, remark }] }; every bad field reported at once. */
const parseRepunch = (body: unknown): RepunchBody => {
  const problems: Problem[] = [];
  const r = bodyReader(problems);
  const b = r.object(body, 'body') ?? {};
  const reason = b[RB.REASON];
  if (reason === undefined || reason === null || reason === '') r.bad(RB.REASON, 'FIELD_REQUIRED', RB.REASON);
  else if (!REASONS.includes(reason as string)) r.bad(RB.REASON, 'FIELD_NOT_ONE_OF', RB.REASON, REASONS.join(', '));
  const note = r.remark(b[RB.NOTE], RB.NOTE, false);
  if (!note) remarkRequired(problems, RB.NOTE);
  const location = r.object(b[B.LOCATION], B.LOCATION);
  const locationId = location ? r.id(location.detailsChannelId, B.DETAILS_CHANNEL_ID) : undefined;
  const text = (v: unknown, field: string): string | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string' && typeof v !== 'number') return r.bad(field, 'FIELD_NOT_TEXT', field), undefined;
    return String(v).trim() || undefined;
  };
  const facility = r.object(b[RB.FACILITY], RB.FACILITY);
  const facilityCode = facility ? text(facility[RB.FACILITY_CODE], `${RB.FACILITY}.${RB.FACILITY_CODE}`) : undefined;
  if (facility && !facilityCode) r.bad(`${RB.FACILITY}.${RB.FACILITY_CODE}`, 'FIELD_REQUIRED', `${RB.FACILITY}.${RB.FACILITY_CODE}`);
  const uniwareChannel = text(b[RB.UNIWARE_CHANNEL], RB.UNIWARE_CHANNEL);
  if (uniwareChannel && !/^[\w .-]{1,100}$/.test(uniwareChannel)) r.bad(RB.UNIWARE_CHANNEL, 'FIELD_NOT_TEXT', RB.UNIWARE_CHANNEL);
  const lines = r.list(b[B.LINES], B.LINES).flatMap((raw, i) => {
    const f = (name: string) => `${B.LINES}[${i}].${name}`;
    const l = r.object(raw, `${B.LINES}[${i}]`);
    if (!l) return [];
    const lineNo = text(l[B.LINE_NO], f(B.LINE_NO));
    if (!lineNo) return r.bad(f(B.LINE_NO), 'FIELD_REQUIRED', f(B.LINE_NO)), [];
    const qty = r.amount(l[B.QTY], f(B.QTY));
    if (qty !== undefined && (!Number.isInteger(qty) || qty <= 0)) r.bad(f(B.QTY), 'FIELD_NOT_NUMBER', f(B.QTY));
    return [{ lineNo, pepCode: text(l[B.PEP_CODE], f(B.PEP_CODE)), qty, rate: r.amount(l[B.RATE], f(B.RATE)), mrp: r.amount(l[B.MRP], f(B.MRP)) }];
  });
  const removeLines = r.list(b[RB.REMOVE_LINES], RB.REMOVE_LINES).flatMap((v, i) => {
    const no = text(v, `${RB.REMOVE_LINES}[${i}]`);
    return no ? [no] : [];
  });
  const accept = r.list(b[RB.ACCEPT], RB.ACCEPT).flatMap((raw, i) => {
    const f = (name: string) => `${RB.ACCEPT}[${i}].${name}`;
    const a = r.object(raw, `${RB.ACCEPT}[${i}]`);
    if (!a) return [];
    const type = text(a[RB.TYPE], f(RB.TYPE));
    if (!type) r.bad(f(RB.TYPE), 'FIELD_REQUIRED', f(RB.TYPE));
    const remark = r.remark(a[B.REMARK], f(B.REMARK), true);
    return type && remark ? [{ type, lineNo: text(a[B.LINE_NO], f(B.LINE_NO)) ?? null, field: text(a[RB.FIELD], f(RB.FIELD)) ?? null, remark }] : [];
  });
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  return { reason: reason as SoReason, note: note ?? '', locationId, facilityCode, uniwareChannel, lines, removeLines, accept };
};

/** GET /po-review/:uploadId/repunch: the sale order as it is now, the next code, why it may not be re-punched, history. */
router.get('/:uploadId/repunch', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    res.json({ data: await getRepunch(uploadIdOf(req)) });
  } catch (err) {
    next(err);
  }
});

/** POST /po-review/:uploadId/repunch/check: what the edits give (lines, totals, issues); nothing saved. Editor. */
router.post('/:uploadId/repunch/check', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    res.json({ data: await checkRepunch(uploadIdOf(req), parseRepunch(req.body)) });
  } catch (err) {
    next(err);
  }
});

/** POST /po-review/:uploadId/repunch: ask for the re-punch -> Approvals (kind repunch). Editor. */
router.post('/:uploadId/repunch', requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const s = await getSoSettings();
    assertSoActionOn(s, SO_ACTION.REPUNCH);
    const by = { id: req.auth!.user.id, email: req.auth!.user.email };
    const body = parseRepunch(req.body);
    const asked = await requestRepunch(uploadIdOf(req), body, by);
    // approval switched off + the person may decide every part = approved in the same step (others still wait in Approvals)
    const who = deciderOf(req);
    if (!soApprovalNeeded(s, SO_ACTION.REPUNCH) && (await decidesAll(asked.approval, who))) {
      const done = await decideSo(asked.submissionId, who, SO_SETTINGS.AUTO_REMARK);
      return res.json({ data: { ...asked, status: done.status, saleOrderCode: done.saleOrderCode ?? null, waitingFor: done.waitingFor, direct: true } });
    }
    res.json({ data: { ...asked, waitingFor: pendingParts(asked.approval) } });
  } catch (err) {
    next(err);
  }
});

// ---- Cancel a processed PO's sale order (2026-12-16, constants/so-actions.ts) ---------------------------------------------

/** POST /po-review/:uploadId/cancel { status, note? }: ask to cancel the sale order -> Approvals (kind cancel). Editor. */
router.post(SO_CANCEL.ROUTE_CANCEL, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const problems: Problem[] = [];
    const r = bodyReader(problems);
    const b = r.object(req.body, 'body') ?? {};
    const status = b[SO_CANCEL_BODY.STATUS];
    if (typeof status !== 'string' || !status.trim()) r.bad(SO_CANCEL_BODY.STATUS, 'FIELD_REQUIRED', SO_CANCEL_BODY.STATUS);
    const reason = b[SO_CANCEL_BODY.REASON];
    if (reason === undefined || reason === null || reason === '') r.bad(SO_CANCEL_BODY.REASON, 'FIELD_REQUIRED', SO_CANCEL_BODY.REASON);
    else if (!CANCEL_REASONS.includes(reason as string)) r.bad(SO_CANCEL_BODY.REASON, 'FIELD_NOT_ONE_OF', SO_CANCEL_BODY.REASON, CANCEL_REASONS.join(', '));
    const note = r.remark(b[SO_CANCEL_BODY.NOTE], SO_CANCEL_BODY.NOTE, false);
    if (!note) remarkRequired(problems, SO_CANCEL_BODY.NOTE);
    if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
    const s = await getSoSettings();
    assertSoActionOn(s, SO_ACTION.CANCEL);
    const by = { id: req.auth!.user.id, email: req.auth!.user.email };
    const asked = await requestCancel(uploadIdOf(req), { status: String(status).trim(), reason: reason as SoReason, note: note ?? '' }, by);
    const who = deciderOf(req);
    if (!soApprovalNeeded(s, SO_ACTION.CANCEL) && (await decidesAll(asked.approval, who))) {
      const done = await decideSo(asked.submissionId, who, SO_SETTINGS.AUTO_REMARK);
      return res.json({ data: { ...asked, status: done.status, saleOrderCode: done.saleOrderCode ?? null, waitingFor: done.waitingFor, direct: true } });
    }
    res.json({ data: { ...asked, waitingFor: pendingParts(asked.approval) } });
  } catch (err) {
    next(err);
  }
});

/** POST /po-review/so-cancels/:id/cancelled-by-hand: the old code was cancelled in Uniware by hand. COPT / admin / developer. */
router.post(SO_CANCEL.ROUTE_HAND_DONE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    if (!canDecideSoAction(req.auth)) throw appError(ERROR_CODES.NOT_COPT_APPROVER);
    const { id } = req.params;
    if (!/^\d{1,18}$/.test(id)) throw appError(ERROR_CODES.SO_CANCEL_NOT_FOUND, id);
    res.json({ data: await cancelledByHand(id, { id: req.auth!.user.id, email: req.auth!.user.email }) });
  } catch (err) {
    next(err);
  }
});

// ---- Re-check after a master fix (2026-10-22, REVIEW_RECHECK) ------------------------------------------------------

/** POST /po-review/recheck: re-check every PO in review now (the timer does it every RECHECK_MINUTES too). Editor. */
router.post(REVIEW_RECHECK.ROUTE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (_req, res, next) => {
  try {
    res.json({ data: await recheckInReview({ trigger: REVIEW_RECHECK.TRIGGER.BUTTON }) });
  } catch (err) {
    next(err);
  }
});

// ---- Uniware hand-off (2026-10-19): download the sale order CSV, then mark it uploaded into Uniware ----------------

const actorOf = (req: Request) => ({ id: req.auth!.user.id, email: req.auth!.user.email });

/** uploadIds from the body: digits only, at most MAX_IDS, each once. */
const idsOf = (body: unknown): string[] => {
  const v = (body as Record<string, unknown> | undefined)?.[UNIWARE_HANDOFF.BODY_IDS];
  const ids = Array.isArray(v) ? [...new Set(v.map(String).filter((x) => UPLOAD_ID_PATTERN.test(x)))] : [];
  if (!ids.length || ids.length > UNIWARE_HANDOFF.MAX_IDS) throw appError(ERROR_CODES.UPLOAD_IDS_REQUIRED);
  return ids;
};

const sendCsv = (res: Response, file: { fileName: string; text: string }) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file.fileName.replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(file.text);
};

/** One PO's sale order CSV as a download (records the first download). Editor: downloading moves the PO on. */
router.get(UNIWARE_HANDOFF.CSV_ONE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    sendCsv(res, await downloadOne(uploadIdOf(req), actorOf(req)));
  } catch (err) {
    next(err);
  }
});

/** Several POs as ONE combined CSV ({ uploadIds }); records each first download. */
router.post(UNIWARE_HANDOFF.CSV_MANY, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    sendCsv(res, await downloadCombined(idsOf(req.body), actorOf(req)));
  } catch (err) {
    next(err);
  }
});

// ---- In Review line items (2026-11-03): each line as read + its open issues, for the In Review download ------------

/** POST /po-review/review-line-items { uploadIds } (POs in review, at most LINE_ITEMS.MAX_IDS). Read-only: viewer. */
router.post(LINE_ITEMS.REVIEW_ROUTE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    const v = (req.body as Record<string, unknown> | undefined)?.[UNIWARE_HANDOFF.BODY_IDS];
    const ids = Array.isArray(v) ? [...new Set(v.map(String).filter((x) => UPLOAD_ID_PATTERN.test(x)))] : [];
    res.json({ data: await reviewLineItems(ids) });
  } catch (err) {
    next(err);
  }
});

// ---- Line items download (2026-10-26): every line of the ticked processed POs, the screen saves CSV / Excel --------

/** POST /po-review/line-items { uploadIds } (at most LINE_ITEMS.MAX_IDS). Read-only, so viewer is enough. */
router.post(LINE_ITEMS.ROUTE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    const v = (req.body as Record<string, unknown> | undefined)?.[UNIWARE_HANDOFF.BODY_IDS];
    const ids = Array.isArray(v) ? [...new Set(v.map(String).filter((x) => UPLOAD_ID_PATTERN.test(x)))] : [];
    res.json({ data: await lineItems(ids) });
  } catch (err) {
    next(err);
  }
});

/** Mark uploaded into Uniware ({ uploadIds, undo? }); only downloaded POs; then they show in PO Overview. */
router.post(UNIWARE_HANDOFF.MARK_UPLOADED, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    const undo = (req.body as Record<string, unknown> | undefined)?.[UNIWARE_HANDOFF.BODY_UNDO] === true;
    res.json({ data: await markUploaded(idsOf(req.body), actorOf(req), undo) });
  } catch (err) {
    next(err);
  }
});

// ---- Create in Uniware (2026-11-09, constants/uniware-create.ts): the one write to Uniware, OFF unless switched on ----

/** uploadIds from the body for Create in Uniware: digits only, each once (the service checks the count). */
const createIdsOf = (body: unknown): string[] => {
  const v = (body as Record<string, unknown> | undefined)?.[UNIWARE_CREATE.BODY_IDS];
  return Array.isArray(v) ? [...new Set(v.map(String).filter((x) => UPLOAD_ID_PATTERN.test(x)))] : [];
};

/** POST /po-review/uniware-create { uploadIds }: queue the ticked, verified POs (editor, like the CSV download). */
router.post(UNIWARE_CREATE.ROUTE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    res.status(202).json({ data: await queueCreates(createIdsOf(req.body), actorOf(req)) });
  } catch (err) {
    next(err);
  }
});

/** POST /po-review/uniware-create/preview { uploadIds }: what Create would send, per PO; nothing sent or written (editor). */
router.post(UNIWARE_CREATE.PREVIEW_ROUTE, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR), async (req, res, next) => {
  try {
    res.json({ data: await previewCreates(createIdsOf(req.body)) });
  } catch (err) {
    next(err);
  }
});

/** POST /po-review/uniware-create/states { uploadIds }: the latest create request of each + whether it is switched on. */
router.post(`${UNIWARE_CREATE.ROUTE}/states`, requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER), async (req, res, next) => {
  try {
    res.json({ data: await createStates(createIdsOf(req.body).slice(0, UNIWARE_HANDOFF.MAX_IDS)) });
  } catch (err) {
    next(err);
  }
});

export default router;
