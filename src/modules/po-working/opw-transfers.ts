import { AppDataSource } from '../../config/data-source';
import { OPW_STOCK, OPW_TRANSFERS, TABLES } from '../../constants';
import { istToday } from '../intransit/input-store';
import { transferDaysOf } from './opw-engine';
import { addDays } from './opw-open-pos';
import { readOpwSettings } from './opw-settings.service';
import { enginePos, latestRun } from './opw-sku-short';

/*
 * Open PO Working rollout item 8 (2026-12-16, user: build what we can without anyone): the Transfers tab. READ ONLY.
 * Every transfer the engine's newest good run planned (a PO line's transfers: from warehouse + qty), rolled up to one
 * row per lane (from -> to) x SKU: units, POs covered, value saved (PO price, GMV at MRP), arrives by (today + the pair's
 * transfer days, else the setting) against the earliest PO's last dispatch day, and what the source keeps after its own
 * POs and every transfer out. Creating the D2C internal transfer from a row waits for the D2C module's owner (status stays
 * 'suggested').
 */

type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : txt(v) ? txt(v).slice(0, 10) : null);
const r2 = (n: number) => Math.round(n * 100) / 100;
const k2 = (a: string, b: string) => `${a}\u0001${b}`;

interface RowPo { uid: number; poNumber: string; channel: string | null; lastDispatch: string | null; qty: number }
interface Acc { from: string; to: string; sku: string; qty: number; value: number; gmv: number; firstDispatch: string | null; pos: Map<number, RowPo> }

/** GET /po-working/transfers */
export const listTransfers = async () => {
  const today = istToday();
  const run = await latestRun();
  if (!run) return { today, run: null, rows: [], lanes: 0 };
  const runId = num(run.id), loadId = num(run.load_id), dataDay = day(run.data_day) ?? today;
  const runOut = { id: runId, runDay: day(run.run_day), dataDay };
  const pos = await enginePos(runId);

  const acc = new Map<string, Acc>();
  const usedAtSource = new Map<string, number>(); // warehouse x SKU: own POs' shelf use + every transfer out
  const use = (wh: string, sku: string, q: number) => usedAtSource.set(k2(wh, sku), (usedAtSource.get(k2(wh, sku)) ?? 0) + q);
  for (const p of pos) {
    for (const l of p.lines) {
      use(p.warehouse, l.sku, Math.max(0, l.now));
      for (const t of l.transfers) {
        if (!(t.qty > 0) || !t.from) continue;
        use(t.from, l.sku, t.qty);
        const key = `${t.from}\u0001${p.warehouse}\u0001${l.sku}`;
        const a = acc.get(key) ?? { from: t.from, to: p.warehouse, sku: l.sku, qty: 0, value: 0, gmv: 0, firstDispatch: null, pos: new Map<number, RowPo>() };
        a.qty += t.qty; a.value += t.qty * l.unitPrice; a.gmv += t.qty * (l.mrp ?? 0);
        if (p.lastDispatch && (!a.firstDispatch || p.lastDispatch < a.firstDispatch)) a.firstDispatch = p.lastDispatch;
        const rp = a.pos.get(p.uid) ?? { uid: p.uid, poNumber: p.poNumber, channel: p.channel, lastDispatch: p.lastDispatch, qty: 0 };
        rp.qty += t.qty;
        a.pos.set(p.uid, rp);
        acc.set(key, a);
      }
    }
  }
  const list = [...acc.values()];
  if (!list.length) return { today, run: runOut, rows: [], lanes: 0 };

  // shelf stock at the sources, product names, transfer days per pair
  const skus = [...new Set(list.map((a) => a.sku))];
  const ph = skus.map(() => '?').join(',');
  const shelf = new Map<string, number>();
  for (const r of await AppDataSource.query<Raw[]>(
    `SELECT facility_code w, sku_code s, SUM(GREATEST(qty - blocked_qty, 0)) q FROM ${TABLES.OPW_STOCK_BATCHES}
      WHERE load_id = ? AND kind = ? AND (expiry_date IS NULL OR expiry_date >= ?) AND sku_code IN (${ph}) GROUP BY facility_code, sku_code`,
    [loadId, OPW_STOCK.KIND.USABLE, dataDay, ...skus])) shelf.set(k2(txt(r.w), txt(r.s)), num(r.q));
  const names = new Map<string, string>();
  for (const r of await AppDataSource.query<Raw[]>(
    `SELECT pep_code s, MAX(product_name) n FROM ${TABLES.MASTER_SKUS} WHERE pep_code IN (${ph}) GROUP BY pep_code`, skus)) names.set(txt(r.s), txt(r.n));
  const settings = await readOpwSettings();
  const pairRows = await AppDataSource.query<Raw[]>(
    `SELECT a.code f, b.code t, x.days d FROM ${TABLES.OPW_TRANSFER_DAYS} x JOIN ${TABLES.MASTER_FACILITIES} a ON a.id = x.from_facility_id
       JOIN ${TABLES.MASTER_FACILITIES} b ON b.id = x.to_facility_id WHERE x.is_active = 1 AND x.days IS NOT NULL`);
  const transferPairs = new Map<string, number>(pairRows.map((r) => [`${txt(r.f)}${txt(r.t)}`, num(r.d)]));
  const engineSettings = { transferDays: settings.transferDays, recallCostPerUnit: settings.recallCostPerUnit };

  const rows = list.map((a) => {
    const days = transferDaysOf({ settings: engineSettings, transferPairs }, a.from, a.to);
    const arrivesBy = addDays(today, days);
    const rowPos = [...a.pos.values()].sort((x, y) => (x.lastDispatch ?? '9999').localeCompare(y.lastDispatch ?? '9999') || y.qty - x.qty);
    const shelfAtSource = shelf.get(k2(a.from, a.sku)) ?? 0;
    return {
      from: a.from, to: a.to, sku: a.sku, productName: names.get(a.sku) || null, qty: a.qty,
      poCount: rowPos.length, pos: rowPos.slice(0, OPW_TRANSFERS.MAX_POS_PER_ROW),
      channels: [...new Set(rowPos.map((p) => p.channel).filter((c): c is string => !!c))],
      valueSaved: r2(a.value), gmvSaved: r2(a.gmv), transferDays: days, arrivesBy, firstDispatch: a.firstDispatch,
      onTime: !a.firstDispatch || arrivesBy <= a.firstDispatch,
      shelfAtSource, leftAtSource: shelfAtSource - (usedAtSource.get(k2(a.from, a.sku)) ?? 0),
      status: OPW_TRANSFERS.STATUS.SUGGESTED,
    };
  }).sort((x, y) => y.valueSaved - x.valueSaved || x.from.localeCompare(y.from) || x.sku.localeCompare(y.sku));
  return { today, run: runOut, rows, lanes: new Set(rows.map((r) => `${r.from}>${r.to}`)).size };
};
