import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { OPW_MASTER, OPW_PINCODE_RE, OPW_TAT_FILE, TABLES } from '../../constants';
import { bulkRunIn, BulkResult, OpwActor } from './opw-masters.service';

/*
 * Logistics' TAT file -> rate cities + pincodes + lanes (npm run opw:load-tat; user 2026-12-03, tat_master.xlsx).
 *   - one row per pincode x warehouse (GGN / BHW: OPW_TAT_FILE.WAREHOUSES), days per mode, "NA" = mode not used;
 *   - rate city names written as people read them (REST OF NORTH -> Rest of North);
 *   - a pincode under two rate cities = left out (listed; its location falls back to its city);
 *   - one lane with different days on different pincodes = the SLOWEST per mode (listed for logistics);
 *   - warehouses in the same building (OPW_TAT_FILE.SAME_BUILDING) get a copy of that warehouse's lanes;
 *   - written through the bulk rules (same checks; a filled cell changes the value, so a corrected file can be loaded
 *     again; History source excel_load), all three masters in ONE transaction: all or nothing.
 * Dry run = the same in a transaction that is rolled back (nothing kept); without the opw tables on the DB = file only.
 */

type ModeKey = keyof typeof OPW_TAT_FILE.MODES;
const MODE_KEYS = Object.keys(OPW_TAT_FILE.MODES) as ModeKey[];

export interface TatPlan {
  fileRows: number;
  rateCities: string[];
  pincodes: { pincode: string; rateCity: string }[];
  lanes: ({ warehouse: string; rateCity: string; copiedFrom?: string } & Record<ModeKey, number | null>)[];
  /** Pincodes under more than one rate city (left out). */
  pincodeConflicts: { pincode: string; rateCities: string[] }[];
  /** Lanes whose pincodes disagree on the days (the slowest is loaded). */
  laneDayConflicts: { warehouse: string; rateCity: string; mode: string; values: string[] }[];
  /** File rows not read (unknown warehouse, bad pincode, no rate city, a day that is not a number). */
  badRows: { row: number; problem: string }[];
  /** Per master: the bulk check (dry run) / apply result. */
  results: Partial<Record<string, BulkResult>>;
  tableMissing: boolean;
}

