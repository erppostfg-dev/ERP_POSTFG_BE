import { NextFunction, Request, Response, Router } from 'express';
import {
  LONG_JOB_KIND,
  ACCESS_LEVEL, CAPABILITY, DAY_PATTERN, ERROR_CODES, errorMessage, PAGE, REPUNCH_COOLDOWN_DAYS, REPUNCH_ENGINE, REPUNCH_LOOKUP, REPUNCH_RAPID_COOLDOWN_CHOICES, REPUNCH_RUN_KIND,
  D2C_REPUNCH_ROUTES as R, REPUNCH_FILTER_KEYS, REPUNCH_GRAINS, REPUNCH_LIMITS as L, REPUNCH_QUERY as Q, REPUNCH_SORTS,
  type RepunchFilterKey, type RepunchGrain,
} from '../constants';
import { allows, hasCapability, resolveAccess } from '../modules/auth/access.service';
import { requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { env } from '../config/env';
import { repunchExplorer, repunchMeta, repunchOrder, repunchSummary, type RepunchFilters } from '../modules/d2c-repunch/analytics';
import { getLongJob, startLongJob } from '../modules/long-jobs/long-jobs';
import { cleanCodes, engineConfig, enqueueRun, getRun, listRuns, preflight, stopRun } from '../modules/d2c-repunch/engine';
import { bulkLookup } from '../modules/d2c-repunch/lookup';
import { fillSharedDate, parsePairs } from '../modules/d2c-repunch/paste';
import { parseCutoff } from '../modules/d2c-repunch/rules';
import { issueTicket, TicketError, verifyTicket } from '../modules/d2c-repunch/ticket';
import { repunchUc, repunchUcConfigured } from '../modules/d2c-repunch/uc-client';
import { appError } from '../utils/AppError';

/*
 * D2C Repunching read pages (2026-12-17), read only, on our copies (d2c_repunch_*).
 *   GET /d2c-repunch/meta       dropdown values, date span, night copy state        (viewer of Analytics or Explorer)
 *   GET /d2c-repunch/summary?from&to&grain=day|week|month&<filters>   everything the Analytics tabs draw (viewer of Analytics)
 *   GET /d2c-repunch/explorer?from&to&<filters>&search&page&size&sort&desc   one page of repunch rows (viewer of Explorer)
 *   GET /d2c-repunch/order/:code   one display order code: repunches, shipments, sheet + console history (viewer of Explorer)
 * Engine (2026-12-17):
 *   GET  /engine/config            reasons, cooldown, routes, login set?, create switch, firewall pause (viewer of Engine or Runs)
 *   POST /engine/preflight         { pairs, listDate?, reason } -> per-code verdicts + a ticket for the codes that would be
 *                                  punched (editor of Engine). Reads Uniware, writes nothing.
 *   POST /engine/run               same body + ticket -> queued run (editor of Engine). 409 D2C_REPUNCH_CREATE_OFF while the
 *                                  create switch is off; the ticket must cover exactly this list, reason, dates and person.
 *   GET  /engine/runs, /engine/runs/:runId    runs + one run's per-code log (viewer of Runs or Engine)
 *   POST /engine/runs/:runId/stop  stops before the next code (editor of Engine or Runs)
 * Rapid (2026-12-17, his Rapid tab): POST /rapid/preflight + /rapid/run, same checks and ticket, but ONE required
 * listDate for the whole paste (a line's own date is ignored) and cooldownDays one of 0 | 1 | 3 | 7 (0 = only "repunched
 * recently" is dropped; delivered / refunded / newer-order / suffix / channel guards stay). Needs editor of Rapid AND the
 * special permission d2c-repunch:rapid (admin / developer always). The cooldown is signed into the ticket.
 * Filters (repeat for several; '(none)' = empty): channel, reason, courier, status, requester, state, suffix, source,
 * origin, origStatus.
 */

const router = Router();
const analytics = [requireAuth, requirePage(PAGE.D2C_REPUNCH_ANALYTICS, ACCESS_LEVEL.VIEWER)];
const explorer = [requireAuth, requirePage(PAGE.D2C_REPUNCH_EXPLORER, ACCESS_LEVEL.VIEWER)];
type Problem = { field: string; code: string; message: string };

const text = (req: Request, name: string): string | undefined => {
  const v = req.query[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.trim() ? s.trim() : undefined;
};
const list = (req: Request, name: string): string[] => {
  const v = req.query[name];
  const all = (Array.isArray(v) ? v : v === undefined ? [] : [v]).filter((x): x is string => typeof x === 'string');
  return [...new Set(all.map((x) => x.trim()).filter(Boolean))].sort();
};
const fail = (problems: Problem[]) => appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
const problem = (field: string, code: keyof typeof ERROR_CODES, ...args: (string | number)[]): Problem =>
  ({ field, code, message: errorMessage(ERROR_CODES[code], ...(args as [string])) });

const parseFilters = (req: Request, problems: Problem[]): RepunchFilters => {
  const day = (name: string) => {
    const v = text(req, name);
    if (v !== undefined && (!DAY_PATTERN.test(v) || Number.isNaN(Date.parse(v)))) { problems.push(problem(name, 'FIELD_NOT_DAY', name)); return undefined; }
    return v;
  };
  const from = day(Q.FROM);
  const to = day(Q.TO);
  if (from && to && from > to) problems.push(problem(Q.FROM, 'FIELD_RANGE_REVERSED', Q.FROM, Q.TO));
  const values: Partial<Record<RepunchFilterKey, string[]>> = {};
  for (const key of REPUNCH_FILTER_KEYS) {
    const vals = list(req, key).map((v) => v.slice(0, 200));
    if (key === 'suffix' && vals.some((v) => !['0', '1', '2', '(none)'].includes(v))) problems.push(problem(key, 'FIELD_NOT_ONE_OF', key, '0, 1, 2, (none)'));
    if (vals.length) values[key] = vals;
  }
  return { from, to, values };
};

router.get(R.META, requireAuth, async (req, res, next) => {
  try {
    // Either page is enough (the dropdowns serve both).
    if (!req.auth) throw appError(ERROR_CODES.UNAUTHENTICATED);
    const { id } = req.auth.user;
    const levels = await Promise.all([PAGE.D2C_REPUNCH_ANALYTICS, PAGE.D2C_REPUNCH_EXPLORER].map((pg) => resolveAccess(id, req.auth?.roles ?? [], pg)));
    if (!levels.some((l) => allows(l, ACCESS_LEVEL.VIEWER))) {
      throw appError(ERROR_CODES.FORBIDDEN_PAGE, PAGE.D2C_REPUNCH_ANALYTICS, ACCESS_LEVEL.VIEWER, levels[0]).withDetails({ page: PAGE.D2C_REPUNCH_ANALYTICS, needed: ACCESS_LEVEL.VIEWER, have: levels[0] });
    }
    res.json({ data: await repunchMeta() });
  } catch (err) {
    next(err);
  }
});

router.get(R.SUMMARY, ...analytics, async (req, res, next) => {
  try {
    const problems: Problem[] = [];
    const f = parseFilters(req, problems);
    const grain = (text(req, Q.GRAIN) ?? 'day') as RepunchGrain;
    if (!REPUNCH_GRAINS.includes(grain)) problems.push(problem(Q.GRAIN, 'FIELD_NOT_ONE_OF', Q.GRAIN, REPUNCH_GRAINS.join(', ')));
    if (problems.length) throw fail(problems);
    res.json({ data: await repunchSummary(f, grain) });
  } catch (err) {
    next(err);
  }
});

router.get(R.EXPLORER, ...explorer, async (req, res, next) => {
  try {
    const problems: Problem[] = [];
    const f = parseFilters(req, problems);
    const int = (name: string, dflt: number, min: number, max: number) => {
      const v = text(req, name);
      if (v === undefined) return dflt;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) { problems.push(problem(name, 'FIELD_NOT_INT_RANGE', name, min, max)); return dflt; }
      return n;
    };
    const page = int(Q.PAGE, 1, 1, 100_000);
    const size = int(Q.SIZE, L.PAGE_SIZE, 1, L.MAX_PAGE_SIZE);
    const sort = text(req, Q.SORT) ?? 'created_at';
    if (!(REPUNCH_SORTS as readonly string[]).includes(sort)) problems.push(problem(Q.SORT, 'FIELD_NOT_ONE_OF', Q.SORT, REPUNCH_SORTS.join(', ')));
    const search = text(req, Q.SEARCH);
    if (search && search.length > L.SEARCH_MAX) problems.push(problem(Q.SEARCH, 'FIELD_TOO_LONG', Q.SEARCH, L.SEARCH_MAX));
    if (problems.length) throw fail(problems);
    res.json({ data: await repunchExplorer(f, { search, page, size, sort, desc: text(req, Q.DESC) !== 'false' }) });
  } catch (err) {
    next(err);
  }
});

router.get(R.ORDER, ...explorer, async (req, res, next) => {
  try {
    const code = String(req.params.code ?? '').trim();
    if (!code || code.length > 80) throw fail([problem('code', 'FIELD_REQUIRED', 'code')]);
    const found = await repunchOrder(code);
    if (!found) throw appError(ERROR_CODES.D2C_REPUNCH_ORDER_NOT_FOUND, code);
    res.json({ data: found });
  } catch (err) {
    next(err);
  }
});

/*
 * POST /lookup (viewer of Explorer & Lookup): { codes: "one per line / comma", live?: false, fillMissing?: true } -> the
 * Order_details fields for every code from the night copy; Uniware only for codes the copy lacks (fillMissing) or for
 * all when live (phone / names / street), within REPUNCH_LOOKUP caps (over = copy only + liveError). Reads only.
 */
router.post(R.LOOKUP, ...explorer, async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as { codes?: unknown; live?: unknown; fillMissing?: unknown };
    const raw: unknown[] = typeof body.codes === 'string' ? body.codes.split(/[\r\n,;\t]+/) : Array.isArray(body.codes) ? body.codes : [];
    const codes = cleanCodes(raw.map((c) => (typeof c === 'string' ? c.trim().split(/\s+/)[0] ?? '' : '')));
    if (!codes.length) throw fail([problem('codes', 'FIELD_REQUIRED', 'codes')]);
    if (codes.length > REPUNCH_LOOKUP.MAX_CODES || codes.some((c) => c.length > 80)) throw fail([problem('codes', 'FIELD_BAD_FORMAT', 'codes', `at most ${REPUNCH_LOOKUP.MAX_CODES} codes of up to 80 characters`)]);
    const live = body.live === true;
    const fillMissing = body.fillMissing !== false;
    res.json({ data: await bulkLookup(codes, { live, fillMissing }, repunchUcConfigured() ? repunchUc() : null) });
  } catch (err) {
    next(err);
  }
});

