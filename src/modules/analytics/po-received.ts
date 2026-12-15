import { AppDataSource } from '../../config/data-source';
import { cached } from '../cache/cache.service';
import { CACHE_NS } from '../../constants/cache';
import {
  ANALYTICS_LIMITS,
  ANALYTICS_VIEW,
  AnalyticsView,
  IST_OFFSET_MS,
  PO_ACTIVE_STATUS,
  PO_GROUPS,
  PoGroup,
  SKU_STATUS,
  SKU_STATUSES,
  SkuStatus,
  TABLES,
} from '../../constants';
import { TRANSFER_OK } from '../po-overview/po-overview.queries';

/*
 * Operations Analytics: POs received in a period (constants/analytics.ts has the rules). Read only, one grouped query
 * per answer part (totals, rows, day by day, the same days one month earlier), shared cache per filter set.
 * PO date has an index (idx_master_po_po_date); SKU master is ~2.5K rows, grouped once per query by pep code.
 */

export interface PoReceivedFilters {
  from: string;
  to: string;
  view: AnalyticsView;
  poGroup: PoGroup[];
  channel: string[];
  brand: string[];
  sku: string[];
  status: SkuStatus[];
}

export interface Measures { pos: number; qty: number; poValue: number; gmv: number }
export interface Totals extends Measures { skus: number; channels: number }
export interface ChannelRow extends Measures { channel: string; skus: number; prev: Measures | null }
export interface SkuRow extends Measures {
  skuCode: string; skuName: string | null; brand: string | null; status: SkuStatus; channels: number; prev: Measures | null;
}
export interface PoRow extends Measures { uid: number; poNumber: string | null; poDate: string | null; channel: string | null; poGroup: string; lines: number }
export interface DayRow extends Measures { day: string }

export interface PoReceivedAnswer {
  period: { from: string; to: string; days: number };
  previous: { from: string; to: string; totals: Totals } | null;
  totals: Totals;
  view: AnalyticsView;
  rows: ChannelRow[] | SkuRow[] | PoRow[];
  /** PO view only: more POs matched than MAX_PO_ROWS. */
  truncated: boolean;
  daily: DayRow[];
}

const MS = `(SELECT pep_code, MAX(product_name) AS name, MAX(NULLIF(NULLIF(TRIM(brand_name), ''), '0')) AS brand,
  MAX(COALESCE(is_active, 1)) AS active FROM ${TABLES.MASTER_SKUS} GROUP BY pep_code)`;
export const BRAND_SQL = `COALESCE(NULLIF(TRIM(d.brandName), ''), ms.brand)`;
export const STATUS_SQL = `(CASE WHEN ms.pep_code IS NULL THEN '${SKU_STATUS.NOT_IN_MASTER}' WHEN ms.active = 1 THEN '${SKU_STATUS.CONTINUED}' ELSE '${SKU_STATUS.DISCONTINUED}' END)`;
export const MEASURES_SQL = `COUNT(DISTINCT po.uid) AS pos, COALESCE(SUM(d.qty), 0) AS qty, COALESCE(SUM(d.poValue), 0) AS poValue, COALESCE(SUM(d.gmv), 0) AS gmv`;

type Raw = Record<string, unknown>;
/** A DB value as text (strings / numbers / dates as given, anything else empty). */
export const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : v instanceof Date ? v.toISOString() : '');
export const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};
export const measures = (r: Raw): Measures => ({ pos: num(r.pos), qty: num(r.qty), poValue: num(r.poValue), gmv: num(r.gmv) });
const day = (v: unknown): string | null => {
  if (v == null) return null;
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return text(v).slice(0, 10);
};

