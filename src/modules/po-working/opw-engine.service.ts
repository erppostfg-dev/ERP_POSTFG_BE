import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, OPW_DELIVERY, OPW_ENGINE, OPW_MFG, OPW_OPEN, OPW_PLANNING, OPW_STOCK, TABLES } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { istToday } from '../intransit/input-store';
import { EngineIn, EngineLineIn, EnginePoIn, EnginePoOut, Incoming, Pool, runEngine, WhRules } from './opw-engine';
import { channelOutOf } from './opw-channel-cover';
import { modeChangeOf, planDates, type ChannelOut } from './opw-dates';
import type { PoOutcome } from './opw-outcome';
import { cancelledSkus, currentDateEdits, currentEscalations, currentFinals, editInForce, type OpwFinalBrief } from './opw-final-read';
import { isComplete, packBriefOf, picklistedPackages, poStatusOf, uniwareSent, uniwareStates, uniwareSyncAt } from './opw-packages';
import { addDays, listOpenPos, warehousesOf, type OpenPoRow } from './opw-open-pos';
import { readOpwSettings, tieOrderOf } from './opw-settings.service';

/*
 * Open PO Working step 4 (2026-12-07): runs the engine (opw-engine.ts) on the newest daily stock load and keeps the
 * answer per PO (opw_engine_runs + opw_engine_pos). READ ONLY on everything else: PO Overview, the stock tables, the
 * masters. When: after every new stock load (timer / Refresh now) and on "Run now" (editors). One run at a time (MySQL
 * lock); a failed run keeps the previous good one on the screen. Runs older than OPW_ENGINE.KEEP_DAYS are removed at the
 * next run (user 2026-12-07: kept 30 days).
 */

const LOG = 'OPW_ENGINE';
const LOCK = 'opw:engine_run';
type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const jtxt = (v: unknown): string | null => (!v || txt(v) === 'null' ? null : txt(v));
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : txt(v) ? txt(v).slice(0, 10) : null);
const k2 = (a: string, b: string) => `${a}\u0001${b}`;
const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',');
const jsonOf = <T>(v: unknown, fallback: T): T => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') { try { return JSON.parse(v) as T; } catch { return fallback; } }
  return v as T;
};

/** The newest good stock load (null = none yet). */
const currentLoad = async (): Promise<{ id: number; dataDay: string | null } | null> => {
  const [r] = await AppDataSource.query<Raw[]>(`SELECT id, data_day FROM ${TABLES.OPW_STOCK_LOADS} WHERE status = ? ORDER BY id DESC LIMIT 1`, [OPW_STOCK.STATUS.LOADED]);
  return r ? { id: num(r.id), dataDay: day(r.data_day) } : null;
};

/** Planners' virtual stock entries (step 5); [] before migration OpwSkuShort. */
export const virtualStockRows = async (): Promise<{ id: number; warehouse: string; sku: string; qty: number; receivedBy: string; note: string | null; isActive: boolean }[]> => {
  const [t] = await AppDataSource.query<{ n: number }[]>(
    'SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [TABLES.OPW_VIRTUAL_STOCK]);
  if (!num(t?.n)) return [];
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT v.id, f.code w, s.pep_code s, v.qty, DATE_FORMAT(v.received_by, '%Y-%m-%d') d, v.note, v.is_active a
       FROM ${TABLES.OPW_VIRTUAL_STOCK} v JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = v.facility_id JOIN ${TABLES.MASTER_SKUS} s ON s.id = v.sku_id`);
  return rows.map((r) => ({ id: num(r.id), warehouse: txt(r.w), sku: txt(r.s), qty: num(r.qty), receivedBy: txt(r.d), note: r.note === null ? null : txt(r.note), isActive: num(r.a) === 1 }));
};

/**
 * Rollout item 7: requests to the planning team the engine counts ('requested', the day not passed); [] before migration
 * OpwMfgRequests. 2026-12-17: once planning answers with a plan, its date + qty replace needed-by + qty; 'cannot' = not
 * counted (short again). Before migration OpwPlanningRequests the plain needed-by + qty are used.
 */
const activeMfgRequests = async (today: string): Promise<{ id: number; warehouse: string; sku: string; qty: number; neededBy: string; manufacturer: string | null; planned: boolean }[]> => {
  const [t] = await AppDataSource.query<{ n: number; p: number }[]>(
    `SELECT COUNT(*) n, (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'planning_status') p
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [TABLES.OPW_MFG_REQUESTS, TABLES.OPW_MFG_REQUESTS]);
  if (!num(t?.n)) return [];
  const withPlan = num(t?.p) > 0;
  const rows = await AppDataSource.query<Raw[]>(withPlan
    ? `SELECT id, facility_code w, sku_code s, COALESCE(planned_qty, qty) qty, DATE_FORMAT(COALESCE(planned_date, needed_by), '%Y-%m-%d') d, manufacturer m, planned_date pd
         FROM ${TABLES.OPW_MFG_REQUESTS} WHERE status = ? AND (planning_status IS NULL OR planning_status <> ?) AND COALESCE(planned_date, needed_by) >= ? ORDER BY id`
    : `SELECT id, facility_code w, sku_code s, qty, DATE_FORMAT(needed_by, '%Y-%m-%d') d, manufacturer m, NULL pd FROM ${TABLES.OPW_MFG_REQUESTS} WHERE status = ? AND needed_by >= ? ORDER BY id`,
  withPlan ? [OPW_MFG.STATUS.REQUESTED, OPW_PLANNING.REPLY.CANNOT, today] : [OPW_MFG.STATUS.REQUESTED, today]);
  return rows.map((r) => ({ id: num(r.id), warehouse: txt(r.w), sku: txt(r.s), qty: num(r.qty), neededBy: txt(r.d), manufacturer: r.m === null ? null : txt(r.m), planned: r.pd !== null && r.pd !== undefined }));
};