// ── engine ──────────────────────────────────────────────────────────────────────────────────────────────────────────

type Level = (typeof ACCESS_LEVEL)[keyof typeof ACCESS_LEVEL];
/** Any of these pages at this level (admin / developer pass through resolveAccess too). */
const anyPage = (pages: string[], level: Level) => async (req: Request, _res: Response, next: NextFunction) => {
  try {
    if (!req.auth) throw appError(ERROR_CODES.UNAUTHENTICATED);
    const { id } = req.auth.user;
    const levels = await Promise.all(pages.map((pg) => resolveAccess(id, req.auth?.roles ?? [], pg)));
    if (!levels.some((l) => allows(l, level))) throw appError(ERROR_CODES.FORBIDDEN_PAGE, pages[0], level, levels[0]).withDetails({ page: pages[0], needed: level, have: levels[0] });
    next();
  } catch (err) { next(err); }
};
const engineView = [requireAuth, anyPage([PAGE.D2C_REPUNCH_ENGINE, PAGE.D2C_REPUNCH_RUNS], ACCESS_LEVEL.VIEWER)];
const engineEdit = [requireAuth, requirePage(PAGE.D2C_REPUNCH_ENGINE, ACCESS_LEVEL.EDITOR)];
const stopEdit = [requireAuth, anyPage([PAGE.D2C_REPUNCH_ENGINE, PAGE.D2C_REPUNCH_RUNS], ACCESS_LEVEL.EDITOR)];
const NO_DATE_LINE = /have no date/;

