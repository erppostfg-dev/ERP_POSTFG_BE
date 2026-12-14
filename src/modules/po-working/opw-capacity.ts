import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, OPW_CAPACITY, OPW_ENGINE, OPW_PACKAGES, OPW_STOCK, TABLES } from '../../constants';
import { appError } from '../../utils/AppError';
import { istToday } from '../intransit/input-store';
import { addDays } from './opw-open-pos';
import { stageOf, uniwareStates } from './opw-packages';

/*
 * Open PO Working step 8 (2026-12-07): table capacity. READ ONLY. From the engine's newest good run (opw_engine_pos),
 * so the numbers agree with the PO level and SKU short:
 *   - each PO that still needs a mother warehouse goes in the column of its pack day (overdue -> today, beyond the 7
 *     days -> Later); a PO with no plan (no recommendation, no deadline) -> No clarity with all it still needs;
 *   - rows = the channel's group (Masters & settings > Channel rules; none = Others); status rows Planned (the plan sends
 *     all that is left), Partial (it sends part), Unsolved (the units it cannot send) and the open PO count;
 *   - capacity per day = packing tables x units per table (Masters & settings > Warehouses); a warehouse without them is
 *     listed as not set and has no utilisation;
 *   - Allocated in Uniware = allocated + in process qty of the run's POs (picked, not dispatched; the engine counts them
 *     as done); Putaway pending = the run's daily stock load.
 * Internal-transfer picklist and per-day capacity changes = later (user 2026-12-07).
 */

type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : txt(v) && txt(v) !== 'null' ? txt(v).slice(0, 10) : null);
const k2 = (a: string, b: string) => `${a}\u0001${b}`;
const C = OPW_CAPACITY.COL;

interface RunRow { id: number; loadId: number | null; runDay: string | null; dataDay: string | null }
const latestRun = async (): Promise<RunRow | null> => {
  const [r] = await AppDataSource.query<Raw[]>(
    `SELECT id, load_id, DATE_FORMAT(run_day, '%Y-%m-%d') run_day, DATE_FORMAT(data_day, '%Y-%m-%d') data_day FROM ${TABLES.OPW_ENGINE_RUNS} WHERE status = ? ORDER BY id DESC LIMIT 1`,
    [OPW_ENGINE.STATUS.DONE]);
  return r ? { id: num(r.id), loadId: r.load_id === null ? null : num(r.load_id), runDay: day(r.run_day), dataDay: day(r.data_day) } : null;
};

