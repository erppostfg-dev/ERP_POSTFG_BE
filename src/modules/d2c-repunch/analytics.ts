import { AppDataSource } from '../../config/data-source';
import { TABLES } from '../../constants/db';
import {
  D2C_REPUNCH_COPY, REPUNCH_EMPTY as E, REPUNCH_FILTER_KEYS, REPUNCH_FILTERS, REPUNCH_GRAIN_FORMAT, REPUNCH_LIMITS as L, REPUNCH_NONE,
  REPUNCH_STATUS as ST, type RepunchFilterKey, type RepunchGrain,
} from '../../constants/d2c-repunch';
import { readKey } from '../pepims-sync/sync-runner';
import type { CopyHealth } from './health';

/*
 * D2C Repunching read pages (2026-12-17): port of his /api/meta, /api/summary, /api/explorer and /api/order, on OUR
 * copies only (d2c_repunch_orders = his `main`). Read only. Answers are kept 60 s per filter set (and dropped when a new
 * night copy lands), so a page full of charts costs the grouped queries once.
 */

const O = TABLES.D2C_REPUNCH_ORDERS;
type Row = Record<string, unknown>;

export interface RepunchFilters {
  from?: string; to?: string;
  values: Partial<Record<RepunchFilterKey, string[]>>;
}

