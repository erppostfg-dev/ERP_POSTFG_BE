import { Request, Router } from 'express';
import {
  ACCESS_LEVEL,
  ANALYTICS_INSIGHTS_ROUTE,
  ANALYTICS_NIGHT_ROUTE,
  INSIGHTS_PARTS,
  InsightsPart,
  ANALYTICS_LIMITS,
  ANALYTICS_LIST_QUERY as LQ,
  ANALYTICS_ROUTES_MORE,
  BULK_ORDER_TYPES,
  UNIWARE_HOWS,
  UniwareHow,
  ANALYTICS_QUERY as Q,
  ANALYTICS_ROUTES,
  ANALYTICS_VIEW,
  ANALYTICS_VIEWS,
  AnalyticsView,
  DAY_PATTERN,
  ERROR_CODES,
  errorMessage,
  IST_OFFSET_MS,
  PAGE,
  PO_GROUP,
  PO_GROUPS,
  PoGroup,
  SKU_STATUSES,
  SkuStatus,
} from '../constants';
import { requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { facilityExceptions } from '../modules/analytics/facility-exceptions';
import { daysBetween, PoReceivedFilters, poReceived, poReceivedOptions } from '../modules/analytics/po-received';
import { bulkSummary, poList } from '../modules/analytics/lists';
import { insights } from '../modules/analytics/insights';
import { readNightInsights } from '../modules/analytics/night';
import { appError } from '../utils/AppError';

/*
 * Operations Analytics (2026-12-15), viewer of /operations/analytics. Read only.
 *   GET /analytics/po-received?from&to&view=channel|sku|po&poGroup&channel&brand&sku&status
 *       POs received (PO date in from..to; default = this month to today, IST) -> { data: { period, previous, totals,
 *       view, rows, truncated, daily } }. poGroup default Channel; list filters repeat (?channel=A&channel=B).
 *       view=po needs a channel or sku filter (the drill-down). previous = the same days one month earlier.
 *   GET /analytics/po-received/options   dropdown values { poGroups, channels, brands, statuses }.
 *   GET /analytics/po-list?from&to&poGroup&channel&how&lines=1&summary=1 (summary = byHow only)   POs with how they reached Uniware (created by POST_FG /
 *       downloaded and uploaded / not yet / made outside / D2C), max 20,000; lines=1 adds every line (the Excel's 2nd
 *       sheet); byHow = counts per way (same filters without how).
 *   GET /analytics/bulk-orders?from&to&type&id&lines=1   Bulk Orders placed in the period (drafts left out): totals,
 *       per type (status counts, sale orders made, units, value), the orders; lines=1 adds their lines; id = one order.
 */

const router = Router();
const viewer = [requireAuth, requirePage(PAGE.OPS_ANALYTICS, ACCESS_LEVEL.VIEWER)];
type Problem = { field: string; code: string; message: string };

const istToday = (): string => new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);

const parsePoReceived = (req: Request, today = istToday()): PoReceivedFilters => {
  const problems: Problem[] = [];
  const add = (field: string, code: keyof typeof ERROR_CODES, ...args: (string | number)[]) =>
    problems.push({ field, code, message: errorMessage(ERROR_CODES[code], ...(args as [string])) });
  const text = (name: string): string | undefined => {
    const v = req.query[name];
    const s = Array.isArray(v) ? v[0] : v;
    return typeof s === 'string' && s.trim() ? s.trim() : undefined;
  };
  const list = (name: string): string[] => {
    const v = req.query[name];
    const all = (Array.isArray(v) ? v : v === undefined ? [] : [v]).filter((x): x is string => typeof x === 'string');
    return [...new Set(all.map((x) => x.trim()).filter(Boolean))];
  };
  const dayOf = (name: string, fallback: string): string => {
    const v = text(name);
    if (v === undefined) return fallback;
    if (!DAY_PATTERN.test(v) || Number.isNaN(Date.parse(v))) {
      add(name, 'FIELD_NOT_DAY', name);
      return fallback;
    }
    return v;
  };
  const oneOf = <T extends string>(name: string, values: string[], allowed: readonly T[]): T[] => {
    if (values.some((v) => !(allowed as readonly string[]).includes(v))) add(name, 'FIELD_NOT_ONE_OF', name, allowed.join(', '));
    return values.filter((v): v is T => (allowed as readonly string[]).includes(v));
  };

  const from = dayOf(Q.FROM, `${today.slice(0, 8)}01`);
  const to = dayOf(Q.TO, today);
  if (from > to) add(Q.FROM, 'FIELD_RANGE_REVERSED', Q.FROM, Q.TO);
  else if (daysBetween(from, to) > ANALYTICS_LIMITS.MAX_DAYS) add(Q.FROM, 'FIELD_RANGE_TOO_LONG', Q.FROM, Q.TO, ANALYTICS_LIMITS.MAX_DAYS);
  const viewText = text(Q.VIEW) ?? ANALYTICS_VIEW.CHANNEL;
  const [view] = oneOf<AnalyticsView>(Q.VIEW, [viewText], ANALYTICS_VIEWS);
  const poGroupRaw = list(Q.PO_GROUP);
  const poGroup = oneOf<PoGroup>(Q.PO_GROUP, poGroupRaw, PO_GROUPS);
  const status = oneOf<SkuStatus>(Q.STATUS, list(Q.STATUS), SKU_STATUSES);
  const channel = list(Q.CHANNEL);
  const sku = list(Q.SKU);
  if (view === ANALYTICS_VIEW.PO && !channel.length && !sku.length) add(Q.VIEW, 'FIELD_REQUIRED', `${Q.CHANNEL} or ${Q.SKU}`);

  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  return {
    from,
    to,
    view: view ?? ANALYTICS_VIEW.CHANNEL,
    // Channel POs by default (B2C channel view, user 2026-12-15); any group can be picked
    poGroup: poGroupRaw.length ? [...poGroup].sort() : [PO_GROUP.CHANNEL],
    channel: channel.sort(),
    brand: list(Q.BRAND).sort(),
    sku: sku.sort(),
    status: [...status].sort(),
  };
};

