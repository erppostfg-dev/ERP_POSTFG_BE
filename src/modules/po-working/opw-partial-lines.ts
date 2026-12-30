import { AppDataSource } from '../../config/data-source';
import { OPW_STOCK, TABLES } from '../../constants';
import { istToday } from '../intransit/input-store';
import { virtualStockRows } from './opw-engine.service';
import { enginePos, latestRun, skuNames } from './opw-sku-short';

/*
 * Open PO Working, 'Partial POs' board (2026-12-29, PM design P1 / P1b / P1d). READ ONLY. The short lines of the engine's
 * newest good run, so the screen can group the POs it shows by SKU and by transfer route with the engine's own numbers
 * (nothing is worked out again here). One line = an SKU of a PO the shelf does not cover in full (remaining > now).
 *   lines   what the PO needs, has on the shelf, gets before its dispatch (coming) and from which warehouse (transfers)
 *   inward  stock on its way per warehouse x SKU that no PO of the run uses yet (left), with the next day it comes
 *   spare   units on the shelf beyond what every open PO of that warehouse needs of the SKU
 */

type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : txt(v) ? txt(v).slice(0, 10) : null);
const key = (warehouse: string, sku: string) => `${warehouse}\u0001${sku}`;

interface Inward { warehouse: string; sku: string; day: string; qty: number; left: number }

/** GET /po-working/partial-lines */
export const listPartialLines = async () => {
  const run = await latestRun();
  if (!run) return { run: null, lines: [], names: {}, inward: [], spare: [] };
  const today = istToday();
  const loadId = num(run.load_id), dataDay = day(run.data_day) ?? today;
  const pos = await enginePos(num(run.id));
  const need = new Map<string, number>(); // every open PO, short or not
  const used = new Map<string, number>(); // coming stock the plan already gives to a PO
  for (const p of pos) for (const l of p.lines) {
    const k = key(p.warehouse, l.sku);
    need.set(k, (need.get(k) ?? 0) + l.remaining);
    used.set(k, (used.get(k) ?? 0) + l.coming.filter((c) => c.what === 'purchase' || c.what === 'virtual').reduce((s, c) => s + c.qty, 0));
  }
  const lines = pos.flatMap((p) => p.lines.filter((l) => l.remaining > l.now).map((l) => ({
    uid: p.uid, warehouse: p.warehouse, sku: l.sku, remaining: l.remaining, now: l.now, unitPrice: l.unitPrice,
    coming: l.coming.reduce((s, c) => s + c.qty, 0), transfers: l.transfers,
  })));
  const skus = [...new Set(lines.map((l) => l.sku))];
  if (!skus.length) return { run: { id: num(run.id), dataDay }, lines, names: {}, inward: [], spare: [] };

  const short = new Set(skus);
  const mothers = new Set(pos.map((p) => p.warehouse));
  const ph = skus.map(() => '?').join(',');
  const [names, shelf, purchases, virtual] = await Promise.all([
    skuNames(loadId, skus),
    AppDataSource.query<Raw[]>(
      `SELECT facility_code w, sku_code s, SUM(GREATEST(qty - blocked_qty, 0)) q FROM ${TABLES.OPW_STOCK_BATCHES}
        WHERE load_id = ? AND kind = ? AND (expiry_date IS NULL OR expiry_date >= ?) AND sku_code IN (${ph}) GROUP BY facility_code, sku_code`,
      [loadId, OPW_STOCK.KIND.USABLE, dataDay, ...skus]),
    AppDataSource.query<Raw[]>(
      `SELECT facility_code w, sku_code s, DATE_FORMAT(MIN(delivery_date), '%Y-%m-%d') d, SUM(pending_qty) q FROM ${TABLES.OPW_PURCHASE_LINES}
        WHERE load_id = ? AND delivery_date >= ? AND pending_qty > 0 AND sku_code IN (${ph}) GROUP BY facility_code, sku_code`, [loadId, dataDay, ...skus]),
    virtualStockRows(),
  ]);

  const inward = new Map<string, Inward>();
  const add = (warehouse: string, sku: string, d: string, qty: number) => {
    const k = key(warehouse, sku);
    const cur = inward.get(k) ?? { warehouse, sku, day: d, qty: 0, left: 0 };
    cur.qty += qty;
    if (d < cur.day) cur.day = d;
    inward.set(k, cur);
  };
  for (const r of purchases) add(txt(r.w), txt(r.s), txt(r.d), num(r.q));
  for (const v of virtual) if (v.isActive && v.receivedBy >= today && short.has(v.sku)) add(v.warehouse, v.sku, v.receivedBy, v.qty);
  for (const [k, x] of inward) x.left = Math.max(0, x.qty - (used.get(k) ?? 0));

  const spare = shelf.map((r) => ({ warehouse: txt(r.w), sku: txt(r.s), qty: num(r.q) - (need.get(key(txt(r.w), txt(r.s))) ?? 0) }))
    .filter((x) => x.qty > 0 && mothers.has(x.warehouse));
  return { run: { id: num(run.id), dataDay }, lines, names: Object.fromEntries(names), inward: [...inward.values()], spare };
};