/** WHERE + params; filter keys map to whitelisted columns only, '(none)' = empty. Dates on created_at (index-friendly). */
const whereOf = (f: RepunchFilters): { sql: string; params: unknown[] } => {
  const cl: string[] = [];
  const params: unknown[] = [];
  if (f.from) { cl.push('created_at >= ?'); params.push(`${f.from} 00:00:00`); }
  if (f.to) { cl.push('created_at < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(`${f.to} 00:00:00`); }
  for (const key of REPUNCH_FILTER_KEYS) {
    const vals = f.values[key];
    if (!vals?.length) continue;
    const col = REPUNCH_FILTERS[key];
    const others = vals.filter((v) => v !== REPUNCH_NONE);
    const none = vals.includes(REPUNCH_NONE);
    const parts: string[] = [];
    if (others.length) { parts.push(`${col} IN (?)`); params.push(key === 'suffix' ? others.map(Number) : others); }
    if (none) parts.push(`(${col} IS NULL OR ${col} = '')`);
    cl.push(parts.length > 1 ? `(${parts.join(' OR ')})` : parts[0]);
  }
  return { sql: cl.length ? ` WHERE ${cl.join(' AND ')}` : '', params };
};

const memo = new Map<string, { at: number; stamp: string; value: unknown }>();
const stampOf = async () => String((await readKey<{ lastRunAt?: string }>(D2C_REPUNCH_COPY.KEY)).lastRunAt ?? '');
const kept = async <T>(key: string, load: () => Promise<T>): Promise<T> => {
  const stamp = await stampOf();
  const hit = memo.get(key);
  if (hit && hit.stamp === stamp && Date.now() - hit.at < L.CACHE_MS) return hit.value as T;
  const value = await load();
  if (memo.size > 200) memo.clear();
  memo.set(key, { at: Date.now(), stamp, value });
  return value;
};

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const DELIVERED = `SUM(rp_status = '${ST.DELIVERED}')`;
const RTO = `SUM(rp_status = '${ST.RTO}')`;
const MOVING = `SUM(rp_status IN (${ST.MOVING.map((m) => `'${m}'`).join(', ')}))`;

/** Dropdown values, the date span, and the night copy's state. */
export const repunchMeta = () => kept('meta', async () => {
  const distinct = async (col: string, limit: number = L.OPTIONS) => (await AppDataSource.query<{ v: unknown }[]>(
    `SELECT DISTINCT ${col} v FROM ${O} WHERE ${col} IS NOT NULL AND TRIM(${col}) <> '' ORDER BY 1 LIMIT ${limit}`)).map((r) => String(r.v));
  const [span] = await AppDataSource.query<{ min: string | null; max: string | null; n: number }[]>(
    `SELECT DATE_FORMAT(MIN(created_at), '%Y-%m-%d') min, DATE_FORMAT(MAX(created_at), '%Y-%m-%d') max, COUNT(*) n FROM ${O}`);
  const copy = await readKey<{ lastRunAt?: string; newestOrderDate?: string; error?: string | null; health?: CopyHealth | null }>(D2C_REPUNCH_COPY.KEY);
  return {
    span: { min: span.min, max: span.max, rows: Number(span.n) },
    copy: { lastRunAt: copy.lastRunAt ?? null, newestOrderDate: copy.newestOrderDate ?? null, error: copy.error ?? null, health: copy.health ?? null },
    options: {
      channel: await distinct('channel'), reason: await distinct('reason'), courier: await distinct('rp_courier_group'), status: await distinct('rp_status'),
      requester: await distinct('requested_by'), state: await distinct('state', 60), source: await distinct('source'), origin: await distinct('origin'),
      origStatus: await distinct('orig_status'), suffix: ['0', '1', '2'],
    },
  };
});

const LABEL_COLS = new Set(['kind', 'bucket', 'reason', 'courier', 'status', 'origin', 'orig', 'rp', 'requester', 'channel', 'shape', 'ndrReason', 'state']);

/** Everything the Analytics tabs draw, for one filter set (his summary, one call). */
export const repunchSummary = (f: RepunchFilters, grain: RepunchGrain) => kept(`summary:${grain}:${JSON.stringify(f)}`, async () => {
  const { sql: w, params: p } = whereOf(f);
  const q = (sql: string) => AppDataSource.query<Row[]>(sql, p);
  const fmt = REPUNCH_GRAIN_FORMAT[grain];
  const [k] = await q(
    `SELECT COUNT(*) repunches, COUNT(DISTINCT display_order_code) orders, ${DELIVERED} delivered, ${RTO} rto, ${MOVING} moving,
            SUM(rp_awb IS NULL) noAwb, SUM(reason IS NOT NULL) withReason, SUM(requested_by IS NOT NULL) withEmail, SUM(suffix > 0) resuffixed,
            SUM(was_inverted) inverted, SUM(source = 'pipeline') fromPipeline, COALESCE(SUM(value), 0) value
       FROM ${O}${w}`);
  const kpi = Object.fromEntries(Object.entries(k).map(([key, v]) => [key, num(v)])) as Record<string, number>;
  const settled = kpi.delivered + kpi.rto;
  const outcome = `${DELIVERED} delivered, ${RTO} rto`;
  const [period, periodReason, reason, courier, statusByCourierRp, statusByCourierOrig, origin, statusRp, statusOrig, matrix, requester, channel, suffix, ndr, state] = await Promise.all([
    q(`SELECT DATE_FORMAT(created_at, '${fmt}') bucket, COUNT(*) n, ${outcome} FROM ${O}${w} GROUP BY 1 ORDER BY 1`),
    q(`SELECT DATE_FORMAT(created_at, '${fmt}') bucket, COALESCE(reason, '${E.NONE}') reason, COUNT(*) n FROM ${O}${w} GROUP BY 1, 2 ORDER BY 1`),
    q(`SELECT COALESCE(reason, '${E.NONE}') reason, COUNT(*) n, ${outcome}, ${MOVING} moving, SUM(rp_awb IS NULL) noAwb FROM ${O}${w} GROUP BY 1 ORDER BY n DESC`),
    q(`SELECT COALESCE(rp_courier_group, '${E.NO_AWB}') courier, COUNT(*) n, ${outcome}, ${MOVING} moving,
              AVG(CASE WHEN rp_delivered IS NOT NULL AND rp_dispatch IS NOT NULL THEN TIMESTAMPDIFF(MINUTE, rp_dispatch, rp_delivered) / 1440 END) days
         FROM ${O}${w} GROUP BY 1 ORDER BY n DESC`),
    q(`SELECT COALESCE(rp_courier_group, '${E.NO_AWB}') courier, COALESCE(rp_status, '${E.NO_AWB}') status, COUNT(*) n FROM ${O}${w} GROUP BY 1, 2`),
    q(`SELECT COALESCE(orig_courier_group, '${E.NOT_FOUND}') courier, COALESCE(orig_status, '${E.NOT_FOUND}') status, COUNT(*) n FROM ${O}${w} GROUP BY 1, 2`),
    q(`SELECT origin, COUNT(*) n FROM ${O}${w} GROUP BY 1 ORDER BY n DESC`),
    q(`SELECT COALESCE(rp_status, '${E.NO_AWB}') status, COUNT(*) n FROM ${O}${w} GROUP BY 1 ORDER BY n DESC`),
    q(`SELECT COALESCE(orig_status, '${E.NOT_FOUND}') status, COUNT(*) n FROM ${O}${w} GROUP BY 1 ORDER BY n DESC`),
    q(`SELECT COALESCE(orig_status, '${E.NOT_FOUND}') orig, COALESCE(rp_status, '${E.NO_AWB}') rp, COUNT(*) n FROM ${O}${w} GROUP BY 1, 2`),
    q(`SELECT COALESCE(requested_by, '${E.NOT_CAPTURED}') requester, COUNT(*) n, ${outcome} FROM ${O}${w} GROUP BY 1 ORDER BY n DESC LIMIT ${L.TOP}`),
    q(`SELECT COALESCE(channel, '${E.UNKNOWN}') channel, COUNT(*) n, ${outcome} FROM ${O}${w} GROUP BY 1 ORDER BY n DESC`),
    q(`SELECT CASE suffix WHEN 0 THEN 'base' WHEN 1 THEN '_1' WHEN 2 THEN '_2' ELSE 'other' END shape, COUNT(*) n, ${outcome} FROM ${O}${w} GROUP BY 1 ORDER BY 1`),
    // NULLIF: the courier feed writes '' as often as NULL
    q(`SELECT CASE WHEN orig_so IS NULL THEN '${E.NO_ORIGINAL}' WHEN COALESCE(NULLIF(TRIM(orig_ndr_reason), ''), '') = '' THEN '${E.NO_NDR}' ELSE orig_ndr_reason END ndrReason,
              COUNT(*) n FROM ${O}${w} GROUP BY 1 ORDER BY n DESC LIMIT ${L.NDR_TOP}`),
    q(`SELECT COALESCE(state, '${E.UNKNOWN}') state, COUNT(*) n, ${outcome} FROM ${O}${w} GROUP BY 1 ORDER BY n DESC LIMIT ${L.TOP_SHORT}`),
  ]);
  // Counts / sums arrive as strings for BIGINT / DECIMAL (driver bigNumberStrings): every column is a number except the
  // label columns (a bucket like 2026-11, a reason, a courier ...), which stay text.
  // Delivered twice (his FINDINGS 1a): original AND repunch delivered. Avoidable = the original was delivered BEFORE the
  // repunch was created (the check should have stopped it); race = delivered after (it really was undelivered); no date.
  const both = `${w ? `${w} AND` : ' WHERE'} orig_status = '${ST.DELIVERED}' AND rp_status = '${ST.DELIVERED}'`;
  const kindSql = `CASE WHEN orig_delivered IS NULL OR created_at IS NULL THEN 'no_date' WHEN orig_delivered < created_at THEN 'avoidable' ELSE 'race' END`;
  const [twiceKinds, twiceMonths] = await Promise.all([
    q(`SELECT ${kindSql} kind, COUNT(*) n, COALESCE(SUM(value), 0) value, SUM(source = 'pipeline') pipeline FROM ${O}${both} GROUP BY 1`),
    q(`SELECT DATE_FORMAT(created_at, '%Y-%m') bucket, COUNT(*) n FROM ${O}${both} AND orig_delivered < created_at GROUP BY 1 ORDER BY 1`),
  ]);
  const ints = (rows: Row[]) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([key, v]) => [key, LABEL_COLS.has(key) || v === null ? v : num(v)])));
  return {
    kpi: { ...kpi, settled, deliveredRate: settled ? kpi.delivered / settled : null, rtoRate: settled ? kpi.rto / settled : null },
    period: ints(period), periodReason: ints(periodReason), reason: ints(reason),
    courier: ints(courier).map((c) => ({ ...c, days: c.days === null || c.days === undefined ? null : Math.round(Number(c.days) * 10) / 10 })),
    statusByCourierRp: ints(statusByCourierRp), statusByCourierOrig: ints(statusByCourierOrig), origin: ints(origin), statusRp: ints(statusRp),
    deliveredTwice: { kinds: ints(twiceKinds), avoidableByMonth: ints(twiceMonths) },
    statusOrig: ints(statusOrig), matrix: ints(matrix), requester: ints(requester), channel: ints(channel), suffix: ints(suffix), ndr: ints(ndr), state: ints(state),
  };
});

