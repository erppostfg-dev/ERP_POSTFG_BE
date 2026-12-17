import { AppDataSource } from '../../config/data-source';
import { OPW_DRR } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { log } from '../../utils/logger';
import { istToday } from '../intransit/input-store';
import { addDays } from './opw-open-pos';

/*
 * Open PO Working DRR, first version (user 2026-12-17): daily run rate per SKU = net units sold in the last 7 complete days / 7,
 * from the online sales table (rows with Status_Cal_flg = 1: sales plus cancels / returns as minus units; freebies are 0),
 * SKU = Listing_SKU (what the channel lists and orders), all channels together with a split per channel. Read only, read on
 * demand and kept for the IST day (one indexed query, ~1 s). Shown on the SKU short tab; the engine does not use it yet.
 */

export interface DrrSku { drr: number; units: number; byChannel: { channel: string; drr: number }[] }
export interface DrrAnswer { from: string; to: string; days: number; ok: boolean; error: string | null; skus: Map<string, DrrSku> }

let source: string = OPW_DRR.SOURCE;
/** Tests: read another table (same columns). */
export const setDrrSource = (table: string | null): void => { source = table ?? OPW_DRR.SOURCE; cache = null; };

/** Their channel name -> one name per channel (Hyphen twins and sub-channels merged; LEFT_OUT dropped). */
export const drrChannel = (raw: string): string | null => {
  let n = raw.trim();
  for (const s of OPW_DRR.BRAND_SUFFIXES) if (n.toLowerCase().endsWith(s.toLowerCase())) n = n.slice(0, -s.length).trim();
  n = OPW_DRR.CHANNEL_MERGE[n] ?? n;
  return OPW_DRR.LEFT_OUT.includes(n) ? null : n;
};

/** Rows (sku, their channel, net units over the window) -> DRR per SKU. Pure. */
export const drrFromRows = (rows: { sku: string; channel: string; units: number }[], days: number): Map<string, DrrSku> => {
  const acc = new Map<string, { units: number; ch: Map<string, number> }>();
  for (const r of rows) {
    const ch = drrChannel(r.channel);
    const sku = r.sku.trim();
    if (!ch || !sku) continue;
    const key = sku.toLowerCase();
    const a = acc.get(key) ?? { units: 0, ch: new Map<string, number>() };
    a.units += r.units; a.ch.set(ch, (a.ch.get(ch) ?? 0) + r.units);
    acc.set(key, a);
  }
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const out = new Map<string, DrrSku>();
  for (const [k, a] of acc) {
    const units = Math.max(0, a.units);
    out.set(k, {
      drr: r1(units / days), units,
      byChannel: [...a.ch].map(([channel, u]) => ({ channel, drr: r1(Math.max(0, u) / days) })).filter((c) => c.drr > 0).sort((x, y) => y.drr - x.drr),
    });
  }
  return out;
};

let cache: DrrAnswer | null = null;
let cacheDay = '';
let failLogged = '';

/** DRR of every SKU for today's window (last DAYS complete days). Never throws: a read failure = ok false, empty map. */
export const drrToday = async (today: string = istToday()): Promise<DrrAnswer> => {
  if (cache && cacheDay === today) return cache;
  const from = addDays(today, -OPW_DRR.DAYS), to = addDays(today, -1);
  try {
    const rows = await AppDataSource.query<{ sku: string; channel: string; units: unknown }[]>(
      `SELECT Listing_SKU sku, Channel channel, SUM(Units) units FROM ${source}
        WHERE Order_Date >= ? AND Order_Date < ? AND Status_Cal_flg = 1 AND Listing_SKU IS NOT NULL GROUP BY Listing_SKU, Channel`, [from, today]);
    cache = { from, to, days: OPW_DRR.DAYS, ok: true, error: null, skus: drrFromRows(rows.map((r) => ({ sku: String(r.sku), channel: String(r.channel ?? ''), units: Number(r.units) || 0 })), OPW_DRR.DAYS) };
    cacheDay = today;
    return cache;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    if (failLogged !== today) { failLogged = today; log.warn(LOG_SOURCE.APP, `OPW_DRR could not read the sales table ${source} (SKU short shows no DRR; needs SELECT on it)`, { error }); }
    return { from, to, days: OPW_DRR.DAYS, ok: false, error, skus: new Map() };
  }
};

/** Days the shelf lasts at this DRR (null = no sale in the window). */
export const coverDays = (onShelf: number, drr: number | null | undefined): number | null =>
  drr && drr > 0 ? Math.round((onShelf / drr) * 10) / 10 : null;
