import { AppDataSource } from '../../config/data-source';
import { TABLES } from '../../constants/db';
import { REPUNCH_COPY_HEALTH as H, REPUNCH_SOURCE, REPUNCH_STATUS } from '../../constants/d2c-repunch';

/*
 * Checks on the night copy (2026-12-17, port of his verify_snapshot.py): every one is a fact the pages depend on, and
 * several are bugs he found the hard way (padded order codes, a stray third `source` value, repunches lost by the
 * sale-order export, couriers missing from the group master). Run after each applied copy (saved with the copy state,
 * failures logged as warnings) and readable any time. Read only, a handful of grouped queries.
 * Volume floors (his 79,487 repunches) are NOT checked: our copy starts from 1 Jul, not his full history.
 */

export interface HealthCheck { key: string; label: string; ok: boolean; detail: string }
export interface CopyHealth { at: string; ok: boolean; checks: HealthCheck[]; notes: string[] }

type Row = Record<string, unknown>;
const num = (v: unknown) => Number(v ?? 0) || 0;
const O = TABLES.D2C_REPUNCH_ORDERS;

export const checkCopyHealth = async (): Promise<CopyHealth> => {
  const q = async (sql: string, p: unknown[] = []) => (await AppDataSource.query<Row[]>(sql, p))[0] ?? {};
  const [vol, srcRows, originRows, groups, ship, refunds, unmapped] = await Promise.all([
    q(`SELECT COUNT(*) n, SUM(display_order_code <> TRIM(display_order_code)) padded, SUM(origin = 'tracking') recovered,
         SUM(rp_awb IS NULL OR rp_awb = '') no_awb, SUM(rp_status = ?) delivered, SUM(rp_status = ?) rto,
         SUM(orig_courier_group IS NOT NULL) orig_grouped, COUNT(DISTINCT reason) reasons FROM ${O}`, [REPUNCH_STATUS.DELIVERED, REPUNCH_STATUS.RTO]),
    AppDataSource.query<Row[]>(`SELECT DISTINCT source FROM ${O} WHERE source IS NOT NULL`),
    AppDataSource.query<Row[]>(`SELECT DISTINCT origin FROM ${O} WHERE origin IS NOT NULL`),
    q(`SELECT COUNT(DISTINCT rp_courier_group) n FROM ${O} WHERE rp_courier_group IS NOT NULL AND rp_courier_group <> 'Unmapped'`),
    q(`SELECT COUNT(*) n FROM ${TABLES.D2C_REPUNCH_TRACKING}`),
    q(`SELECT COUNT(*) n FROM ${TABLES.D2C_REPUNCH_REFUNDS}`),
    q(`SELECT COUNT(*) n FROM ${TABLES.D2C_REPUNCH_TRACKING} WHERE courier_group = 'Unmapped' AND courier_detail IS NOT NULL AND TRIM(courier_detail) <> ''`),
  ]);
  const n = num(vol.n);
  const checks: HealthCheck[] = [];
  const notes: string[] = [];
  const add = (key: string, label: string, ok: boolean, detail: string) => checks.push({ key, label, ok, detail });

  add('volume', 'Repunches copied', n > 0, `${n} repunches`);
  add('tracking', 'Courier rows copied', num(ship.n) > 0, `${num(ship.n)} rows`);
  add('refunds', 'Refunds copied', num(refunds.n) > 0, `${num(refunds.n)} refund keys`);
  add('padded', 'No order codes with spaces around them', num(vol.padded) === 0, `${num(vol.padded)} padded`);
  const sources = srcRows.map((r) => String(r.source));
  const allowed: string[] = Object.values(REPUNCH_SOURCE);
  add('source', 'Punched via is only pipeline / other', sources.every((s) => allowed.includes(s)), sources.sort().join(', ') || '—');
  const origins = originRows.map((r) => String(r.origin));
  add('origin', 'Rows come from sale orders or tracking only', origins.every((o) => o === 'sale_orders' || o === 'tracking'), origins.sort().join(', ') || '—');
  add('groups', `At least ${H.MIN_COURIER_GROUPS} courier groups`, num(groups.n) >= H.MIN_COURIER_GROUPS, `${num(groups.n)} groups`);
  add('orig_groups', 'Original side grouped too', n === 0 || num(vol.orig_grouped) > 0, `${num(vol.orig_grouped)} rows`);
  const noAwbPct = n ? (100 * num(vol.no_awb)) / n : 0;
  add('no_awb', `Repunches with no AWB under ${H.NO_AWB_PCT_MAX}%`, noAwbPct <= H.NO_AWB_PCT_MAX, `${noAwbPct.toFixed(1)}% (${num(vol.no_awb)})`);
  const closed = num(vol.delivered) + num(vol.rto);
  const deliveredPct = closed ? (100 * num(vol.delivered)) / closed : 0;
  // A thin copy (first nights) says nothing about the rate: only judged from MIN_CLOSED closed repunches up.
  if (closed >= H.MIN_CLOSED) add('delivered', `Delivered rate at least ${H.DELIVERED_PCT_MIN}%`, deliveredPct >= H.DELIVERED_PCT_MIN, `${deliveredPct.toFixed(1)}% of ${closed}`);
  else notes.push(`Delivered rate not judged yet: ${closed} closed repunches (needs ${H.MIN_CLOSED}).`);
  if (num(unmapped.n)) notes.push(`${num(unmapped.n)} courier rows have a courier not in the courier group master (shown as Unmapped).`);
  if (num(vol.recovered)) notes.push(`${num(vol.recovered)} repunches recovered from courier tracking (missing from the sale-order export).`);
  if (num(vol.reasons) < H.MIN_REASONS) notes.push(`Only ${num(vol.reasons)} different reasons: has the old sheet's history been imported?`);
  return { at: new Date().toISOString(), ok: checks.every((c) => c.ok), checks, notes };
};