/** The paste + shared date + reason, checked; every code needs a list date (his engine tab's rule). */
const readList = (req: Request, rapid = false) => {
  const body = (req.body ?? {}) as { pairs?: unknown; listDate?: unknown; reason?: unknown; ticket?: unknown; cooldownDays?: unknown };
  const problems: Problem[] = [];
  // Rapid: codes only (first word of each line), every one takes the shared date.
  const raw = typeof body.pairs === 'string' ? body.pairs : '';
  const paste = parsePairs(rapid ? raw.split(/[\r\n]+/).map((l) => l.trim().split(/[\t,;]+|\s+/)[0] ?? '').join('\n') : raw);
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason) problems.push(problem('reason', 'FIELD_REQUIRED', 'reason'));
  else if (reason.length > REPUNCH_ENGINE.REASON_MAX) problems.push(problem('reason', 'FIELD_TOO_LONG', 'reason', REPUNCH_ENGINE.REASON_MAX));
  if (!paste.codes.length) problems.push(problem('pairs', 'FIELD_REQUIRED', 'pairs'));
  else if (paste.codes.length > REPUNCH_ENGINE.MAX_CODES) problems.push({ field: 'pairs', code: 'TOO_MANY', message: `At most ${REPUNCH_ENGINE.MAX_CODES} codes at a time: split the list` });
  let errors = [...paste.errors];
  const rawDate = typeof body.listDate === 'string' ? body.listDate.trim() : '';
  if (rawDate) {
    const shared = parseCutoff(rawDate);
    if (shared === null) problems.push({ field: 'listDate', code: 'BAD_DATE', message: 'Could not read the date: use DD-MM-YYYY or YYYY-MM-DD' });
    else { fillSharedDate(paste, shared); errors = errors.filter((e) => !NO_DATE_LINE.test(e)); }
  }
  const missing = paste.codes.filter((c) => paste.cutoffs.get(c) === null && !paste.badDates.has(c));
  if (missing.length && !problems.some((p) => p.field === 'listDate')) {
    problems.push({ field: 'listDate', code: 'DATE_NEEDED', message: `Every repunch needs the date of the list it came from: ${missing.length} code(s) have none, e.g. ${missing.slice(0, 5).join(', ')}` });
  }
  let cooldownDays: number = REPUNCH_COOLDOWN_DAYS;
  if (rapid) {
    if (!rawDate && !problems.some((p) => p.field === 'listDate')) problems.push(problem('listDate', 'FIELD_REQUIRED', 'listDate'));
    const cd = Number(body.cooldownDays);
    if (!(REPUNCH_RAPID_COOLDOWN_CHOICES as readonly number[]).includes(cd)) problems.push(problem('cooldownDays', 'FIELD_NOT_ONE_OF', 'cooldownDays', REPUNCH_RAPID_COOLDOWN_CHOICES.join(', ')));
    else cooldownDays = cd;
  }
  // The ticket signs the cooldown too (Rapid only): checks at 3 days never authorise a run with none.
  const signed = rapid ? `${reason}|rapid|cd=${cooldownDays}` : reason;
  return { paste, reason, signed, cooldownDays, errors, problems, ticket: typeof body.ticket === 'string' ? body.ticket : '' };
};

