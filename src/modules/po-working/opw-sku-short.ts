import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, OPW_ENGINE, OPW_SKU_SHORT, OPW_STOCK, TABLES, type OpwSkuWindow } from '../../constants';
import { appError } from '../../utils/AppError';
import { istToday } from '../intransit/input-store';
import { virtualStockRows } from './opw-engine.service';
import { coverDays, drrToday } from './opw-drr';
import { addDays } from './opw-open-pos';

/*
 * Open PO Working step 5 (2026-12-07): SKU short. READ ONLY. Per MOTHER warehouse x SKU, from the engine's newest good
 * run (opw_engine_pos: each PO's lines with what it got from the shelf / coming stock / virtual stock / a transfer and
 * what is still short), so this tab and the PO level always show the same numbers. Windows by the PO's last dispatch day
 * (OPW_SKU_SHORT). A row = an SKU whose shelf stock does not cover what the POs in the window still need. + the
 * warehouse's stock on the shelf (the run's stock load), Uniware purchase orders next / late, the planners' virtual stock
 * entry and remark, and a recommended action in plain words.
 */

type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : txt(v) ? txt(v).slice(0, 10) : null);
const k2 = (a: string, b: string) => `${a}\u0001${b}`;
const r2 = (n: number) => Math.round(n * 100) / 100;
const jsonOf = <T>(v: unknown, fallback: T): T => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') { try { return JSON.parse(v) as T; } catch { return fallback; } }
  return v as T;
};
const tableExists = async (name: string) => num((await AppDataSource.query<{ n: number }[]>(
  'SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]))[0]?.n) > 0;

interface Line { sku: string; remaining: number; cancelChosen?: boolean; unitPrice: number; mrp?: number | null; now: number; coming: { day: string; qty: number; what: string; ref: string | null }[]; transfers: { from: string; qty: number }[]; short: number }
interface EnginePo { id: number; uid: number; poNumber: string; channel: string | null; warehouse: string; tag: string; lastDispatch: string | null; lines: Line[] }

const W = OPW_SKU_SHORT.WINDOW;
const WINDOWS = Object.values(W) as string[];
const windowOf = (raw: unknown): OpwSkuWindow => {
  const v = txt(raw) || W.ALL;
  if (!WINDOWS.includes(v)) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'window', code: 'FIELD_NOT_ONE_OF', message: `window must be one of ${WINDOWS.join(', ')}` }]);
  return v as OpwSkuWindow;
};
/** Is a PO (by its last dispatch day) in the window? No date = only in "all". */
const inWindow = (w: OpwSkuWindow, ld: string | null, today: string) => {
  if (w === W.ALL) return true;
  if (!ld) return false;
  const weekEnd = addDays(today, OPW_SKU_SHORT.WEEK_DAYS - 1);
  return w === W.WEEK ? ld <= weekEnd : ld > weekEnd && ld <= addDays(today, 2 * OPW_SKU_SHORT.WEEK_DAYS - 1);
};

export const latestRun = async () => (await AppDataSource.query<Raw[]>(
  `SELECT id, load_id, DATE_FORMAT(run_day, '%Y-%m-%d') run_day, DATE_FORMAT(data_day, '%Y-%m-%d') data_day FROM ${TABLES.OPW_ENGINE_RUNS} WHERE status = ? ORDER BY id DESC LIMIT 1`,
  [OPW_ENGINE.STATUS.DONE]))[0];