/** Active mother warehouses + their packing rules (null = not set). */
const motherWarehouses = async () => {
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT f.code, w.packing_tables t, w.units_per_table_day u FROM ${TABLES.MASTER_FACILITIES} f
       LEFT JOIN ${TABLES.OPW_WAREHOUSES} w ON w.facility_id = f.id AND w.is_active = 1
      WHERE f.intransit_type = ? AND f.parent_facility_id IS NULL AND f.is_active = 1 ORDER BY f.code`, [OPW_STOCK.MOTHER_TYPE]);
  return rows.map((r) => {
    const tables = r.t === null || r.t === undefined ? null : num(r.t);
    const perTable = r.u === null || r.u === undefined ? null : num(r.u);
    return { code: txt(r.code), tables, unitsPerTable: perTable, capacity: tables === null || perTable === null ? null : tables * perTable };
  });
};

/** One PO's place in the grid. units = what it adds to its column; short = units it cannot send. */
interface CapacityEntry {
  uid: number; poNumber: string; channel: string | null; group: string; warehouse: string; tag: string; recommended: string | null;
  col: string; packDay: string | null; lastDispatch: string | null; units: number; status: string | null; short: number;
  sendUnits: number; remainingUnits: number; capacityShort: boolean;
}

/** Column of a pack day: overdue -> today, beyond the days -> Later, none -> No clarity. */
const columnOf = (packDay: string | null, today: string, days: readonly string[]): string => {
  if (!packDay) return C.NO_CLARITY;
  if (packDay <= today) return today;
  return days.includes(packDay) ? packDay : C.LATER;
};

const warehouseOf = (raw: unknown, mothers: string[]): string | null => {
  const v = txt(raw).trim();
  if (!v || v.toLowerCase() === OPW_CAPACITY.ALL) return null;
  if (!mothers.includes(v)) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'warehouse', code: 'FIELD_NOT_ONE_OF', message: `warehouse must be ${OPW_CAPACITY.ALL} or a mother warehouse: ${mothers.join(', ')}` }]);
  }
  return v;
};

/** The run's POs (not done / not a mother warehouse) placed in the grid, + the allocated-in-Uniware entries. */
const entriesOf = async (run: RunRow, today: string, days: readonly string[], warehouse: string | null) => {
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT e.po_uid, e.po_number, e.facility_code, e.tag, e.recommended, e.send_units, e.remaining_units,
            JSON_UNQUOTE(JSON_EXTRACT(e.detail, '$.packDay')) pd, JSON_UNQUOTE(JSON_EXTRACT(e.detail, '$.lastDispatch')) ld,
            JSON_EXTRACT(e.detail, '$.capacityShort') cs, p.channel, r.channel_group g
       FROM ${TABLES.OPW_ENGINE_POS} e
       LEFT JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = e.po_uid
       LEFT JOIN ${TABLES.MASTER_CHANNELS} c ON c.display_name = p.channel
       LEFT JOIN ${TABLES.OPW_CHANNEL_RULES} r ON r.channel_id = c.id AND r.is_active = 1
      WHERE e.run_id = ? AND e.facility_code IS NOT NULL AND e.tag NOT IN (${OPW_CAPACITY.SKIP_TAGS.map(() => '?').join(',')})${warehouse ? ' AND BINARY e.facility_code = ?' : ''}
      ORDER BY e.id`, [run.id, ...OPW_CAPACITY.SKIP_TAGS, ...(warehouse ? [warehouse] : [])]);
  const entries: CapacityEntry[] = [];
  const byKey = new Map<string, { uid: number; poNumber: string; channel: string | null; group: string; warehouse: string; tag: string; recommended: string | null; lastDispatch: string | null }>();
  for (const r of rows) {
    const base = {
      uid: num(r.po_uid), poNumber: txt(r.po_number), channel: r.channel === null || r.channel === undefined ? null : txt(r.channel),
      group: txt(r.g).trim() || OPW_CAPACITY.OTHERS_GROUP, warehouse: txt(r.facility_code), tag: txt(r.tag),
      recommended: r.recommended === null ? null : txt(r.recommended), lastDispatch: day(r.ld),
    };
    byKey.set(k2(base.poNumber, base.warehouse), base);
    if (base.tag === OPW_CAPACITY.DONE_TAG) continue;
    const send = num(r.send_units), remaining = num(r.remaining_units);
    const packDay = day(r.pd);
    const planned = !!packDay && send > 0;
    const col = planned ? columnOf(packDay, today, days) : C.NO_CLARITY;
    entries.push({
      ...base, col, packDay: planned ? packDay : null, units: planned ? send : remaining,
      status: planned ? (send >= remaining ? OPW_CAPACITY.STATUS.PLANNED : OPW_CAPACITY.STATUS.PARTIAL) : null,
      short: Math.max(0, remaining - (planned ? send : 0)), sendUnits: send, remainingUnits: remaining, capacityShort: r.cs === true || txt(r.cs) === 'true',
    });
  }
  // picked / in process in Uniware, not dispatched (the engine counts these as done): their own column
  if (run.loadId !== null && byKey.size) {
    const so = await AppDataSource.query<Raw[]>(
      `SELECT po_number p, facility_code f, SUM(allocated_qty + in_process_qty) q FROM ${TABLES.OPW_SO_LINES}
        WHERE load_id = ?${warehouse ? ' AND BINARY facility_code = ?' : ''} GROUP BY po_number, facility_code HAVING q > 0`,
      [run.loadId, ...(warehouse ? [warehouse] : [])]);
    // step 9: the Uniware sync's package state splits it: packed (not RTS) = its own column; RTS / dispatched = off the tables
    const states = await uniwareStates([...byKey.values()].map((b) => b.uid));
    for (const s of so) {
      const b = byKey.get(k2(txt(s.p), txt(s.f)));
      if (!b) continue;
      const stage = stageOf(states.get(b.uid), null);
      if (stage === OPW_PACKAGES.STAGE.RTS || stage === OPW_PACKAGES.STAGE.DISPATCHED || stage === OPW_PACKAGES.STAGE.CANCELLED) continue;
      entries.push({ ...b, col: stage === OPW_PACKAGES.STAGE.PACKED ? C.PACKED : C.ALLOCATED, packDay: null, units: num(s.q), status: null, short: 0, sendUnits: 0, remainingUnits: 0, capacityShort: false });
    }
  }
  return entries;
};

const putawayOf = async (run: RunRow, warehouse: string | null, mothers: string[]): Promise<number> => {
  if (run.loadId === null || !mothers.length) return 0;
  const list = warehouse ? [warehouse] : mothers;
  const [r] = await AppDataSource.query<Raw[]>(
    `SELECT SUM(putaway_pending) q FROM ${TABLES.OPW_STOCK_SKUS} WHERE load_id = ? AND facility_code IN (${list.map(() => '?').join(',')})`, [run.loadId, ...list]);
  return num(r?.q);
};

