import { AppDataSource } from '../../config/data-source';
import { cached } from '../cache/cache.service';
import { CACHE_NS } from '../../constants/cache';
import {
  ANALYTICS_VIEW, INSIGHTS, INSIGHTS_LIVE, INSIGHTS_PART, InsightsPart, PRICE_DIFF_FIELD, SKU_STATUS, TABLES, UPLOAD_STATUS,
} from '../../constants';
import {
  base, BRAND_SQL, cacheSecondsFor, channelRows, Measures, measures, MEASURES_SQL, monthBefore, num, PoReceivedFilters, skuRows, text,
} from './po-received';

/*
 * Operations Analytics -> Insights (2026-12-15, user): the numbers behind the plain-language cards. Read only. Three
 * parts (growth / risk / speed), each cached on its own per filter set (60 s, past periods 1 h) so the screen asks for a
 * section only when it scrolls into view. Same 'received' rules as po-received (PO date, Inactive copies out, D2C only
 * once in Uniware). Fill rate is NOT here: dispatched qty is not filled on POST_FG lines yet (dev 0 of 20K, 2026-12-15).
 * The heavy all-year calculations are done once a night instead (night.ts).
 */

type Raw = Record<string, unknown>;
export type InsightFilters = Pick<PoReceivedFilters, 'from' | 'to' | 'poGroup' | 'channel' | 'brand'>;
const full = (f: InsightFilters, from = f.from, to = f.to): PoReceivedFilters => ({ ...f, from, to, view: ANALYTICS_VIEW.CHANNEL, sku: [], status: [] });

export interface Mover { name: string; label: string | null; now: number; before: number; change: number; pct: number | null }
export interface BigPo { uid: number; poNumber: string; channel: string; poDate: string | null; facility: string | null; poValue: number; qty: number }
export interface Growth {
  monthly: (Measures & { month: string })[];
  channelMonths: { channel: string; month: string; poValue: number }[];
  brands: (Measures & { brand: string })[];
  channels: { risers: Mover[]; fallers: Mover[]; top: Mover[] };
  skus: { risers: Mover[]; fallers: Mover[]; top: Mover[] };
  warehouses: (Measures & { facility: string })[];
  bigPos: BigPo[];
}
export interface Risk {
  cancelled: { pos: number; poValue: number; share: number; byChannel: { channel: string; pos: number; poValue: number }[] };
  discontinued: { skus: number; poValue: number; qty: number; top: { sku: string; name: string | null; poValue: number; qty: number; channels: number }[] };
  price: { lines: number; pos: number; gap: number; byChannel: { channel: string; lines: number; gap: number }[]; top: { sku: string; name: string | null; gap: number; lines: number }[] };
}
export interface Speed {
  speed: { pos: number; medianHours: number | null; fast: number; slow: number; byChannel: { channel: string; pos: number; medianHours: number; slow: number }[] };
  review: { uploads: number; reviewed: number; byReason: { reason: string; pos: number }[]; byChannel: { channel: string; uploads: number; reviewed: number }[] };
}
/** One part (?part=) or all of them; period / previous always. */
export type InsightsAnswer = { period: { from: string; to: string }; previous: { from: string; to: string } } & Partial<Growth & Risk & Speed>;

const firstOfMonth = (d: string, back: number) => {
  const [y, m] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 10);
};
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return Math.round((s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2) * 10) / 10;
};
const day = (v: unknown): string | null => {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return typeof v === 'string' && v ? v.slice(0, 10) : null;
};

