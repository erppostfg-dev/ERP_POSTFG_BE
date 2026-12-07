import { NextFunction, Request, Response, Router } from 'express';
import {
  ACCESS_LEVEL,
  CONTROL_TOWER,
  DATA_SYNC,
  DATA_SYNC_JOB,
  ERROR_CODES,
  errorMessage,
  MONITOR,
  MONITOR_ERRORS,
  PAGE,
  USER_ADMIN_ROLES,
  ROLES,
  USER_BODY,
  USER_ID_PATTERN,
  USER_NAME_MAX,
  USER_STATUS,
  USER_TEAM,
  UserStatus,
  UserTeam,
  UNIWARE_SKU_SYNC,
  UNIWARE_SKU_SYNC_MODE,
  UniwareSkuSyncMode,
} from '../constants';
import { requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { Grants, listRoles, rolePages, updateRole } from '../modules/admin/roles.service';
import { createUser, listUsers, sendWelcome, updateUser, UserInput, userOptions } from '../modules/admin/users.service';
import { appError } from '../utils/AppError';
import { Problem } from './po-review.routes';
import { runCleanupNow, serverView } from '../modules/admin/server-health.service';
import { monitorAccess, monitorErrorCount, monitorErrors, monitorOverview, monitorPeak, monitorPeople, monitorPerson, monitorRequestLines } from '../modules/monitor/monitor.service';
import { dataSyncStatus, setNightlySync, startDataSync } from '../modules/pepims-sync/sync-runner';
import { startUniwareSkuSync, uniwareSkuSyncRun, uniwareSkuSyncStatus } from '../modules/uniware-sku-sync/runner';
import { controlTower } from '../modules/admin/control-tower.service';

/*
 * Users & Roles (2026-10-15, user). Admin / developer only (USER_ADMIN_ROLES) and editor on /admin.
 *   GET   /admin/users                     everyone, with roles, team, facilities, who added them, last login, email state
 *   GET   /admin/users/options             roles, teams, facilities for the form
 *   POST  /admin/users                     { email, name?, roles[], team?, facilities[]?, sendEmail? }   add + welcome email
 *   PATCH /admin/users/:id                 { name?, roles?, team?, facilities?, status? }   change / switch off-on
 *   POST  /admin/users/:id/welcome-email   send the welcome email again
 *   GET   /admin/roles                     roles with their page grants and user counts; GET /admin/roles/pages
 *   PATCH /admin/roles/:key                { grants: { "<page>": none|viewer|editor } }   a role's page access
 *   Roles themselves are a fixed list (constants ROLE_CATALOG, loaded by migrations): no create / rename here.
 */

const router = Router();

const requireUserAdmin = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth?.roles.some((r) => (USER_ADMIN_ROLES as readonly string[]).includes(r))) {
    return next(appError(ERROR_CODES.NOT_A_USER_ADMIN, USER_ADMIN_ROLES.join(' / ')));
  }
  next();
};
const guard = [requireAuth, requirePage(PAGE.ADMIN, ACCESS_LEVEL.EDITOR), requireUserAdmin];
const actor = (req: Request) => ({ id: req.auth!.user.id, email: req.auth!.user.email, roles: req.auth!.roles });

/** Field checks: every bad field is collected, so the form shows them all at once. */
const reader = (body: unknown) => {
  const problems: Problem[] = [];
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...args: unknown[]) =>
    problems.push({ field, code, message: (errorMessage as (c: string, ...a: unknown[]) => string)(ERROR_CODES[code], ...args) });
  const text = (field: string, max: number, required = false): string | undefined => {
    const v = b[field];
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return required ? (bad(field, 'FIELD_REQUIRED', field), undefined) : undefined;
    if (typeof v !== 'string') return bad(field, 'FIELD_NOT_TEXT', field), undefined;
    if (v.trim().length > max) return bad(field, 'FIELD_TOO_LONG', field, max), undefined;
    return v.trim();
  };
  const list = (field: string): string[] | undefined => {
    const v = b[field];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return bad(field, 'FIELD_NOT_LIST', field), undefined;
    return [...new Set((v as string[]).map((x) => x.trim()).filter(Boolean))];
  };
  const oneOf = <T extends string>(field: string, allowed: readonly string[], nullable = false): T | null | undefined => {
    const v = b[field];
    if (v === undefined) return undefined;
    if (v === null && nullable) return null;
    if (typeof v !== 'string' || !allowed.includes(v)) return bad(field, 'FIELD_NOT_ONE_OF', field, allowed.join(', ')), undefined;
    return v as T;
  };
  const done = () => { if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems); };
  return { b, bad, text, list, oneOf, done };
};