router.get(ANALYTICS_ROUTES.PO_RECEIVED_OPTIONS, ...viewer, async (_req, res, next) => {
  try {
    res.json({ data: await poReceivedOptions() });
  } catch (err) {
    next(err);
  }
});

router.get(ANALYTICS_ROUTES.PO_RECEIVED, ...viewer, async (req, res, next) => {
  try {
    res.json({ data: await poReceived(parsePoReceived(req)) });
  } catch (err) {
    next(err);
  }
});

const flag = (req: Request, name: string) => req.query[name] === '1' || req.query[name] === 'true';
const listOf = (req: Request, name: string): string[] => {
  const v = req.query[name];
  return [...new Set((Array.isArray(v) ? v : v === undefined ? [] : [v]).filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean))].sort();
};
const badValue = (field: string, allowed: readonly string[]) =>
  appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field, code: ERROR_CODES.FIELD_NOT_ONE_OF, message: errorMessage(ERROR_CODES.FIELD_NOT_ONE_OF, field, allowed.join(', ')) }]);

/** GET /analytics/facility-exceptions?from&to (PRD piece 5): POs shipped from another warehouse than the master's. */
router.get(ANALYTICS_ROUTES_MORE.FACILITY_EXCEPTIONS, ...viewer, async (req, res, next) => {
  try {
    const base = parsePoReceived(req);
    res.json({ data: await facilityExceptions(base.from, base.to) });
  } catch (err) {
    next(err);
  }
});

router.get(ANALYTICS_ROUTES_MORE.PO_LIST, ...viewer, async (req, res, next) => {
  try {
    const base = parsePoReceived(req);
    const how = listOf(req, LQ.HOW);
    if (how.some((h) => !(UNIWARE_HOWS as readonly string[]).includes(h))) throw badValue(LQ.HOW, UNIWARE_HOWS);
    res.json({ data: await poList({ from: base.from, to: base.to, poGroup: base.poGroup, channel: base.channel, how: how as UniwareHow[], lines: flag(req, LQ.LINES), summary: flag(req, LQ.SUMMARY) }) });
  } catch (err) {
    next(err);
  }
});

router.get(ANALYTICS_ROUTES_MORE.BULK, ...viewer, async (req, res, next) => {
  try {
    const base = parsePoReceived(req);
    const type = listOf(req, LQ.TYPE);
    if (type.some((t) => !(BULK_ORDER_TYPES as readonly string[]).includes(t))) throw badValue(LQ.TYPE, BULK_ORDER_TYPES);
    const idText = typeof req.query.id === 'string' ? req.query.id : undefined;
    const id = idText === undefined ? null : Number(idText);
    if (id !== null && (!Number.isInteger(id) || id < 1)) throw badValue('id', ['a whole number']);
    res.json({ data: await bulkSummary({ from: base.from, to: base.to, type, id, lines: flag(req, LQ.LINES) }) });
  } catch (err) {
    next(err);
  }
});

// GET /analytics/insights/night   what the night run worked out (rhythm, quiet channels, new / lost SKUs, top SKUs a
// channel does not order, concentration, steady growers / fallers, run rate) -> { data: { data | null, lastDate, error } }.
// Read only: one app_state row, no PO table.
router.get(ANALYTICS_NIGHT_ROUTE, ...viewer, async (_req, res, next) => {
  try {
    res.json({ data: await readNightInsights() });
  } catch (err) {
    next(err);
  }
});

// GET /analytics/insights?from&to&poGroup&channel&brand&part=growth|risk|speed   numbers for the Insights cards (growth:
// monthly trend, channel x month, brands, risers / fallers / top channels + SKUs, warehouses, biggest POs; risk:
// cancelled, discontinued SKUs ordered, price differences kept at our rate; speed: PO -> sale order time, review
// reasons). No part = all three. Same filters + defaults as po-received.
router.get(ANALYTICS_INSIGHTS_ROUTE, ...viewer, async (req, res, next) => {
  try {
    const b = parsePoReceived(req);
    const partText = typeof req.query.part === 'string' ? req.query.part : undefined;
    if (partText !== undefined && !(INSIGHTS_PARTS as readonly string[]).includes(partText)) throw badValue('part', INSIGHTS_PARTS);
    const part = partText as InsightsPart | undefined;
    res.json({ data: await insights({ from: b.from, to: b.to, poGroup: b.poGroup, channel: b.channel, brand: b.brand }, part ?? undefined) });
  } catch (err) {
    next(err);
  }
});

export default router;