const movers = (now: Raw[], before: Raw[], key: string, label?: string) => {
  const prev = new Map(before.map((r) => [text(r[key]), num(r.poValue)]));
  const seen = new Set<string>();
  const all: Mover[] = now.map((r) => {
    const name = text(r[key]);
    seen.add(name);
    const b = prev.get(name) ?? 0;
    const n = num(r.poValue);
    return { name, label: label ? (r[label] as string | null) ?? null : null, now: n, before: b, change: Math.round(n - b), pct: b ? Math.round(((n - b) / b) * 1000) / 10 : null };
  });
  for (const r of before) {
    const name = text(r[key]);
    if (!seen.has(name)) all.push({ name, label: label ? (r[label] as string | null) ?? null : null, now: 0, before: num(r.poValue), change: -Math.round(num(r.poValue)), pct: -100 });
  }
  const big = all.filter((m) => Math.max(m.now, m.before) >= INSIGHTS.MOVER_MIN_VALUE);
  return {
    risers: big.filter((m) => m.change > 0).sort((a, b) => b.change - a.change).slice(0, INSIGHTS.MOVERS),
    fallers: big.filter((m) => m.change < 0).sort((a, b) => a.change - b.change).slice(0, INSIGHTS.MOVERS),
    top: [...all].sort((a, b) => b.now - a.now).slice(0, INSIGHTS.TOP_SKUS),
  };
};

/** Rows of other tables (uploads / price lines) whose PO is one of the period's received POs. */
const poScope = (f: InsightFilters, uidSql: string) => {
  const b = base(full(f), f.from, f.to);
  return { sql: `${uidSql} IN (SELECT DISTINCT po.uid ${b.sql})`, params: b.params };
};

const growth = async (f: InsightFilters): Promise<Growth> => {
  const months = base(full(f), firstOfMonth(f.to, INSIGHTS.MONTHS - 1), f.to);
  const now = base(full(f), f.from, f.to);
  const pFrom = monthBefore(f.from);
  const pTo = monthBefore(f.to);
  const [monthly, cm, brands, chNow, chBefore, skNow, skBefore, wh, big] = await Promise.all([
    AppDataSource.query<Raw[]>(`SELECT DATE_FORMAT(po.poDate, '%Y-%m') AS month, ${MEASURES_SQL} ${months.sql} GROUP BY month ORDER BY month`, months.params),
    AppDataSource.query<Raw[]>(
      `SELECT COALESCE(po.channel, '') AS channel, DATE_FORMAT(po.poDate, '%Y-%m') AS month, COALESCE(SUM(d.poValue), 0) AS poValue
       ${months.sql} GROUP BY channel, month`, months.params),
    AppDataSource.query<Raw[]>(`SELECT COALESCE(${BRAND_SQL}, '(no brand)') AS brand, ${MEASURES_SQL} ${now.sql} GROUP BY brand ORDER BY poValue DESC`, now.params),
    channelRows(full(f), f.from, f.to), channelRows(full(f), pFrom, pTo),
    skuRows(full(f), f.from, f.to), skuRows(full(f), pFrom, pTo),
    // which warehouse the POs go out from (the PO's facility)
    AppDataSource.query<Raw[]>(
      `SELECT COALESCE(NULLIF(TRIM(po.facility), ''), '(no warehouse)') AS facility, ${MEASURES_SQL} ${now.sql} GROUP BY facility ORDER BY poValue DESC`, now.params),
    AppDataSource.query<Raw[]>(
      `SELECT po.uid AS uid, MAX(po.poNumber) AS poNumber, MAX(po.channel) AS channel, MAX(po.poDate) AS poDate, MAX(po.facility) AS facility,
         COALESCE(SUM(d.poValue), 0) AS poValue, COALESCE(SUM(d.qty), 0) AS qty
       ${now.sql} GROUP BY po.uid ORDER BY poValue DESC LIMIT ${INSIGHTS_LIVE.BIG_POS}`, now.params),
  ]);
  return {
    monthly: monthly.map((r) => ({ month: text(r.month), ...measures(r) })),
    channelMonths: cm.map((r) => ({ channel: text(r.channel), month: text(r.month), poValue: num(r.poValue) })),
    brands: brands.map((r) => ({ brand: text(r.brand), ...measures(r) })),
    channels: movers(chNow, chBefore, 'channel'),
    skus: movers(skNow, skBefore, 'skuCode', 'skuName'),
    warehouses: wh.map((r) => ({ facility: text(r.facility), ...measures(r) })),
    bigPos: big.map((r) => ({
      uid: num(r.uid), poNumber: text(r.poNumber), channel: text(r.channel), poDate: day(r.poDate),
      facility: (r.facility as string | null) ?? null, poValue: num(r.poValue), qty: num(r.qty),
    })),
  };
};