const userIdOf = (req: Request) => {
  if (!USER_ID_PATTERN.test(req.params.id)) throw appError(ERROR_CODES.USER_ID_NOT_FOUND, req.params.id);
  return Number(req.params.id);
};

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).then((data) => res.json({ data })).catch(next);
};

// ---- Server: disk + local cleanup (2026-11-04; developers only) ----

const requireDeveloper = (req: Request, _res: Response, next: NextFunction) =>
  next(req.auth?.roles.includes(ROLES.DEVELOPER) ? undefined : appError(ERROR_CODES.DEVELOPER_ONLY));
const devGuard = [requireAuth, requirePage(PAGE.ADMIN, ACCESS_LEVEL.EDITOR), requireDeveloper];

/** GET /admin/server: disk used, the cleanup's switch / rules / last run. */
router.get('/server', ...devGuard, wrap(() => serverView()));

/** POST /admin/server/cleanup { apply?: boolean }: dry run (what it would remove) or remove now. */
router.post('/server/cleanup', ...devGuard, wrap(async (req) => {
  const apply = (req.body as Record<string, unknown> | undefined)?.apply;
  if (apply !== undefined && typeof apply !== 'boolean') {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'apply', code: ERROR_CODES.FIELD_NOT_BOOLEAN, message: 'apply: true or false' }]);
  }
  return runCleanupNow(apply === true);
}));

// ---- Monitor: CloudWatch logs + metrics read with the EC2's own role (2026-11-05; developers only) ----

/** GET /admin/monitor/access: on the server or not, and which CloudWatch reads the server's role may do. */
router.get(MONITOR.ROUTES.ACCESS, ...devGuard, wrap(() => monitorAccess()));

/** GET /admin/monitor/overview?window=1h|24h|7d: health over time, alerts, server + database metrics, alarms. */
router.get(MONITOR.ROUTES.OVERVIEW, ...devGuard, wrap(async (req) => {
  const w = req.query.window;
  if (w !== undefined && (typeof w !== 'string' || !MONITOR.WINDOWS[w])) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'window', code: ERROR_CODES.VALIDATION_FAILED, message: `window: ${Object.keys(MONITOR.WINDOWS).join(' / ')}` }]);
  }
  return monitorOverview(w);
}));

/** GET /admin/monitor/peak?at=<ISO time>: what ran around that moment (APIs by load, jobs, alerts, health). */
router.get(MONITOR.ROUTES.PEAK, ...devGuard, wrap(async (req) => {
  const at = typeof req.query.at === 'string' ? new Date(req.query.at) : null;
  if (!at || Number.isNaN(at.getTime())) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'at', code: ERROR_CODES.VALIDATION_FAILED, message: 'at: an ISO date-time' }]);
  }
  return monitorPeak(at);
}));

const windowParam = (req: Request): string | undefined => {
  const w = req.query.window;
  if (w !== undefined && (typeof w !== 'string' || !MONITOR.WINDOWS[w])) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'window', code: ERROR_CODES.VALIDATION_FAILED, message: `window: ${Object.keys(MONITOR.WINDOWS).join(' / ')}` }]);
  }
  return w;
};

// ---- Monitor > Errors (2026-11-26; developers only): read from CloudWatch, nothing stored ----

/** GET /admin/monitor/errors?window=1h|24h|7d: errors people saw / background failures / browser errors, grouped. */
router.get(MONITOR.ROUTES.ERRORS, ...devGuard, wrap((req) => monitorErrors(windowParam(req))));