/** Editor of the Rapid page AND the special permission (admin / developer pass both). */
const canRapid = async (req: Request): Promise<boolean> => {
  if (!req.auth) return false;
  const { id } = req.auth.user;
  const roles = req.auth.roles;
  return allows(await resolveAccess(id, roles, PAGE.D2C_REPUNCH_RAPID), ACCESS_LEVEL.EDITOR) && (await hasCapability(id, roles, CAPABILITY.D2C_REPUNCH_RAPID));
};
const rapidOnly = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    if (!req.auth) throw appError(ERROR_CODES.UNAUTHENTICATED);
    if (!(await canRapid(req))) throw appError(ERROR_CODES.D2C_REPUNCH_NOT_RAPID);
    next();
  } catch (err) { next(err); }
};
const rapidView = [requireAuth, anyPage([PAGE.D2C_REPUNCH_ENGINE, PAGE.D2C_REPUNCH_RUNS, PAGE.D2C_REPUNCH_RAPID], ACCESS_LEVEL.VIEWER)];

router.get(R.ENGINE_CONFIG, ...rapidView, async (req, res, next) => {
  try { res.json({ data: await engineConfig(await canRapid(req)) }); } catch (err) { next(err); }
});

const doPreflight = (rapid: boolean) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const l = readList(req, rapid);
    if (l.problems.length) throw fail(l.problems);
    if (!repunchUcConfigured()) throw appError(ERROR_CODES.D2C_REPUNCH_NO_LOGIN);
    const email = req.auth?.user.email ?? '';
    // 2026-12-22 (prod: 182 codes ~2 min, cut by the load balancer at 60 s): checks run as a long job; the screen reads
    // GET .../preflight/:jobId for progress and this same result.
    const job = startLongJob(rapid ? LONG_JOB_KIND.D2C_REPUNCH_RAPID_CHECK : LONG_JOB_KIND.D2C_REPUNCH_CHECK, req.auth!.user.id, l.paste.codes.length, async (progress) => {
      const out = await preflight(l.paste.codes, l.cooldownDays, l.paste.cutoffs, progress);
      const cut = new Map([...l.paste.cutoffs].filter(([c]) => out.eligible.includes(c)));
      return { ...out, codes: l.paste.codes.length, cooldownDays: l.cooldownDays, dateErrors: l.errors, ticket: out.eligible.length ? issueTicket(out.eligible, l.signed, cut, email) : null, createEnabled: env.d2cRepunch.createEnabled };
    });
    res.status(202).json({ data: job });
  } catch (err) { next(err); }
};

