import { OPW_COVER } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { logError } from '../../utils/classify-error';
import { eachCsvRow } from '../intransit/io';
import { istToday } from '../intransit/input-store';
import { dashDay } from '../intransit/dashboard/service';
import { getSnapshot, snapshotFile } from '../intransit/snapshot.service';
import type { ChannelOut } from './opw-dates';
import { drrChannel, drrToday } from './opw-drr';

/*
 * Days a channel's own stock lasts per SKU (2026-12-30, PM design P2 'Nykaa OOS in 7 d'): the channel's stock on hand + what
 * is on its way there (the in-transit reports' Sheet35(2), read only) / its DRR (opw-drr.ts). Under OPW_COVER.DAYS = the PO
 * is Critical and gets stock first (channelOutOf, used by the engine). No report, no sales or a channel without a stock file = no label, never an error.
 */

export interface ChannelStock { onHand: number; onWay: number }
export interface Cover { days: number; drr: number; onHand: number; onWay: number }
const key = (channel: string, sku: string) => `${channel.toLowerCase()}\u0001${sku.trim().toLowerCase()}`;

/** The rows of one Sheet35(2) added to `into` (pure). */
export const addStock = (csv: string, into: Map<string, ChannelStock>): void => {
  let at: Record<string, number> | null = null;
  eachCsvRow(csv, ',', (row) => {
    if (!at) { at = Object.fromEntries(row.map((h, i) => [h.replace(/^\uFEFF/, '').trim(), i])); return; }
    const channel = row[at['Channel Name']] ?? '', stock = row[at['Stock Type']] ?? '', units = Number(row[at['Final Units']]) || 0;
    if (!OPW_COVER.CHANNELS.includes(channel) || !units) return;
    const k = key(channel, row[at['Split2 SKU']] ?? '');
    const s = into.get(k) ?? { onHand: 0, onWay: 0 };
    if (stock === OPW_COVER.ON_HAND) s.onHand += units;
    else if (OPW_COVER.ON_WAY.includes(stock)) s.onWay += units;
    into.set(k, s);
  });
};

const readText = async (fileKey: string): Promise<string> => {
  const { body } = await snapshotFile(fileKey);
  const parts: Buffer[] = [];
  if (body) for await (const c of body) parts.push(Buffer.from(c as Uint8Array));
  return Buffer.concat(parts).toString('utf8');
};

let cache: { at: number; stock: Map<string, ChannelStock> } | null = null;
let loading: Promise<Map<string, ChannelStock>> | null = null;

const load = async (): Promise<Map<string, ChannelStock>> => {
  const today = istToday();
  const stock = new Map<string, ChannelStock>();
  // one report missing never hides the other one
  const files = await Promise.allSettled([getSnapshot(today).then((s) => s.files), dashDay(today).then((d) => d.b2b.files)]);
  for (const f of files) {
    if (f.status === 'rejected') { logError(LOG_SOURCE.APP, '[po-working] a channel stock report could not be read (days left not shown for its channels)', f.reason); continue; }
    const file = f.value.find((x) => x.name === OPW_COVER.SHEET);
    if (file) await readText(file.key).then((t) => addStock(t, stock)).catch((e) => logError(LOG_SOURCE.APP, '[po-working] channel stock sheet not read', e));
  }
  cache = { at: Date.now(), stock };
  return stock;
};
const channelStock = async (): Promise<Map<string, ChannelStock>> => {
  if (cache && Date.now() - cache.at < OPW_COVER.TTL_MS) return cache.stock;
  loading ??= load().finally(() => { loading = null; });
  return loading;
};
/** The label never holds up the panel: a first read slower than this = no days left this time (the read goes on for the next one). */
const stockInTime = (waitMs: number): Promise<Map<string, ChannelStock> | null> => new Promise((resolve) => {
  const t = setTimeout(() => resolve(null), waitMs);
  channelStock().then(resolve, () => resolve(null)).finally(() => clearTimeout(t));
});
/** Tests: the stock to use (null = read again). */
export const setChannelStock = (stock: Map<string, ChannelStock> | null): void => { cache = stock ? { at: Date.now(), stock } : null; };

/** Days left of these SKUs at a PO's channel; an SKU we know nothing about is not in the map. */
export const coverOf = async (poChannel: string | null, skus: string[], waitMs: number = OPW_COVER.WAIT_MS): Promise<Map<string, Cover>> => {
  const out = new Map<string, Cover>();
  const channel = OPW_COVER.PO_CHANNEL[poChannel ?? ''] ?? poChannel;
  if (!channel || !OPW_COVER.CHANNELS.includes(channel)) return out;
  try {
    const [stock, drr] = await Promise.all([stockInTime(waitMs), drrToday()]);
    if (!stock) return out;
    for (const sku of skus) {
      const s = stock.get(key(channel, sku));
      const rate = (drr.skus.get(sku.trim().toLowerCase())?.byChannel ?? [])
        .filter((c) => (OPW_COVER.SALES_CHANNEL[drrChannel(c.channel) ?? ''] ?? c.channel) === channel).reduce((a, c) => a + c.drr, 0);
      if (s && rate >= OPW_COVER.MIN_DRR) out.set(sku, { days: Math.floor((s.onHand + s.onWay) / rate), drr: Math.round(rate * 10) / 10, ...s });
    }
  } catch (e) { logError(LOG_SOURCE.APP, '[po-working] days left at the channel not worked out', e); }
  return out;
};

/** Which of these SKUs the channel runs out of within OPW_COVER.DAYS (the soonest one); null = none or not known. */
export const channelOutOf = async (poChannel: string | null, skus: string[]): Promise<ChannelOut | null> => {
  const low = [...await coverOf(poChannel, skus, OPW_COVER.ENGINE_WAIT_MS)].filter(([, c]) => c.days < OPW_COVER.DAYS)
    .sort(([a, x], [b, y]) => x.days - y.days || a.localeCompare(b));
  return low.length ? { sku: low[0][0], days: low[0][1].days, more: low.length - 1 } : null;
};