/** GET /admin/monitor/errors/count: serious errors of the last hour (the tab's red count; asked at most every 5 min). */
router.get(MONITOR.ROUTES.ERRORS_COUNT, ...devGuard, wrap(() => monitorErrorCount()));

/** GET /admin/monitor/errors/request/:requestId: every log line of one request / job, oldest first. */
router.get(MONITOR.ROUTES.ERROR_REQUEST, ...devGuard, wrap(async (req) => {
  const id = String(req.params.requestId ?? '');
  if (!MONITOR_ERRORS.REQUEST_ID_PATTERN.test(id)) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'requestId', code: ERROR_CODES.VALIDATION_FAILED, message: 'requestId: 4-100 letters, digits, . _ : -' }]);
  }
  return monitorRequestLines(id);
}));

// ---- Monitor > People & Errors (2026-12-01; developers only): per person, from CloudWatch, nothing stored ----

/** GET /admin/monitor/people?window=1h|24h|7d|30d: people active in the window with requests / errors / last error. */
router.get(MONITOR.ROUTES.PEOPLE, ...devGuard, wrap((req) => monitorPeople(windowParam(req))));

/** GET /admin/monitor/people/:userId?window=&errorsOnly=true&quiet=false: one person's timeline, newest first. */
router.get(MONITOR.ROUTES.PERSON, ...devGuard, wrap((req) => {
  const id = Number(req.params.userId);
  if (!Number.isInteger(id) || id < 1) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'userId', code: ERROR_CODES.VALIDATION_FAILED, message: 'userId: a user number' }]);
  }
  return monitorPerson(id, windowParam(req), { errorsOnly: req.query.errorsOnly === 'true', quiet: req.query.quiet !== 'false' });
}));

// ---- Data sync: PEPIMS -> prod + dev -> prod, ONE WAY (2026-11-17; developers only) ----

/** GET /admin/data-sync: both jobs' last runs, which one runs now, the nightly switch, this server's database. */
router.get(DATA_SYNC.ROUTES.STATUS, ...devGuard, wrap(() => dataSyncStatus()));

/** POST /admin/data-sync/pepims | /dev-copy: start that job now (202; 409 busy / not the prod database). */
router.post(DATA_SYNC.ROUTES.PEPIMS, ...devGuard, (req, res, next) => {
  startDataSync(DATA_SYNC_JOB.PEPIMS, req.auth!.user.email).then((data) => res.status(202).json({ data })).catch(next);
});
router.post(DATA_SYNC.ROUTES.DEV_COPY, ...devGuard, (req, res, next) => {
  startDataSync(DATA_SYNC_JOB.DEV_COPY, req.auth!.user.email).then((data) => res.status(202).json({ data })).catch(next);
});

/** PUT /admin/data-sync/nightly { enabled: boolean }: the 01:00 IST run ON / OFF. */
router.put(DATA_SYNC.ROUTES.NIGHTLY, ...devGuard, wrap(async (req) => {
  const enabled = (req.body as Record<string, unknown> | undefined)?.[DATA_SYNC.BODY.ENABLED];
  if (typeof enabled !== 'boolean') {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: DATA_SYNC.BODY.ENABLED, code: ERROR_CODES.FIELD_NOT_BOOLEAN, message: 'enabled: true or false' }]);
  }
  return setNightlySync(enabled, req.auth!.user.email);
}));

// ---- Uniware Item Master -> SKU sync (2026-12-02, owner; admins + developers, next to the data sync) ----

/** GET /admin/data-sync/uniware-skus: settings, whether it may write here, the nightly state, the last runs. */
router.get(UNIWARE_SKU_SYNC.ROUTES.STATUS, ...guard, wrap(() => uniwareSkuSyncStatus()));