const doRun = (rapid: boolean) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const l = readList(req, rapid);
    if (l.problems.length) throw fail(l.problems);
    if (!env.d2cRepunch.createEnabled) throw appError(ERROR_CODES.D2C_REPUNCH_CREATE_OFF);
    if (!repunchUcConfigured()) throw appError(ERROR_CODES.D2C_REPUNCH_NO_LOGIN);
    const email = req.auth?.user.email ?? '';
    const cut = new Map([...l.paste.cutoffs]);
    try { verifyTicket(l.ticket, l.paste.codes, l.signed, cut, email); } catch (e) {
      if (e instanceof TicketError) throw appError(ERROR_CODES.D2C_REPUNCH_TICKET, e.message);
      throw e;
    }
    const runId = await enqueueRun({ codes: l.paste.codes, reason: l.reason, requestedBy: email, cooldownDays: l.cooldownDays, cutoffs: cut, kind: rapid ? REPUNCH_RUN_KIND.RAPID : REPUNCH_RUN_KIND.ENGINE });
    res.status(202).json({ data: { runId, queued: l.paste.codes.length } });
  } catch (err) { next(err); }
};

router.post(R.PREFLIGHT, ...engineEdit, doPreflight(false));
router.post(R.RUN, ...engineEdit, doRun(false));
const readCheck = (rapid: boolean) => (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ data: getLongJob(rapid ? LONG_JOB_KIND.D2C_REPUNCH_RAPID_CHECK : LONG_JOB_KIND.D2C_REPUNCH_CHECK, String(req.params.jobId), req.auth!.user.id) });
  } catch (err) { next(err); }
};
router.get(R.PREFLIGHT_JOB, ...engineEdit, readCheck(false));
router.get(R.RAPID_PREFLIGHT_JOB, requireAuth, rapidOnly, readCheck(true));
router.post(R.RAPID_PREFLIGHT, requireAuth, rapidOnly, doPreflight(true));
router.post(R.RAPID_RUN, requireAuth, rapidOnly, doRun(true));

router.get(R.RUNS, ...engineView, async (_req, res, next) => {
  try { res.json({ data: await listRuns() }); } catch (err) { next(err); }
});

router.get(R.RUN_ONE, ...engineView, async (req, res, next) => {
  try {
    const id = String(req.params.runId);
    const run = await getRun(id);
    if (!run) throw appError(ERROR_CODES.D2C_REPUNCH_RUN_NOT_FOUND, id);
    res.json({ data: run });
  } catch (err) { next(err); }
});

router.post(R.RUN_STOP, ...stopEdit, async (req, res, next) => {
  try {
    const id = String(req.params.runId);
    if (!(await getRun(id))) throw appError(ERROR_CODES.D2C_REPUNCH_RUN_NOT_FOUND, id);
    stopRun(id);
    res.json({ data: { stopping: true } });
  } catch (err) { next(err); }
});

export default router;