/** REST OF NORTH -> Rest of North; HYDERABAD -> Hyderabad. */
const rateCityName = (s: string): string =>
  s.trim().replace(/\s+/g, ' ').toLowerCase().split(' ')
    .map((w, i) => (i > 0 && (OPW_TAT_FILE.LOWER_WORDS as readonly string[]).includes(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');

/** Reads the file's rows into what the masters need (no DB). */
const planTat = (grid: string[][]): Omit<TatPlan, 'results' | 'tableMissing'> => {
  const hi = grid.findIndex((r) => r.some((c) => c.trim().toLowerCase() === OPW_TAT_FILE.COL_PINCODE));
  if (hi < 0) throw new Error(`no "${OPW_TAT_FILE.COL_PINCODE}" column in the file`);
  const head = grid[hi].map((h) => h.trim().toLowerCase());
  const col = (name: string) => {
    const i = head.indexOf(name);
    if (i < 0) throw new Error(`column "${name}" missing (found: ${grid[hi].join(', ')})`);
    return i;
  };
  const [pi, ci, wi] = [col(OPW_TAT_FILE.COL_PINCODE), col(OPW_TAT_FILE.COL_RATE_CITY), col(OPW_TAT_FILE.COL_WAREHOUSE)];
  const mi = Object.fromEntries(MODE_KEYS.map((k) => [k, col(OPW_TAT_FILE.MODES[k])])) as Record<ModeKey, number>;

  const badRows: TatPlan['badRows'] = [];
  const cities = new Set<string>();
  const pinCities = new Map<string, Set<string>>();
  // lane key warehouse|rate city -> per mode: every value seen (null = not used)
  const laneDays = new Map<string, Record<ModeKey, Set<number | null>>>();
  let fileRows = 0;
  for (const [i, r] of grid.slice(hi + 1).entries()) {
    const cell = (c: number) => (r[c] ?? '').trim();
    if (!r.some((c) => c && c.trim())) continue;
    fileRows += 1;
    const row = hi + i + 2;
    const pin = cell(pi).replace(/\.0+$/, '');
    const city = cell(ci) ? rateCityName(cell(ci)) : '';
    const wh = OPW_TAT_FILE.WAREHOUSES[cell(wi).toUpperCase()];
    if (!city) { badRows.push({ row, problem: 'no rate city' }); continue; }
    if (!wh) { badRows.push({ row, problem: `warehouse "${cell(wi)}" unknown (known: ${Object.keys(OPW_TAT_FILE.WAREHOUSES).join(', ')})` }); continue; }
    const days: Partial<Record<ModeKey, number | null>> = {};
    let bad = '';
    for (const k of MODE_KEYS) {
      const v = cell(mi[k]);
      if ((OPW_TAT_FILE.NOT_USED as readonly string[]).includes(v.toLowerCase())) { days[k] = null; continue; }
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) bad = `${OPW_TAT_FILE.MODES[k]} "${v}" is not a whole number of days`;
      else days[k] = n;
    }
    if (bad) { badRows.push({ row, problem: bad }); continue; }
    cities.add(city);
    if (OPW_PINCODE_RE.test(pin)) {
      const set = pinCities.get(pin) ?? new Set<string>();
      set.add(city);
      pinCities.set(pin, set);
    } else badRows.push({ row, problem: `pincode "${pin}" is not 6 digits (lane days still read)` });
    const key = `${wh}|${city}`;
    const lane = laneDays.get(key) ?? (Object.fromEntries(MODE_KEYS.map((k) => [k, new Set()])) as Record<ModeKey, Set<number | null>>);
    for (const k of MODE_KEYS) lane[k].add(days[k] ?? null);
    laneDays.set(key, lane);
  }

  const pincodes: TatPlan['pincodes'] = [];
  const pincodeConflicts: TatPlan['pincodeConflicts'] = [];
  for (const [pincode, set] of [...pinCities].sort(([a], [b]) => a.localeCompare(b))) {
    if (set.size > 1) pincodeConflicts.push({ pincode, rateCities: [...set].sort() });
    else pincodes.push({ pincode, rateCity: [...set][0] });
  }
  const lanes: TatPlan['lanes'] = [];
  const laneDayConflicts: TatPlan['laneDayConflicts'] = [];
  for (const [key, modes] of [...laneDays].sort(([a], [b]) => a.localeCompare(b))) {
    const [warehouse, rateCity] = key.split('|');
    const lane = { warehouse, rateCity } as TatPlan['lanes'][number];
    for (const k of MODE_KEYS) {
      const vals = [...modes[k]];
      const nums = vals.filter((v): v is number => v !== null);
      // the slowest (worst case); a mode used on some pincodes only still counts as used
      lane[k] = nums.length ? Math.max(...nums) : null;
      if (vals.length > 1) laneDayConflicts.push({ warehouse, rateCity, mode: OPW_TAT_FILE.MODES[k], values: [...nums.sort((a, b) => a - b).map(String), ...(vals.includes(null) ? ['NA'] : [])] });
    }
    lanes.push(lane);
  }
  for (const [copy, from] of Object.entries(OPW_TAT_FILE.SAME_BUILDING)) {
    for (const l of lanes.filter((x) => x.warehouse === from && !x.copiedFrom)) lanes.push({ ...l, warehouse: copy, copiedFrom: from });
  }
  return { fileRows, rateCities: [...cities].sort(), pincodes, lanes, pincodeConflicts, laneDayConflicts, badRows };
};

const dryRun = new Error('dry run: rolled back');

/** Checks (dry run, rolled back) or loads (apply) the plan into the three masters, in one transaction. */
export const loadTat = async (grid: string[][], apply: boolean, by: OpwActor): Promise<TatPlan> => {
  const plan: TatPlan = { ...planTat(grid), results: {}, tableMissing: false };
  const [{ n }] = await AppDataSource.query<{ n: number }[]>(
    'SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', [TABLES.OPW_RATE_CITIES]);
  plan.tableMissing = !Number(n);
  if (plan.tableMissing) {
    if (apply) throw new Error(`${TABLES.OPW_RATE_CITIES} is not on this DB: run the migration first`);
    return plan;
  }
  const remark = 'Logistics TAT file (tat_master) load';
  const days = (v: number | null) => (v === null ? '' : String(v));
  const steps: [string, Record<string, string>[]][] = [
    [OPW_MASTER.RATE_CITY, plan.rateCities.map((c) => ({ rateCity: c }))],
    [OPW_MASTER.PINCODE, plan.pincodes.map((p) => ({ pincode: p.pincode, rateCity: p.rateCity }))],
    [OPW_MASTER.LANE, plan.lanes.map((l) => ({ warehouse: l.warehouse, rateCity: l.rateCity, ...Object.fromEntries(MODE_KEYS.map((k) => [k, days(l[k])])) }))],
  ];
  try {
    await AppDataSource.transaction(async (m: EntityManager) => {
      for (const [type, rows] of steps) {
        if (!rows.length) continue;
        // check first; then write (also in the dry run, so the next master sees these rows; rolled back at the end)
        const check = await bulkRunIn(m, type, { rows, remark }, by, false);
        plan.results[type] = check;
        if (check.counts.error) {
          if (apply) throw new Error(`${type}: ${check.counts.error} row(s) with problems: nothing loaded`);
          break;
        }
        plan.results[type] = await bulkRunIn(m, type, { rows, remark }, by, true);
      }
      if (!apply) throw dryRun;
    });
  } catch (e) {
    if (e !== dryRun) throw e;
  }
  return plan;
};