/** GET /po-working/capacity?warehouse=all|<mother> */
export const capacityGrid = async (query: Record<string, unknown>) => {
  const today = istToday();
  const days = Array.from({ length: OPW_CAPACITY.DAYS }, (_, i) => addDays(today, i));
  const mothers = await motherWarehouses();
  const codes = mothers.map((m) => m.code);
  const warehouse = warehouseOf(query.warehouse, codes);
  const columns = [...days, C.LATER, C.NO_CLARITY, C.ALLOCATED, C.PACKED, C.PUTAWAY];
  const picked = warehouse ? mothers.filter((m) => m.code === warehouse) : mothers;
  const set = picked.filter((m) => m.capacity !== null);
  const capacityUnits = set.length ? set.reduce((a, m) => a + m.capacity!, 0) : null;
  const tables = set.reduce((a, m) => a + m.tables!, 0);
  const base = {
    today, days, columns, warehouse: warehouse ?? OPW_CAPACITY.ALL,
    warehouses: mothers,
    capacity: { units: capacityUnits, tables: set.length ? tables : null, unitsPerTable: capacityUnits !== null && tables > 0 ? Math.round((capacityUnits / tables) * 100) / 100 : null,
      notSet: picked.filter((m) => m.capacity === null).map((m) => m.code) },
    warnPct: OPW_CAPACITY.WARN_PCT, fullPct: OPW_CAPACITY.FULL_PCT,
  };
  const run = await latestRun();
  if (!run) return { ...base, run: null, groups: [], status: { planned: {}, partial: {}, unsolved: {} }, openPos: {}, totals: {}, perDay: [] };

  const entries = await entriesOf(run, today, days, warehouse);
  const putaway = await putawayOf(run, warehouse, codes);
  const add = (m: Record<string, number>, col: string, v: number) => { if (v) m[col] = (m[col] ?? 0) + v; };
  const groupMap = new Map<string, Record<string, number>>();
  const status = { planned: {} as Record<string, number>, partial: {} as Record<string, number>, unsolved: {} as Record<string, number> };
  const openPos: Record<string, number> = {};
  const totals: Record<string, number> = {};
  for (const e of entries) {
    const g = groupMap.get(e.group) ?? {};
    groupMap.set(e.group, g);
    add(g, e.col, e.units); add(totals, e.col, e.units);
    if (e.col === C.ALLOCATED || e.col === C.PACKED) continue;
    openPos[e.col] = (openPos[e.col] ?? 0) + 1;
    if (e.status === OPW_CAPACITY.STATUS.PLANNED) add(status.planned, e.col, e.units);
    if (e.status === OPW_CAPACITY.STATUS.PARTIAL) add(status.partial, e.col, e.units);
    add(status.unsolved, e.col, e.short);
  }
  if (putaway) { groupMap.set(OPW_CAPACITY.PUTAWAY_GROUP, { [C.PUTAWAY]: putaway }); add(totals, C.PUTAWAY, putaway); }
  const groups = [...groupMap].map(([name, cells]) => ({ name, cells, total: Object.values(cells).reduce((a, v) => a + v, 0) }))
    .sort((a, b) => Number(a.name === OPW_CAPACITY.PUTAWAY_GROUP) - Number(b.name === OPW_CAPACITY.PUTAWAY_GROUP)
      || Number(a.name === OPW_CAPACITY.OTHERS_GROUP) - Number(b.name === OPW_CAPACITY.OTHERS_GROUP) || b.total - a.total || a.name.localeCompare(b.name));

  // utilisation only over the warehouses that have their tables set (a warehouse without them would read as empty)
  const withCap = new Set(set.map((m) => m.code));
  const perDay = days.map((d) => {
    const units = totals[d] ?? 0;
    const counted = entries.filter((e) => e.col === d && withCap.has(e.warehouse)).reduce((a, e) => a + e.units, 0);
    return { day: d, units, capacity: capacityUnits, utilisationPct: capacityUnits ? Math.round((counted / capacityUnits) * 1000) / 10 : null,
      capacityShortPos: entries.filter((e) => e.col === d && e.capacityShort).length };
  });
  return { ...base, run: { id: run.id, runDay: run.runDay, dataDay: run.dataDay }, groups, status, openPos, totals, perDay };
};

/** GET /po-working/capacity/pos?warehouse=&col=&group= : the POs behind a cell (group empty = the whole column). */
export const capacityPos = async (query: Record<string, unknown>) => {
  const today = istToday();
  const days = Array.from({ length: OPW_CAPACITY.DAYS }, (_, i) => addDays(today, i));
  const codes = (await motherWarehouses()).map((m) => m.code);
  const warehouse = warehouseOf(query.warehouse, codes);
  const col = txt(query.col).trim();
  const okCols: string[] = [...days, C.LATER, C.NO_CLARITY, C.ALLOCATED, C.PACKED];
  if (!okCols.includes(col)) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'col', code: 'FIELD_NOT_ONE_OF', message: `col must be one of ${okCols.join(', ')}` }]);
  }
  const group = txt(query.group).trim();
  const run = await latestRun();
  if (!run) return { warehouse: warehouse ?? OPW_CAPACITY.ALL, col, group: group || null, pos: [], truncated: false };
  const list = (await entriesOf(run, today, days, warehouse)).filter((e) => e.col === col && (!group || e.group === group));
  return {
    warehouse: warehouse ?? OPW_CAPACITY.ALL, col, group: group || null,
    pos: list.slice(0, OPW_CAPACITY.MAX_POS).map((e) => ({
      uid: e.uid, poNumber: e.poNumber, channel: e.channel, group: e.group, warehouse: e.warehouse, tag: e.tag, recommended: e.recommended,
      packDay: e.packDay, lastDispatch: e.lastDispatch, units: e.units, status: e.status, short: e.short, capacityShort: e.capacityShort,
    })),
    truncated: list.length > OPW_CAPACITY.MAX_POS,
  };
};