/** One page of repunch rows (his explorer); search = display / sale order code, AWB or original sale order (contains). */
export const repunchExplorer = async (f: RepunchFilters, o: { search?: string; page: number; size: number; sort: string; desc: boolean }) => {
  const { sql, params } = whereOf(f);
  let w = sql;
  const p = [...params];
  if (o.search) {
    const clause = '(display_order_code LIKE ? OR sale_order_code LIKE ? OR rp_awb LIKE ? OR orig_so LIKE ?)';
    w = w ? `${w} AND ${clause}` : ` WHERE ${clause}`;
    const term = `%${o.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    p.push(term, term, term, term);
  }
  const [{ n }] = await AppDataSource.query<{ n: number }[]>(`SELECT COUNT(*) n FROM ${O}${w}`, p);
  // 2026-12-22 (prod: SELECT * sorted with a mixed-direction tie-break hit the 30 s limit on 86K rows): pick the page's
  // keys first (tie-break in the SAME direction, so the sort column's index (which carries the key) can be read in
  // order), then read only those rows.
  const dir = o.desc ? 'DESC' : 'ASC';
  const keys = await AppDataSource.query<{ k: string }[]>(
    `SELECT sale_order_code k FROM ${O}${w} ORDER BY ${o.sort} ${dir}, sale_order_code ${dir} LIMIT ? OFFSET ?`, [...p, o.size, (o.page - 1) * o.size]);
  const found = keys.length ? await AppDataSource.query<Row[]>(`SELECT * FROM ${O} WHERE sale_order_code IN (?)`, [keys.map((x) => x.k)]) : [];
  const byKey = new Map(found.map((r) => [String(r.sale_order_code), r]));
  const rows = keys.map((x) => byKey.get(x.k)).filter((r): r is Row => !!r);
  return { total: Number(n), page: o.page, size: o.size, rows };
};

/** Everything known about one display order code (replaces looking it up in the sheet): repunches, shipments, history. */
export const repunchOrder = async (code: string) => {
  const [repunches, shipments, sheet, attempts] = await Promise.all([
    AppDataSource.query<Row[]>(`SELECT * FROM ${O} WHERE display_order_code = ? ORDER BY created_at`, [code]),
    AppDataSource.query<Row[]>(`SELECT * FROM ${TABLES.D2C_REPUNCH_TRACKING} WHERE display_order_code = ? ORDER BY order_date`, [code]),
    AppDataSource.query<Row[]>(`SELECT display_order_code, reason, requested_by, outcome, status_detail, requested_on, raw_date FROM ${TABLES.D2C_REPUNCH_SHEET_LOG} WHERE display_order_code = ? ORDER BY id`, [code]),
    AppDataSource.query<Row[]>(`SELECT run_id, original_so_code, attempted_so_code, new_so_code, channel_from, channel_to, reason, requested_by, outcome, outcome_detail, evidence, list_date, requested_at, completed_at, origin
       FROM ${TABLES.D2C_REPUNCH_LOG} WHERE display_order_code = ? ORDER BY id`, [code]),
  ]);
  if (!repunches.length && !shipments.length && !sheet.length && !attempts.length) return null;
  return { code, repunches, shipments, sheet, attempts };
};