/** Gathers the engine's input (read only). */
export const gatherEngineInput = async (load: { id: number; dataDay: string | null }, today = istToday()): Promise<{ input: EngineIn; open: OpenPoRow[]; overdue: { units: number; lines: number } }> => {
  const settings = await readOpwSettings();
  const open = (await listOpenPos()).rows;
  const dataDay = load.dataDay ?? today;

  const mothers = (await AppDataSource.query<Raw[]>(
    `SELECT code FROM ${TABLES.MASTER_FACILITIES} WHERE intransit_type = ? AND parent_facility_id IS NULL AND is_active = 1`, [OPW_STOCK.MOTHER_TYPE])).map((r) => txt(r.code));

  // warehouse rules (packing capacity = tables x units per table; both needed)
  const whRows = await AppDataSource.query<Raw[]>(
    `SELECT f.code, w.packing_tables, w.units_per_table_day, w.buffer_days, w.putaway_days
       FROM ${TABLES.OPW_WAREHOUSES} w JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = w.facility_id WHERE w.is_active = 1`);
  const nul = (v: unknown) => (v === null || v === undefined ? null : num(v));
  const warehouses = new Map<string, WhRules>(whRows.map((r) => {
    const t = nul(r.packing_tables), u = nul(r.units_per_table_day);
    return [txt(r.code), { capacity: t === null || u === null ? null : t * u, bufferDays: nul(r.buffer_days), putawayDays: nul(r.putaway_days) }];
  }));
  const putawayOf = (wh: string) => warehouses.get(wh)?.putawayDays ?? 0;

  // 2026-12-08: transfer days per warehouse pair (a pair not set = setting transferDays)
  const pairRows = await AppDataSource.query<Raw[]>(
    `SELECT a.code f, b.code t, x.days d FROM ${TABLES.OPW_TRANSFER_DAYS} x JOIN ${TABLES.MASTER_FACILITIES} a ON a.id = x.from_facility_id
       JOIN ${TABLES.MASTER_FACILITIES} b ON b.id = x.to_facility_id WHERE x.is_active = 1 AND x.days IS NOT NULL`);
  const transferPairs = new Map<string, number>(pairRows.map((r) => [`${txt(r.f)}${txt(r.t)}`, num(r.d)]));

  // stock now: usable batches, free = qty - blocked, fresh = shelf life >= the B2B setting (no expiry = fresh), aged = the rest not expired
  const freshFrom = (() => { const t = new Date(`${dataDay}T00:00:00Z`); t.setUTCMonth(t.getUTCMonth() + settings.b2bMinShelfMonths); return t.toISOString().slice(0, 10); })();
  const batches = await AppDataSource.query<Raw[]>(
    `SELECT facility_code w, sku_code s, expiry_date e, qty, blocked_qty b FROM ${TABLES.OPW_STOCK_BATCHES} WHERE load_id = ? AND kind = ?`, [load.id, OPW_STOCK.KIND.USABLE]);
  const pools = new Map<string, Pool>();
  for (const b of batches) {
    const free = Math.max(0, num(b.qty) - num(b.b));
    if (!free) continue;
    const e = day(b.e);
    if (e && e < dataDay) continue; // expired
    const p = pools.get(k2(txt(b.w), txt(b.s))) ?? { fresh: 0, aged: 0 };
    if (!e || e >= freshFrom) p.fresh += free; else p.aged += free;
    pools.set(k2(txt(b.w), txt(b.s)), p);
  }

  // stock coming: open purchase lines by delivery date (+ putaway days), putaway pending (+ putaway days); overdue = listed only
  const incoming = new Map<string, Incoming[]>();
  const add = (wh: string, sku: string, x: Incoming) => { const k = k2(wh, sku); incoming.set(k, [...(incoming.get(k) ?? []), x]); };
  const overdue = { units: 0, lines: 0 };
  const purchases = await AppDataSource.query<Raw[]>(
    `SELECT facility_code w, sku_code s, po_code c, delivery_date d, pending_qty q FROM ${TABLES.OPW_PURCHASE_LINES} WHERE load_id = ?`, [load.id]);
  for (const p of purchases) {
    const d = day(p.d);
    if (!d || d < dataDay) { overdue.units += num(p.q); overdue.lines++; continue; }
    add(txt(p.w), txt(p.s), { day: addDays(d < today ? today : d, putawayOf(txt(p.w))), qty: num(p.q), what: 'purchase', ref: txt(p.c) || null });
  }
  const putaway = await AppDataSource.query<Raw[]>(
    `SELECT facility_code w, sku_code s, putaway_pending q FROM ${TABLES.OPW_STOCK_SKUS} WHERE load_id = ? AND putaway_pending > 0`, [load.id]);
  for (const p of putaway) add(txt(p.w), txt(p.s), { day: addDays(today, putawayOf(txt(p.w))), qty: num(p.q), what: 'putaway', ref: null });
  // planners' virtual stock (step 5): counted from its received-by date (+ putaway) while that date has not passed
  const virtual = await virtualStockRows();
  for (const v of virtual) {
    if (!v.isActive || v.receivedBy < today) continue;
    add(v.warehouse, v.sku, { day: addDays(v.receivedBy, putawayOf(v.warehouse)), qty: v.qty, what: 'virtual', ref: v.note });
  }
  // rollout item 7: manufacturer requests from the SKU short drawer, counted like virtual stock while 'requested'
  for (const r of await activeMfgRequests(today)) add(r.warehouse, r.sku, { day: addDays(r.neededBy, putawayOf(r.warehouse)), qty: r.qty, what: 'virtual', ref: r.planned ? OPW_MFG.REF_PLANNED(r.id) : OPW_MFG.REF(r.id, r.manufacturer) });

  // Uniware: open sale order lines per PO x facility x SKU, POs whose sale order is closed
  const soRows = await AppDataSource.query<Raw[]>(
    `SELECT po_number p, facility_code f, sku_code s, SUM(total_qty) t, SUM(unallocated_qty + unfulfillable_qty) r, SUM(allocated_qty + in_process_qty + complete_qty) d,
            SUM(cancelled_qty) c FROM ${TABLES.OPW_SO_LINES} WHERE load_id = ? GROUP BY po_number, facility_code, sku_code`, [load.id]);
  const so = new Map<string, { sku: string; total: number; remaining: number; done: number; cancelled: number }[]>();
  for (const r of soRows) {
    const k = k2(txt(r.p), txt(r.f));
    so.set(k, [...(so.get(k) ?? []), { sku: txt(r.s), total: num(r.t), remaining: num(r.r), done: num(r.d), cancelled: num(r.c) }]);
  }
  const closed = new Set((await AppDataSource.query<Raw[]>(
    `SELECT po_number p, facility_code f FROM ${TABLES.OPW_SO_CLOSED_POS} WHERE load_id = ?`, [load.id])).map((r) => k2(txt(r.p), txt(r.f))));

  // PO lines (updated qty / value win) -> unit price per SKU
  const poLines = new Map<number, { sku: string; qty: number; value: number; gmv: number }[]>();
  const uids = open.map((r) => r.uid);
  for (let i = 0; i < uids.length; i += OPW_OPEN.IN_CHUNK) {
    const ids = uids.slice(i, i + OPW_OPEN.IN_CHUNK);
    const rows = await AppDataSource.query<Raw[]>(
      `SELECT shipmentOrderId id, skuCode s, SUM(COALESCE(updatedQty, qty, 0)) q, SUM(COALESCE(updatedPoValue, poValue, 0)) v, SUM(COALESCE(updatedGmv, gmv, 0)) g
         FROM ${TABLES.DETAILS_PURCHASE_ORDERS} WHERE shipmentOrderId IN (${placeholders(ids.length)}) GROUP BY shipmentOrderId, skuCode`, ids);
    for (const r of rows) poLines.set(num(r.id), [...(poLines.get(num(r.id)) ?? []), { sku: txt(r.s), qty: num(r.q), value: num(r.v), gmv: num(r.g) }]);
  }

  // rollout step C: MRP = the PO line's own GMV / qty; the PEP SKU master MRP only where a line has no GMV
  const noGmv = [...new Set([...poLines.values()].flat().filter((l) => !(l.gmv > 0)).map((l) => l.sku).filter(Boolean))];
  const masterMrp = new Map<string, number>();
  for (let i = 0; i < noGmv.length; i += OPW_OPEN.IN_CHUNK) {
    const part = noGmv.slice(i, i + OPW_OPEN.IN_CHUNK);
    for (const r of await AppDataSource.query<Raw[]>(`SELECT pep_code s, mrp FROM ${TABLES.MASTER_SKUS} WHERE mrp > 0 AND pep_code IN (${placeholders(part.length)})`, part)) masterMrp.set(txt(r.s), num(r.mrp));
  }
  // step 7: the planners' current final actions (the engine respects them)
  const finals = await currentFinals(uids);
  const cancelled = await cancelledSkus(uids);
  // board 2026-12-15: the planners' escalations (= at least Priority)
  const escalations = await currentEscalations(uids);
  // rollout step A: the planners' own working / dispatch dates (only while the deadline is the one they were set on)
  const dateEdits = await currentDateEdits(uids);
  // step 9: what the PO Uniware sync saw (fresher than the daily file): fully dispatched / complete = nothing left to send
  const states = await uniwareStates(uids);
  const pos: EnginePoIn[] = open.map((r) => {
    const mine = poLines.get(r.uid) ?? [];
    const avg = r.orderedQty > 0 ? r.orderedValue / r.orderedQty : 0;
    const priceOf = new Map(mine.filter((l) => l.qty > 0).map((l) => [l.sku, l.value / l.qty]));
    const mrpOf = (sku: string) => { const l = mine.find((x) => x.sku === sku && x.qty > 0 && x.gmv > 0); return l ? l.gmv / l.qty : masterMrp.get(sku) ?? null; };
    const soLines = r.warehouse ? so.get(k2(r.poNumber, r.warehouse)) : undefined;
    const isClosed = !!r.warehouse && closed.has(k2(r.poNumber, r.warehouse));
    let lines: EngineLineIn[];
    if (soLines?.length) {
      lines = soLines.map((l) => ({ sku: l.sku, ordered: l.total, done: l.done, cancelled: l.cancelled, remaining: l.remaining, unitPrice: priceOf.get(l.sku) ?? avg, mrp: mrpOf(l.sku) }));
    } else {
      lines = mine.filter((l) => l.qty > 0).map((l) => ({ sku: l.sku, ordered: l.qty, done: isClosed ? l.qty : 0, cancelled: 0, remaining: isClosed ? 0 : l.qty, unitPrice: l.value / l.qty, mrp: mrpOf(l.sku) }));
    }
    const sent = uniwareSent(states.get(r.uid));
    if (sent) lines = lines.map((l) => ({ ...l, done: l.done + l.remaining, remaining: 0 }));
    const dropped = cancelled.get(r.uid);
    if (dropped) lines = lines.map((l) => (dropped.has(l.sku) ? { ...l, cancelChosen: true } : l));
    const done = lines.some((l) => l.done > 0) && lines.some((l) => l.remaining > 0);
    return {
      uid: r.uid, poNumber: r.poNumber, warehouse: r.warehouse, isMother: r.isMother, poType: r.poType, priority: r.priority,
      minFillPct: r.minFillPct, partialAllowed: r.partialAllowed, deadline: r.deadline, deadlineSource: r.deadlineSource, lanes: r.lanes,
      orderedValue: r.orderedValue, partialPick: OPW_ENGINE.PARTIAL_PICK_RE.test(r.pickListNo ?? '') || done, closedInUniware: isClosed, lines,
      finalAction: finals.get(r.uid)?.action ?? null, uniwareSent: sent, escalated: escalations.has(r.uid),
      poDate: r.poDate, targetDays: r.delivery === OPW_DELIVERY.PICKUP ? null : r.assumeDays,
      dateEdits: { working: editInForce(dateEdits.get(r.uid)?.working, r.deadline), dispatch: editInForce(dateEdits.get(r.uid)?.dispatch, r.deadline) },
    };
  });
  // 2026-12-30: channel about to run out of an SKU still to send = Critical (no stock report = nobody)
  for (const [i, p] of pos.entries()) {
    const skus = p.isMother ? p.lines.filter((l) => l.remaining > 0).map((l) => l.sku) : [];
    if (skus.length) p.channelOut = await channelOutOf(open[i].channel, skus);
  }
  return { input: { today, pos, pools, incoming, warehouses, mothers, transferPairs, settings: {
    transferDays: settings.transferDays, recallCostPerUnit: settings.recallCostPerUnit, holdMinSavePct: settings.holdMinSavePct, holdMinSaveValue: settings.holdMinSaveValue, deliveryTargetDays: settings.deliveryTargetDays,
    tieB2b: tieOrderOf(settings.tieOrderB2b) ?? undefined, tieB2c: tieOrderOf(settings.tieOrderB2c) ?? undefined,
  } }, open, overdue };
};