const risk = async (f: InsightFilters): Promise<Risk> => {
  const now = base(full(f), f.from, f.to);
  const pp = poScope(f, 'p.po_uid');
  const [cancelled, chNow, skNow, pCh, pSku] = await Promise.all([
    // cancelled: planning says Cancelled, or Uniware's own status is CANCELLED
    AppDataSource.query<Raw[]>(
      `SELECT COALESCE(po.channel, '') AS channel, COUNT(DISTINCT po.uid) AS pos, COALESCE(SUM(d.poValue), 0) AS poValue ${now.sql}
         AND (po.statusPlanning = ? OR po.uniwareStatus LIKE ?)
       GROUP BY channel ORDER BY poValue DESC`, [...now.params, INSIGHTS.CANCELLED_PLANNING, `${INSIGHTS.CANCELLED_UNIWARE_PREFIX}%`]),
    channelRows(full(f), f.from, f.to),
    skuRows(full(f), f.from, f.to),
    // price: lines where the channel's price differed and we kept ours (difference = channel - ours, per unit)
    AppDataSource.query<Raw[]>(
      `SELECT p.channel AS channel, COUNT(*) AS n, COUNT(DISTINCT p.po_uid) AS pos, COALESCE(SUM(p.difference * COALESCE(p.qty, 0)), 0) AS gap
       FROM ${TABLES.PO_PRICE_DIFFERENCES} p WHERE p.field = ? AND ${pp.sql} GROUP BY p.channel ORDER BY gap`, [PRICE_DIFF_FIELD.PRICE, ...pp.params]),
    AppDataSource.query<Raw[]>(
      `SELECT p.pep_code AS sku, MAX(p.product_name) AS name, COUNT(*) AS n, COALESCE(SUM(p.difference * COALESCE(p.qty, 0)), 0) AS gap
       FROM ${TABLES.PO_PRICE_DIFFERENCES} p WHERE p.field = ? AND ${pp.sql} GROUP BY p.pep_code ORDER BY ABS(gap) DESC LIMIT ${INSIGHTS.TOP_SKUS}`,
      [PRICE_DIFF_FIELD.PRICE, ...pp.params]),
  ]);
  const totalValue = chNow.reduce((t, r) => t + num(r.poValue), 0);
  const cancelValue = cancelled.reduce((t, r) => t + num(r.poValue), 0);
  const disc = skNow.filter((r) => text(r.status) === SKU_STATUS.DISCONTINUED);
  return {
    cancelled: {
      pos: cancelled.reduce((t, r) => t + num(r.pos), 0), poValue: cancelValue,
      share: totalValue ? Math.round((cancelValue / totalValue) * 1000) / 10 : 0,
      byChannel: cancelled.map((r) => ({ channel: text(r.channel), pos: num(r.pos), poValue: num(r.poValue) })),
    },
    discontinued: {
      skus: disc.length, poValue: disc.reduce((t, r) => t + num(r.poValue), 0), qty: disc.reduce((t, r) => t + num(r.qty), 0),
      top: disc.slice(0, INSIGHTS.TOP_SKUS).map((r) => ({
        sku: text(r.skuCode), name: (r.skuName as string | null) ?? null, poValue: num(r.poValue), qty: num(r.qty), channels: num(r.channels),
      })),
    },
    price: {
      lines: pCh.reduce((t, r) => t + num(r.n), 0), pos: pCh.reduce((t, r) => t + num(r.pos), 0),
      gap: Math.round(pCh.reduce((t, r) => t + num(r.gap), 0)),
      byChannel: pCh.map((r) => ({ channel: text(r.channel), lines: num(r.n), gap: Math.round(num(r.gap)) })),
      top: pSku.map((r) => ({ sku: text(r.sku), name: (r.name as string | null) ?? null, gap: Math.round(num(r.gap)), lines: num(r.n) })),
    },
  };
};