/** FROM + WHERE for one period, with the filters; `needsMaster` joins the SKU master (brand / status / SKU rows). */
export const base = (f: PoReceivedFilters, from: string, to: string): { sql: string; params: unknown[] } => {
  const params: unknown[] = [from, to, PO_ACTIVE_STATUS.INACTIVE];
  const where = [
    'po.poDate BETWEEN ? AND ?',
    '(po.statusActive IS NULL OR po.statusActive <> ?)',
    TRANSFER_OK('po'),
  ];
  const inList = (sql: string, values: readonly string[]) => {
    if (!values.length) return;
    where.push(`${sql} IN (${values.map(() => '?').join(', ')})`);
    params.push(...values);
  };
  inList('po.poGroup', f.poGroup);
  inList('po.channel', f.channel);
  inList(BRAND_SQL, f.brand);
  inList('d.skuCode', f.sku);
  inList(STATUS_SQL, f.status);
  const sql = `FROM ${TABLES.MASTER_PURCHASE_ORDERS} po
    JOIN ${TABLES.DETAILS_PURCHASE_ORDERS} d ON d.shipmentOrderId = po.uid
    LEFT JOIN ${MS} ms ON ms.pep_code = d.skuCode
    WHERE ${where.join(' AND ')}`;
  return { sql, params };
};

const totalsOf = async (f: PoReceivedFilters, from: string, to: string): Promise<Totals> => {
  const b = base(f, from, to);
  const [r] = await AppDataSource.query<Raw[]>(
    `SELECT ${MEASURES_SQL}, COUNT(DISTINCT d.skuCode) AS skus, COUNT(DISTINCT po.channel) AS channels ${b.sql}`, b.params,
  );
  return { ...measures(r ?? {}), skus: num(r?.skus), channels: num(r?.channels) };
};

export const channelRows = async (f: PoReceivedFilters, from: string, to: string): Promise<Raw[]> => {
  const b = base(f, from, to);
  return AppDataSource.query<Raw[]>(
    `SELECT COALESCE(po.channel, '') AS channel, ${MEASURES_SQL}, COUNT(DISTINCT d.skuCode) AS skus ${b.sql}
     GROUP BY COALESCE(po.channel, '') ORDER BY poValue DESC`, b.params,
  );
};

export const skuRows = async (f: PoReceivedFilters, from: string, to: string): Promise<Raw[]> => {
  const b = base(f, from, to);
  return AppDataSource.query<Raw[]>(
    `SELECT COALESCE(d.skuCode, '') AS skuCode, MAX(COALESCE(ms.name, d.skuName)) AS skuName, MAX(${BRAND_SQL}) AS brand,
       MAX(${STATUS_SQL}) AS status, COUNT(DISTINCT po.channel) AS channels, ${MEASURES_SQL} ${b.sql}
     GROUP BY COALESCE(d.skuCode, '') ORDER BY poValue DESC`, b.params,
  );
};

const poRows = async (f: PoReceivedFilters): Promise<{ rows: PoRow[]; truncated: boolean }> => {
  const b = base(f, f.from, f.to);
  const raw = await AppDataSource.query<Raw[]>(
    `SELECT po.uid AS uid, MAX(po.poNumber) AS poNumber, MAX(po.poDate) AS poDate, MAX(po.channel) AS channel,
       MAX(po.poGroup) AS poGroup, COUNT(d.id) AS lineCount, ${MEASURES_SQL} ${b.sql}
     GROUP BY po.uid ORDER BY poDate DESC, po.uid DESC LIMIT ${ANALYTICS_LIMITS.MAX_PO_ROWS + 1}`, b.params,
  );
  const rows = raw.slice(0, ANALYTICS_LIMITS.MAX_PO_ROWS).map((r) => ({
    ...measures(r), uid: num(r.uid), poNumber: (r.poNumber as string | null) ?? null, poDate: day(r.poDate),
    channel: (r.channel as string | null) ?? null, poGroup: text(r.poGroup), lines: num(r.lineCount),
  }));
  return { rows, truncated: raw.length > ANALYTICS_LIMITS.MAX_PO_ROWS };
};

const dailyRows = async (f: PoReceivedFilters): Promise<DayRow[]> => {
  const b = base(f, f.from, f.to);
  const raw = await AppDataSource.query<Raw[]>(`SELECT po.poDate AS day, ${MEASURES_SQL} ${b.sql} GROUP BY po.poDate ORDER BY po.poDate`, b.params);
  return raw.map((r) => ({ day: day(r.day) ?? '', ...measures(r) }));
};