const summaryOf = (pos: EnginePoOut[], capacity: Record<string, unknown>, overdue: { units: number; lines: number }) => {
  const byTag: Record<string, { pos: number; remainingValue: number; lossValue: number }> = {};
  const missing: Record<string, number> = {};
  const defaulted: Record<string, number> = {};
  const recommended: Record<string, number> = {};
  let send = 0, sendValue = 0, loss = 0, remaining = 0;
  for (const p of pos) {
    const t = byTag[p.tag] ?? { pos: 0, remainingValue: 0, lossValue: 0 };
    t.pos++; t.remainingValue += p.remainingValue; t.lossValue += p.lossValue;
    byTag[p.tag] = t;
    for (const m of p.missing) missing[m] = (missing[m] ?? 0) + 1;
    for (const m of p.defaulted) defaulted[m] = (defaulted[m] ?? 0) + 1;
    if (p.recommended) recommended[p.recommended] = (recommended[p.recommended] ?? 0) + 1;
    send += p.sendUnits; sendValue += p.sendValue; loss += p.lossValue; remaining += p.remainingValue;
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  for (const t of Object.values(byTag)) { t.remainingValue = r2(t.remainingValue); t.lossValue = r2(t.lossValue); }
  return { pos: pos.length, byTag, recommended, missing, defaulted, sendUnits: send, sendValue: r2(sendValue), lossValue: r2(loss), remainingValue: r2(remaining), capacity, overduePurchases: overdue };
};

let running = false;

/** Runs the engine now and stores the answer. Throws OPW_ENGINE_BUSY / OPW_ENGINE_NO_STOCK. */
export const runEngineNow = async (opts: { trigger: string; by?: { id: number | null } }) => {
  if (running) throw appError(ERROR_CODES.OPW_ENGINE_BUSY);
  running = true;
  const qr = AppDataSource.createQueryRunner();
  let runId: number | null = null;
  try {
    await qr.connect();
    const [got] = (await qr.query('SELECT GET_LOCK(?, 0) AS got', [LOCK])) as { got: number | string | null }[];
    if (Number(got?.got) !== 1) throw appError(ERROR_CODES.OPW_ENGINE_BUSY);
    const load = await currentLoad();
    if (!load) throw appError(ERROR_CODES.OPW_ENGINE_NO_STOCK);
    const today = istToday();
    const ins = (await qr.query(`INSERT INTO ${TABLES.OPW_ENGINE_RUNS} (load_id, data_day, run_day, status, trigger_source, user_id) VALUES (?, ?, ?, ?, ?, ?)`,
      [load.id, load.dataDay, today, OPW_ENGINE.STATUS.RUNNING, opts.trigger, opts.by?.id ?? null])) as { insertId: number };
    runId = ins.insertId;
    const t0 = Date.now();
    const { input, overdue } = await gatherEngineInput(load, today);
    const out = runEngine(input);
    const summary = summaryOf(out.pos, out.capacity, overdue);
    const id = runId;
    await qr.startTransaction();
    try {
      const cols = ['run_id', 'po_uid', 'po_number', 'facility_code', 'tag', 'recommended', 'dispatch_day', 'mode', 'remaining_units', 'remaining_value',
        'send_units', 'send_value', 'loss_value', 'detail'];
      const one = `(${cols.map((c) => (c === 'detail' ? 'CAST(? AS JSON)' : '?')).join(', ')})`;
      for (let i = 0; i < out.pos.length; i += OPW_ENGINE.INSERT_CHUNK) {
        const part = out.pos.slice(i, i + OPW_ENGINE.INSERT_CHUNK);
        await qr.query(`INSERT INTO ${TABLES.OPW_ENGINE_POS} (${cols.join(', ')}) VALUES ${part.map(() => one).join(', ')}`, part.flatMap((p) => [
          id, p.uid, p.poNumber.slice(0, 255), p.warehouse?.slice(0, 100) ?? null, p.tag, p.recommended, p.dispatchDay, p.mode, p.remainingUnits, p.remainingValue,
          p.sendUnits, p.sendValue, p.lossValue,
          JSON.stringify({ lastDispatch: p.lastDispatch, packDay: p.packDay, fillPct: p.fillPct, missing: p.missing, reasons: p.reasons, capacityShort: p.capacityShort, rescued: p.rescued, decision: p.decision,
            poClass: p.poClass, classReason: p.classReason, dates: p.dates, deadline: p.deadline, outcome: p.outcome,
            lines: p.lines, timeline: p.timeline, options: p.options }),
        ]));
      }
      await qr.query(`UPDATE ${TABLES.OPW_ENGINE_RUNS} SET status = ?, summary = CAST(? AS JSON), finished_at = CURRENT_TIMESTAMP(6) WHERE id = ?`,
        [OPW_ENGINE.STATUS.DONE, JSON.stringify(summary), id]);
      await qr.commitTransaction();
    } catch (e) {
      await qr.rollbackTransaction();
      throw e;
    }
    // runs older than KEEP_DAYS (and their PO rows) go; the newest good run always stays
    const cutoff = addDays(today, -OPW_ENGINE.KEEP_DAYS);
    const old = (await qr.query(`SELECT id FROM ${TABLES.OPW_ENGINE_RUNS} WHERE run_day < ? AND id <> ?`, [cutoff, id]) as Raw[]).map((r) => num(r.id));
    if (old.length) {
      await qr.query(`DELETE FROM ${TABLES.OPW_ENGINE_POS} WHERE run_id IN (${placeholders(old.length)})`, old);
      await qr.query(`DELETE FROM ${TABLES.OPW_ENGINE_RUNS} WHERE id IN (${placeholders(old.length)})`, old);
    }
    log.info(LOG_SOURCE.APP, `${LOG} run done`, { runId: id, trigger: opts.trigger, pos: out.pos.length, ms: Date.now() - t0, lossValue: summary.lossValue, removedOldRuns: old.length });
    return { runId: id, summary };
  } catch (e) {
    if (runId !== null) {
      const msg = e instanceof Error ? e.message : String(e);
      await qr.query(`UPDATE ${TABLES.OPW_ENGINE_RUNS} SET status = ?, error = ?, finished_at = CURRENT_TIMESTAMP(6) WHERE id = ?`,
        [OPW_ENGINE.STATUS.FAILED, msg.slice(0, 1000), runId]).catch(() => undefined);
    }
    throw e;
  } finally {
    await qr.query('SELECT RELEASE_LOCK(?)', [LOCK]).catch(() => undefined);
    await qr.release();
    running = false;
  }
};

/**
 * After a virtual stock change (step 5): run again so the plan counts it. A run already going = one more run after it
 * (never two at once, never lost); no stock load yet = nothing to do.
 */
let again = false;
export const requestEngineRun = (trigger: string = OPW_ENGINE.TRIGGER.VIRTUAL_STOCK): void => {
  if (running) { again = true; return; }
  runEngineNow({ trigger })
    .catch((e: unknown) => {
      const code = (e as { code?: string }).code;
      if (code === ERROR_CODES.OPW_ENGINE_BUSY) { again = true; return; }
      if (code !== ERROR_CODES.OPW_ENGINE_NO_STOCK) log.warn(LOG_SOURCE.APP, `${LOG} run after a change (${trigger}) failed (Run now tries again)`, { error: e instanceof Error ? e.message : String(e) });
    })
    .finally(() => { if (again && !running) { again = false; requestEngineRun(trigger); } });
};

/**
 * Tester 2026-12-16: a planner's quick edits (dates, escalations) wait OPW_ENGINE.EDIT_SETTLE_MS after the LAST one, then
 * ONE run takes them all (was: a run per edit, each 4-12 s on the shared dev DB, slowing the next save).
 */
let settleTimer: ReturnType<typeof setTimeout> | null = null;
export const requestEngineRunSoon = (trigger: string): void => {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = setTimeout(() => { settleTimer = null; requestEngineRun(trigger); }, OPW_ENGINE.EDIT_SETTLE_MS);
  settleTimer.unref?.();
};

/** After a new stock load: run the engine (a failure is logged; the screen keeps the last good run). */
export const runEngineAfterStock = (): void => {
  runEngineNow({ trigger: OPW_ENGINE.TRIGGER.AFTER_STOCK })
    .catch((e: unknown) => log.warn(LOG_SOURCE.APP, `${LOG} run after the stock load failed (the screen keeps the last good run; Run now tries again)`, { error: e instanceof Error ? e.message : String(e) }));
};

export interface RunRow { id: number; load_id: number | null; data_day: unknown; run_day: unknown; status: string; trigger_source: string; summary: unknown; error: string | null; started_at: Date; finished_at: Date | null }
const runOut = (r: RunRow | undefined) => (r ? {
  id: r.id, loadId: r.load_id, dataDay: day(r.data_day), runDay: day(r.run_day), status: r.status, trigger: r.trigger_source, error: r.error,
  summary: jsonOf<Record<string, unknown> | null>(r.summary, null), startedAt: r.started_at, finishedAt: r.finished_at,
} : null);

export const latestDoneRun = async (): Promise<RunRow | undefined> =>
  (await AppDataSource.query<RunRow[]>(`SELECT * FROM ${TABLES.OPW_ENGINE_RUNS} WHERE status = ? ORDER BY id DESC LIMIT 1`, [OPW_ENGINE.STATUS.DONE]))[0];

/** GET /po-working/engine/status: the run on screen (newest good) + the newest attempt when it is not that one + recent runs. */
export const engineStatus = async () => {
  const good = await latestDoneRun();
  const recent = await AppDataSource.query<RunRow[]>(
    `SELECT id, load_id, data_day, run_day, status, trigger_source, NULL summary, error, started_at, finished_at FROM ${TABLES.OPW_ENGINE_RUNS} ORDER BY id DESC LIMIT 20`);
  const last = recent[0];
  const load = await currentLoad();
  return {
    current: runOut(good),
    lastAttempt: last && last.id !== good?.id ? runOut(last) : null,
    recent: recent.map(runOut),
    stock: load,
    /** A newer stock load than the run used: run again. */
    stale: !!good && !!load && good.load_id !== load.id,
    keepDays: OPW_ENGINE.KEEP_DAYS,
  };
};

export interface EngineBrief { tag: string; recommended: string | null; dispatchDay: string | null; mode: string | null; sendUnits: number; sendValue: number;
  lossValue: number; remainingUnits: number; remainingValue: number; fillPct: number | null; missing: number;
  /** Board 2026-12-15: Critical / Priority / Normal (null = not worked, or a run before the class existed). */
  poClass: string | null; classReason: string | null;
  /** 2026-12-30: the SKU the channel runs out of (null = none). */
  channelOut: ChannelOut | null;
  /** Rollout step A: the mode / dispatch / deadline / warehouse of that run (for 'mode was X: why'). */
  plan: { mode: string | null; dispatchDate: string | null; deadline: string | null; warehouse: string | null };
  /** Rollout step C: the ten outcome numbers of that run (null = not worked, or a run before step C). */
  outcome: PoOutcome | null }

/** The latest good run's answer per PO uid (for the PO level list). */
export const engineBriefs = async (): Promise<{ runId: number | null; map: Map<number, EngineBrief> }> => {
  const map = new Map<number, EngineBrief>();
  const [t] = await AppDataSource.query<{ n: number }[]>(
    'SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [TABLES.OPW_ENGINE_RUNS]);
  if (!num(t?.n)) return { runId: null, map };
  const run = await latestDoneRun();
  if (!run) return { runId: null, map };
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT po_uid, tag, recommended, dispatch_day, mode, send_units, send_value, loss_value, remaining_units, remaining_value,
            JSON_EXTRACT(detail, '$.fillPct') fill, JSON_LENGTH(JSON_EXTRACT(detail, '$.missing')) missing,
            JSON_UNQUOTE(JSON_EXTRACT(detail, '$.poClass')) poClass, JSON_UNQUOTE(JSON_EXTRACT(detail, '$.classReason')) classReason,
            JSON_UNQUOTE(JSON_EXTRACT(detail, '$.dates.mode')) planMode, JSON_UNQUOTE(JSON_EXTRACT(detail, '$.dates.dispatchDate')) planDispatch,
            JSON_UNQUOTE(JSON_EXTRACT(detail, '$.deadline')) planDeadline, facility_code, JSON_EXTRACT(detail, '$.outcome') outcome,
            JSON_EXTRACT(detail, '$.dates.channelOut') channelOut
       FROM ${TABLES.OPW_ENGINE_POS} WHERE run_id = ?`, [run.id]);
  for (const r of rows) {
    map.set(num(r.po_uid), {
      tag: txt(r.tag), recommended: r.recommended === null ? null : txt(r.recommended), dispatchDay: day(r.dispatch_day), mode: r.mode === null ? null : txt(r.mode),
      sendUnits: num(r.send_units), sendValue: num(r.send_value), lossValue: num(r.loss_value), remainingUnits: num(r.remaining_units), remainingValue: num(r.remaining_value),
      fillPct: r.fill === null || r.fill === undefined ? null : num(r.fill), missing: num(r.missing),
      poClass: !r.poClass || txt(r.poClass) === 'null' ? null : txt(r.poClass), classReason: !r.classReason || txt(r.classReason) === 'null' ? null : txt(r.classReason),
      outcome: jsonOf<PoOutcome | null>(r.outcome, null),
      channelOut: jsonOf<ChannelOut | null>(r.channelOut, null),
      plan: { mode: jtxt(r.planMode), dispatchDate: jtxt(r.planDispatch), deadline: jtxt(r.planDeadline), warehouse: r.facility_code === null ? null : txt(r.facility_code) },
    });
  }
  return { runId: run.id, map };
};

/** Step 7: a PO's final action + flags (newer run recommends something else, hold date passed). */
export interface FinalOnRow extends OpwFinalBrief { stale: boolean; holdPassed: boolean }
export const finalOnRow = (f: OpwFinalBrief | undefined, engine: EngineBrief | null, today = istToday()): FinalOnRow | null => (f ? {
  ...f,
  stale: !!engine && (engine.recommended ?? null) !== (f.recommended ?? null),
  holdPassed: f.action === OPW_ENGINE.OPTION.HOLD && !!f.holdUntil && f.holdUntil < today,
} : null);

/** GET /po-working/open-pos: step 3's list + each PO's answer of the latest good run (engine null = not run yet) + final action (step 7). */
export const listOpenPosWithEngine = async () => {
  const list = await listOpenPos();
  const { runId, map } = await engineBriefs();
  const uids = list.rows.map((r) => r.uid);
  const finals = await currentFinals(uids);
  const escalations = await currentEscalations(uids);
  const states = await uniwareStates(uids);
  const picklisted = await picklistedPackages();
  const edits = await currentDateEdits(uids);
  const today = istToday();
  // PM 2026-12-28: every shipment at RTS or further = 'Complete Orders' tab, not here (the engine still sees them)
  const poStatuses = new Map(list.rows.map((r) => [r.uid, poStatusOf(states.get(r.uid), r.uniware, r.saleOrderCode, picklisted)]));
  const open = list.rows.filter((r) => !isComplete(poStatuses.get(r.uid)!, states.get(r.uid), r.uniware, finals.get(r.uid)?.action ?? null));
  return { ...list, engineRunId: runId, uniwareSyncAt: await uniwareSyncAt(), complete: list.rows.length - open.length, warehouses: warehousesOf(open), rows: open.map((r) => {
    const engine = map.get(r.uid) ?? null;
    const f = finals.get(r.uid);
    // rollout step A: working / dispatch dates + mode worked out live (an edit or a new appointment shows at once);
    // the mode the last engine run had = 'was X: why' under the mode when it changed
    const e = edits.get(r.uid);
    const dates = planDates({ deadline: r.deadline, lanes: r.lanes, escalated: escalations.has(r.uid),
      workingEdit: editInForce(e?.working, r.deadline), dispatchEdit: editInForce(e?.dispatch, r.deadline), channelOut: engine?.channelOut }, today);
    const modeChange = modeChangeOf(engine?.plan ?? null, { mode: dates.mode, dispatchDate: dates.dispatchDate, deadline: r.deadline, warehouse: r.warehouse });
    // step 9: packages + stage from Uniware (read only)
    return { ...r, engine, dates, modeChange, final: finalOnRow(f, engine, today), pack: packBriefOf(states.get(r.uid), r.uniware, f?.action ?? null),
      poStatus: poStatuses.get(r.uid)!, escalation: escalations.get(r.uid) ?? null };
  }) };
};

/** The SKU the channel runs out of, as the latest good run saw it (a changed date keeps it until the next run). */
export const lastChannelOut = async (uid: number): Promise<ChannelOut | null> => {
  const run = await latestDoneRun();
  if (!run) return null;
  const [r] = await AppDataSource.query<Raw[]>(`SELECT JSON_EXTRACT(detail, '$.dates.channelOut') c FROM ${TABLES.OPW_ENGINE_POS} WHERE run_id = ? AND po_uid = ?`, [run.id, uid]);
  return jsonOf<ChannelOut | null>(r?.c, null);
};

/** GET /po-working/engine/pos/:uid: one PO's full answer from the latest good run. */
export const enginePo = async (rawUid: unknown) => {
  const uid = txt(rawUid);
  if (!/^[1-9]\d{0,9}$/.test(uid)) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uid);
  const run = await latestDoneRun();
  if (!run) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uid);
  const [r] = await AppDataSource.query<Raw[]>(`SELECT * FROM ${TABLES.OPW_ENGINE_POS} WHERE run_id = ? AND po_uid = ?`, [run.id, uid]);
  if (!r) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uid);
  return {
    runId: run.id, runDay: day(run.run_day), dataDay: day(run.data_day),
    uid: num(r.po_uid), poNumber: txt(r.po_number), warehouse: r.facility_code === null ? null : txt(r.facility_code), tag: txt(r.tag),
    recommended: r.recommended === null ? null : txt(r.recommended), dispatchDay: day(r.dispatch_day), mode: r.mode === null ? null : txt(r.mode),
    remainingUnits: num(r.remaining_units), remainingValue: num(r.remaining_value), sendUnits: num(r.send_units), sendValue: num(r.send_value), lossValue: num(r.loss_value),
    ...jsonOf<Record<string, unknown>>(r.detail, {}),
  };
};