const speed = async (f: InsightFilters): Promise<Speed> => {
  // speed: PO email (or upload) -> sale order, one row per completed upload of the period's POs
  const sc = poScope(f, 'u.po_uid');
  const [sp, reasons, reviewBy] = await Promise.all([
    AppDataSource.query<Raw[]>(
      `SELECT u.channel AS channel, TIMESTAMPDIFF(MINUTE, COALESCE(u.email_received_at, u.created_at), u.completed_at) / 60 AS hours
       FROM ${TABLES.PO_UPLOADS} u WHERE u.status = ? AND u.completed_at IS NOT NULL AND ${sc.sql}`, [UPLOAD_STATUS.COMPLETED, ...sc.params]),
    // review: uploads that needed a person, and why (one count per PO per reason)
    AppDataSource.query<Raw[]>(
      `SELECT i.issue_type AS reason, COUNT(DISTINCT i.upload_id) AS pos FROM ${TABLES.PO_ISSUES} i JOIN ${TABLES.PO_UPLOADS} u ON u.id = i.upload_id
       WHERE ${sc.sql} GROUP BY i.issue_type ORDER BY pos DESC`, sc.params),
    AppDataSource.query<Raw[]>(
      `SELECT u.channel AS channel, COUNT(*) AS uploads, SUM(EXISTS (SELECT 1 FROM ${TABLES.PO_ISSUES} i WHERE i.upload_id = u.id)) AS reviewed
       FROM ${TABLES.PO_UPLOADS} u WHERE ${sc.sql} GROUP BY u.channel ORDER BY reviewed DESC`, sc.params),
  ]);
  const hours = sp.map((r) => ({ channel: text(r.channel), h: Math.max(0, num(r.hours)) }));
  const speedBy = [...new Set(hours.map((x) => x.channel))].map((channel) => {
    const hs = hours.filter((x) => x.channel === channel).map((x) => x.h);
    return { channel, pos: hs.length, medianHours: median(hs) ?? 0, slow: hs.filter((h) => h > INSIGHTS.SLOW_HOURS).length };
  }).sort((a, b) => b.medianHours - a.medianHours);
  return {
    speed: {
      pos: hours.length, medianHours: median(hours.map((x) => x.h)),
      fast: hours.filter((x) => x.h <= INSIGHTS.FAST_HOURS).length, slow: hours.filter((x) => x.h > INSIGHTS.SLOW_HOURS).length, byChannel: speedBy,
    },
    review: {
      uploads: reviewBy.reduce((t, r) => t + num(r.uploads), 0), reviewed: reviewBy.reduce((t, r) => t + num(r.reviewed), 0),
      byReason: reasons.map((r) => ({ reason: text(r.reason), pos: num(r.pos) })),
      byChannel: reviewBy.map((r) => ({ channel: text(r.channel), uploads: num(r.uploads), reviewed: num(r.reviewed) })),
    },
  };
};

const PARTS: Record<InsightsPart, (f: InsightFilters) => Promise<Growth | Risk | Speed>> = {
  [INSIGHTS_PART.GROWTH]: growth,
  [INSIGHTS_PART.RISK]: risk,
  [INSIGHTS_PART.SPEED]: speed,
};
const partCached = (f: InsightFilters, part: InsightsPart) =>
  cached(CACHE_NS.ANALYTICS, `insights:${part}:${JSON.stringify(f)}`, () => PARTS[part](f), cacheSecondsFor(f.to));

/** One part (each section of the screen asks for its own when it scrolls into view) or all three. */
export const insights = async (f: InsightFilters, part?: InsightsPart): Promise<InsightsAnswer> => {
  const parts = part ? [part] : (Object.keys(PARTS) as InsightsPart[]);
  const answers = await Promise.all(parts.map((p) => partCached(f, p)));
  return Object.assign(
    { period: { from: f.from, to: f.to }, previous: { from: monthBefore(f.from), to: monthBefore(f.to) } },
    ...answers,
  ) as InsightsAnswer;
};