/** Every PO of the run that still needs the warehouse (not done / not a mother warehouse), in the engine's order; `uids` = only these. */
export const enginePos = async (runId: number, only?: { warehouse: string; sku: string }, uids?: number[]): Promise<EnginePo[]> => {
  if (uids && !uids.length) return [];
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT e.id, e.po_uid, e.po_number, e.facility_code, e.tag, p.channel, JSON_UNQUOTE(JSON_EXTRACT(e.detail, '$.lastDispatch')) ld, JSON_EXTRACT(e.detail, '$.lines') ln
       FROM ${TABLES.OPW_ENGINE_POS} e LEFT JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = e.po_uid
      WHERE e.run_id = ? AND e.tag NOT IN (${OPW_SKU_SHORT.SKIP_TAGS.map(() => '?').join(',')})${only ? ' AND BINARY e.facility_code = ?' : ''}${uids ? ` AND e.po_uid IN (${uids.map(() => '?').join(',')})` : ''}
      ORDER BY e.id`, [runId, ...OPW_SKU_SHORT.SKIP_TAGS, ...(only ? [only.warehouse] : []), ...(uids ?? [])]);
  return rows.map((r) => ({
    id: num(r.id), uid: num(r.po_uid), poNumber: txt(r.po_number), channel: r.channel === null ? null : txt(r.channel), warehouse: txt(r.facility_code), tag: txt(r.tag),
    lastDispatch: r.ld === null || r.ld === 'null' ? null : day(r.ld), lines: jsonOf<Line[]>(r.ln, []).filter((l) => !only || l.sku === only.sku),
  })).filter((p) => p.warehouse && p.lines.length);
};

/** Product names: the stock load's own, else the PEP SKU master's. */
export const skuNames = async (loadId: number, skus: string[]): Promise<Map<string, string>> => {
  const names = new Map<string, string>();
  if (!skus.length) return names;
  const ph = skus.map(() => '?').join(',');
  for (const r of await AppDataSource.query<Raw[]>(
    `SELECT sku_code s, MAX(product_name) n FROM ${TABLES.OPW_STOCK_SKUS} WHERE load_id = ? AND sku_code IN (${ph}) GROUP BY sku_code`, [loadId, ...skus])) names.set(txt(r.s), txt(r.n));
  for (const r of await AppDataSource.query<Raw[]>(
    `SELECT pep_code s, MAX(product_name) n FROM ${TABLES.MASTER_SKUS} WHERE pep_code IN (${ph}) GROUP BY pep_code`, skus)) if (!names.get(txt(r.s))) names.set(txt(r.s), txt(r.n));
  return names;
};

const sumQ = (xs: { qty: number }[], f: (x: { qty: number; what?: string }) => boolean = () => true) => xs.filter(f).reduce((s, x) => s + x.qty, 0);

/** GET /po-working/sku-short?window=all|week|next&warehouse= */
export const listSkuShort = async (query: Record<string, unknown>) => {
  const window = windowOf(query.window);
  const whFilter = txt(query.warehouse);
  const today = istToday();
  const run = await latestRun();
  const base = { window, today, weekEnd: addDays(today, OPW_SKU_SHORT.WEEK_DAYS - 1), nextEnd: addDays(today, 2 * OPW_SKU_SHORT.WEEK_DAYS - 1) };
  if (!run) return { ...base, run: null, counts: { all: 0, week: 0, next: 0 }, warehouses: [], rows: [] };
  const runId = num(run.id), loadId = num(run.load_id), dataDay = day(run.data_day) ?? today;
  const pos = await enginePos(runId);

  // per window: warehouse x SKU sums of the engine's split
  interface Acc { warehouse: string; sku: string; pos: Set<number>; required: number; fromShelf: number; coming: number; virtual: number; transfer: number;
    transferFrom: Set<string>; short: number; shortValue: number; shortGmv: number; firstDispatch: string | null; comingNext: { day: string; ref: string | null } | null }
  const build = (w: OpwSkuWindow) => {
    const acc = new Map<string, Acc>();
    for (const p of pos) {
      if (!inWindow(w, p.lastDispatch, today)) continue;
      for (const l of p.lines) {
        if (l.remaining <= 0) continue;
        const k = k2(p.warehouse, l.sku);
        const a = acc.get(k) ?? { warehouse: p.warehouse, sku: l.sku, pos: new Set<number>(), required: 0, fromShelf: 0, coming: 0, virtual: 0, transfer: 0,
          transferFrom: new Set<string>(), short: 0, shortValue: 0, shortGmv: 0, firstDispatch: null, comingNext: null };
        a.pos.add(p.uid);
        a.required += l.remaining; a.fromShelf += l.now;
        a.coming += sumQ(l.coming, (c) => c.what !== 'virtual'); a.virtual += sumQ(l.coming, (c) => c.what === 'virtual');
        for (const c of l.coming) if (c.what !== 'virtual' && (!a.comingNext || c.day < a.comingNext.day)) a.comingNext = { day: c.day, ref: c.ref };
        for (const t of l.transfers) { a.transfer += t.qty; a.transferFrom.add(t.from); }
        const s = Math.max(0, l.short); a.short += s; a.shortValue += s * l.unitPrice; a.shortGmv += s * (l.mrp ?? 0);
        if (p.lastDispatch && (!a.firstDispatch || p.lastDispatch < a.firstDispatch)) a.firstDispatch = p.lastDispatch;
        acc.set(k, a);
      }
    }
    // only SKUs the shelf does not cover
    return [...acc.values()].filter((a) => a.required > a.fromShelf);
  };
  const byWindow = { all: build(W.ALL), week: build(W.WEEK), next: build(W.NEXT) };
  const list = byWindow[window].filter((a) => !whFilter || a.warehouse === whFilter);

  // facts per warehouse x SKU of the rows on screen
  const keys = new Set(list.map((a) => k2(a.warehouse, a.sku)));
  const skus = [...new Set(list.map((a) => a.sku))];
  const shelf = new Map<string, number>();
  const names = new Map<string, string>();
  const late = new Map<string, { units: number; codes: Set<string> }>();
  if (skus.length) {
    const ph = skus.map(() => '?').join(',');
    for (const r of await AppDataSource.query<Raw[]>(
      `SELECT facility_code w, sku_code s, SUM(GREATEST(qty - blocked_qty, 0)) q FROM ${TABLES.OPW_STOCK_BATCHES}
        WHERE load_id = ? AND kind = ? AND (expiry_date IS NULL OR expiry_date >= ?) AND sku_code IN (${ph}) GROUP BY facility_code, sku_code`,
      [loadId, OPW_STOCK.KIND.USABLE, dataDay, ...skus])) shelf.set(k2(txt(r.w), txt(r.s)), num(r.q));
    for (const [sku, name] of await skuNames(loadId, skus)) names.set(sku, name);
    for (const r of await AppDataSource.query<Raw[]>(
      `SELECT facility_code w, sku_code s, SUM(pending_qty) q, GROUP_CONCAT(DISTINCT po_code ORDER BY po_code SEPARATOR ', ') c FROM ${TABLES.OPW_PURCHASE_LINES}
        WHERE load_id = ? AND (delivery_date IS NULL OR delivery_date < ?) AND sku_code IN (${ph}) GROUP BY facility_code, sku_code`, [loadId, dataDay, ...skus])) {
      late.set(k2(txt(r.w), txt(r.s)), { units: num(r.q), codes: new Set(txt(r.c).split(', ').filter(Boolean)) });
    }
  }
  const virtual = new Map((await virtualStockRows()).filter((v) => keys.has(k2(v.warehouse, v.sku))).map((v) => [k2(v.warehouse, v.sku), v]));
  const remarks = new Map<string, { id: number; remark: string | null }>();
  if (keys.size && await tableExists(TABLES.OPW_SKU_REMARKS)) {
    for (const r of await AppDataSource.query<Raw[]>(
      `SELECT r.id, f.code w, s.pep_code s, r.remark FROM ${TABLES.OPW_SKU_REMARKS} r JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = r.facility_id
         JOIN ${TABLES.MASTER_SKUS} s ON s.id = r.sku_id WHERE r.is_active = 1`)) {
      const k = k2(txt(r.w), txt(r.s));
      if (keys.has(k)) remarks.set(k, { id: num(r.id), remark: r.remark === null ? null : txt(r.remark) });
    }
  }

  const drr = await drrToday(today);
  const A = OPW_SKU_SHORT.ACTION;
  const rows = list.map((a) => {
    const k = k2(a.warehouse, a.sku);
    const onShelf = shelf.get(k) ?? 0;
    const v = virtual.get(k);
    const lateP = late.get(k);
    const passed = !!v && v.isActive && v.receivedBy < today;
    let action: string;
    if (a.short > 0) {
      action = lateP && lateP.units > 0 ? A.OVERDUE([...lateP.codes].slice(0, 3).join(', '), lateP.units) : passed ? A.VIRTUAL_PASSED : A.SHORT(a.short);
    } else if (a.transfer > 0) action = A.COVERED_TRANSFER(a.transfer, [...a.transferFrom].join(', '));
    else if (a.virtual > 0 && v) action = A.COVERED_VIRTUAL(v.receivedBy);
    else if (a.coming > 0) action = A.COVERED_COMING(a.comingNext?.ref ? `purchase ${a.comingNext.ref} (${a.comingNext.day})` : `stock coming ${a.comingNext?.day ?? ''}`.trim());
    else action = A.COVERED_SHELF;
    return {
      warehouse: a.warehouse, sku: a.sku, productName: names.get(a.sku) || null, pos: a.pos.size, firstDispatch: a.firstDispatch,
      required: a.required, onShelf, grossShort: Math.max(0, a.required - onShelf), fromShelf: a.fromShelf,
      coming: a.coming, comingNext: a.comingNext, virtual: a.virtual, transfer: a.transfer, transferFrom: [...a.transferFrom],
      netShort: a.short, shortValue: r2(a.shortValue), shortGmv: r2(a.shortGmv), coverage: a.required ? Math.round(((a.required - a.short) / a.required) * 1000) / 10 : 100,
      latePurchase: lateP ? { units: lateP.units, codes: [...lateP.codes] } : null,
      virtualEntry: v ? { id: v.id, qty: v.qty, receivedBy: v.receivedBy, note: v.note, isActive: v.isActive, passed } : null,
      remark: remarks.get(k) ?? null, action,
      // DRR (all channels) + how many days the shelf lasts at it (17 Dec, shown only; the engine does not use it)
      ...(() => { const d = drr.skus.get(a.sku.toLowerCase()); return { drr: d?.drr ?? null, coverDays: coverDays(onShelf, d?.drr), drrChannels: d?.byChannel.slice(0, 6) ?? [] }; })(),
    };
  }).sort((x, y) => y.shortValue - x.shortValue || y.netShort - x.netShort || (x.firstDispatch ?? '9999').localeCompare(y.firstDispatch ?? '9999') || x.sku.localeCompare(y.sku));

  const whCount = new Map<string, number>();
  for (const a of byWindow[window]) whCount.set(a.warehouse, (whCount.get(a.warehouse) ?? 0) + 1);
  // rollout step D: shelf stock of the SKUs on screen at every mother warehouse with open POs, also where the SKU is not
  // short (spare stock there = a transfer cue for the warehouse-wise view)
  const mothers = new Set(pos.map((p) => p.warehouse));
  const shelfAll = [...shelf].map(([k, qty]) => { const [warehouse, sku] = k.split(''); return { warehouse, sku, qty }; })
    .filter((x) => x.qty > 0 && mothers.has(x.warehouse) && (!whFilter || x.warehouse === whFilter));
  return {
    ...base,
    run: { id: runId, runDay: day(run.run_day), dataDay },
    drr: { from: drr.from, to: drr.to, days: drr.days, ok: drr.ok },
    counts: { all: byWindow.all.length, week: byWindow.week.length, next: byWindow.next.length },
    warehouses: [...whCount].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
    rows, shelf: shelfAll,
  };
};

/** GET /po-working/sku-short/pos?warehouse=&sku=&window= : the POs that need this SKU here, in the engine's order. */
export const skuShortPos = async (query: Record<string, unknown>) => {
  const window = windowOf(query.window);
  const warehouse = txt(query.warehouse), sku = txt(query.sku);
  if (!warehouse || !sku) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: warehouse ? 'sku' : 'warehouse', code: 'FIELD_REQUIRED', message: 'warehouse and sku are needed' }]);
  }
  const run = await latestRun();
  if (!run) return { window, warehouse, sku, pos: [] };
  const today = istToday();
  const pos = (await enginePos(num(run.id), { warehouse, sku })).filter((p) => inWindow(window, p.lastDispatch, today));
  return {
    window, warehouse, sku,
    pos: pos.slice(0, OPW_SKU_SHORT.MAX_POS).map((p) => {
      const l = p.lines[0];
      const s = Math.max(0, l.short);
      return {
        uid: p.uid, poNumber: p.poNumber, channel: p.channel, tag: p.tag, lastDispatch: p.lastDispatch, remaining: l.remaining, unitPrice: l.unitPrice,
        fromShelf: l.now, coming: sumQ(l.coming, (c) => c.what !== 'virtual'), virtual: sumQ(l.coming, (c) => c.what === 'virtual'),
        transfer: l.transfers.reduce((x, t) => x + t.qty, 0), short: s, shortValue: r2(s * l.unitPrice), shortGmv: r2(s * (l.mrp ?? 0)),
      };
    }),
    truncated: pos.length > OPW_SKU_SHORT.MAX_POS,
  };
};