/** POST /admin/data-sync/uniware-skus { mode?: report | apply }: Sync now (202; 409 running / apply not allowed here). */
router.post(UNIWARE_SKU_SYNC.ROUTES.RUN, ...guard, (req, res, next) => {
  const mode = (req.body as Record<string, unknown> | undefined)?.[UNIWARE_SKU_SYNC.BODY.MODE];
  const modes = Object.values(UNIWARE_SKU_SYNC_MODE) as string[];
  if (mode !== undefined && (typeof mode !== 'string' || !modes.includes(mode))) {
    return next(appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: UNIWARE_SKU_SYNC.BODY.MODE, code: ERROR_CODES.FIELD_NOT_ONE_OF, message: `mode: ${modes.join(' / ')}` }]));
  }
  startUniwareSkuSync({ by: req.auth!.user.email, mode: mode as UniwareSkuSyncMode | undefined }).then((data) => res.status(202).json({ data })).catch(next);
});

/** GET /admin/data-sync/uniware-skus/runs/:id: one run with its full report. */
router.get(UNIWARE_SKU_SYNC.ROUTES.RUN_ONE, ...guard, wrap((req) => uniwareSkuSyncRun(String(req.params.id))));

// ---- Control tower (2026-12-07, owner; Release B; admins + developers, like the Uniware SKU sync) ----

/**
 * GET /admin/control-tower: one read-only answer for the control tower app: data sync (PEPIMS + dev copy), Uniware SKU
 * sync (settings, applyDb, last runs), the weekly facility check, the last D2C / PO Uniware / Uniware outside runs.
 */
router.get(CONTROL_TOWER.ROUTE, ...guard, wrap(() => controlTower()));

// ---- Users ----

router.get('/users', ...guard, wrap(() => listUsers()));
router.get('/users/options', ...guard, wrap(() => userOptions()));

router.post('/users', ...guard, wrap(async (req) => {
  const r = reader(req.body);
  const input: UserInput = {
    email: r.text(USER_BODY.EMAIL, USER_NAME_MAX, true),
    name: r.text(USER_BODY.NAME, USER_NAME_MAX),
    roles: r.list(USER_BODY.ROLES) ?? [],
    team: r.oneOf<UserTeam>(USER_BODY.TEAM, Object.values(USER_TEAM), true) ?? null,
    facilities: r.list(USER_BODY.FACILITIES) ?? [],
    sendEmail: r.b[USER_BODY.SEND_EMAIL] !== false,
  };
  if (input.email && !/^[^\s@]+@[^\s@]+$/.test(input.email)) r.bad(USER_BODY.EMAIL, 'FIELD_NOT_EMAIL', USER_BODY.EMAIL);
  r.done();
  return createUser(input, actor(req));
}));

router.patch('/users/:id', ...guard, wrap(async (req) => {
  const id = userIdOf(req);
  const r = reader(req.body);
  const input: UserInput = {
    name: r.text(USER_BODY.NAME, USER_NAME_MAX),
    roles: r.list(USER_BODY.ROLES),
    team: r.oneOf<UserTeam>(USER_BODY.TEAM, Object.values(USER_TEAM), true),
    facilities: r.list(USER_BODY.FACILITIES),
    status: r.oneOf<UserStatus>(USER_BODY.STATUS, Object.values(USER_STATUS)) ?? undefined,
  };
  r.done();
  return updateUser(id, input, actor(req));
}));

router.post('/users/:id/welcome-email', ...guard, wrap((req) => sendWelcome(userIdOf(req))));

// ---- Roles ----

const grantsOf = (r: ReturnType<typeof reader>): Grants | undefined => {
  const v = r.b[USER_BODY.GRANTS];
  if (v === undefined) return undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return r.bad(USER_BODY.GRANTS, 'FIELD_NOT_OBJECT', USER_BODY.GRANTS), undefined;
  return v as Grants;
};

router.get('/roles', ...guard, wrap(() => listRoles()));
router.get('/roles/pages', ...guard, wrap(async () => rolePages()));

router.patch('/roles/:key', ...guard, wrap(async (req) => {
  const r = reader(req.body);
  const grants = grantsOf(r);
  if (!grants) r.bad(USER_BODY.GRANTS, 'FIELD_REQUIRED', USER_BODY.GRANTS);
  r.done();
  return updateRole(req.params.key, { grants: grants! }, actor(req));
}));

export default router;