const pad = (n: number) => String(n).padStart(2, '0');
/** The same days one month earlier (31 Dec -> 30 Nov: clamped to the month's last day). */
export const monthBefore = (d: string): string => {
  const [y, m, dd] = d.split('-').map(Number);
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const last = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  return `${py}-${pad(pm)}-${pad(Math.min(dd, last))}`;
};
/** Cache time for an answer ending on `to`: past periods 1 h, anything reaching today 60 s. */
export const cacheSecondsFor = (to: string): number =>
  to < new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10) ? ANALYTICS_LIMITS.PAST_CACHE_SECONDS : ANALYTICS_LIMITS.CACHE_SECONDS;
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

const load = async (f: PoReceivedFilters): Promise<PoReceivedAnswer> => {
  const period = { from: f.from, to: f.to, days: daysBetween(f.from, f.to) };
  const pFrom = monthBefore(f.from);
  const pTo = monthBefore(f.to);
  const [totals, prevTotals, daily] = await Promise.all([totalsOf(f, f.from, f.to), totalsOf(f, pFrom, pTo), dailyRows(f)]);
  const previous = { from: pFrom, to: pTo, totals: prevTotals };

  if (f.view === ANALYTICS_VIEW.PO) {
    const { rows, truncated } = await poRows(f);
    return { period, previous, totals, view: f.view, rows, truncated, daily };
  }
  if (f.view === ANALYTICS_VIEW.SKU) {
    const [now, before] = await Promise.all([skuRows(f, f.from, f.to), skuRows(f, pFrom, pTo)]);
    const prev = new Map(before.map((r) => [text(r.skuCode), measures(r)]));
    const rows: SkuRow[] = now.map((r) => ({
      skuCode: text(r.skuCode), skuName: (r.skuName as string | null) ?? null, brand: (r.brand as string | null) ?? null,
      status: (SKU_STATUSES as readonly string[]).includes(text(r.status)) ? (r.status as SkuStatus) : SKU_STATUS.NOT_IN_MASTER,
      channels: num(r.channels), ...measures(r), prev: prev.get(text(r.skuCode)) ?? null,
    }));
    return { period, previous, totals, view: f.view, rows, truncated: false, daily };
  }
  const [now, before] = await Promise.all([channelRows(f, f.from, f.to), channelRows(f, pFrom, pTo)]);
  const prev = new Map(before.map((r) => [text(r.channel), measures(r)]));
  const rows: ChannelRow[] = now.map((r) => ({
    channel: text(r.channel), skus: num(r.skus), ...measures(r), prev: prev.get(text(r.channel)) ?? null,
  }));
  return { period, previous, totals, view: f.view, rows, truncated: false, daily };
};

export const poReceived = (f: PoReceivedFilters): Promise<PoReceivedAnswer> =>
  cached(CACHE_NS.ANALYTICS, `po-received:${JSON.stringify(f)}`, () => load(f), cacheSecondsFor(f.to));

export interface PoReceivedOptions { poGroups: readonly PoGroup[]; channels: string[]; brands: string[]; statuses: readonly SkuStatus[] }

/** Dropdown values: channels that have POs, brands of the SKU master, the fixed groups and statuses. */
export const poReceivedOptions = (): Promise<PoReceivedOptions> =>
  cached(CACHE_NS.ANALYTICS, 'po-received:options', async () => {
    const [channels, brands] = await Promise.all([
      AppDataSource.query<Raw[]>(`SELECT DISTINCT channel FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE channel IS NOT NULL AND channel <> '' ORDER BY channel`),
      AppDataSource.query<Raw[]>(`SELECT DISTINCT TRIM(brand_name) AS brand FROM ${TABLES.MASTER_SKUS}
        WHERE brand_name IS NOT NULL AND TRIM(brand_name) NOT IN ('', '0') ORDER BY brand`),
    ]);
    return {
      poGroups: PO_GROUPS,
      channels: channels.map((r) => text(r.channel)),
      brands: brands.map((r) => text(r.brand)),
      statuses: SKU_STATUSES,
    };
  }, ANALYTICS_LIMITS.OPTIONS_CACHE_SECONDS);
