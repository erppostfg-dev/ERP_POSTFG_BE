import { AppDataSource } from '../../config/data-source';
import { INDIAN_STATES, PINCODE_LADAKH, PINCODE_LADAKH_DISTRICTS, PINCODE_NO_STATE, PINCODE_STATE_NAME, PINCODES, STATE_ALIASES } from '../../constants/pincodes';
import { MasterPincode } from '../../entities';
import { LOG_SOURCE } from '../../constants/logging';
import { log } from '../../utils/logger';
import { logError } from '../../utils/classify-error';

/*
 * Pincode -> city + state (2026-12-08, constants/pincodes.ts). The whole master (~19K rows, ~1 MB) sits in memory: read
 * once, again every REFRESH_MS, so an address check costs no query. Not loaded / table empty = no fill (as before).
 */

export interface PincodeInfo { pincode: string; city: string; state: string }

let map = new Map<string, PincodeInfo>();
let loadedAt = 0;
let loading: Promise<void> | null = null;

/** A loadedAt that makes ensurePincodes read again after EMPTY_RETRY_MS. */
const retrySoon = (): number => Date.now() - PINCODES.REFRESH_MS + PINCODES.EMPTY_RETRY_MS;

const load = async (): Promise<void> => {
  try {
    const rows = await AppDataSource.getRepository(MasterPincode).find({ select: { pincode: true, city: true, state: true } });
    map = new Map(rows.map((r) => [r.pincode, { pincode: r.pincode, city: r.city, state: r.state }]));
    // an empty list (table not loaded yet) is read again after a minute, not after REFRESH_MS
    loadedAt = rows.length ? Date.now() : retrySoon();
  } catch (err) {
    // the table may not exist yet (before the migration): no fill, try again at the next refresh
    logError(LOG_SOURCE.APP, '[pincodes] could not read master_pincodes: addresses keep the typed state until it is readable', err);
    loadedAt = retrySoon();
  } finally {
    loading = null;
  }
};

/** Reads the master when never read or stale; concurrent callers share one read. */
export const ensurePincodes = async (): Promise<void> => {
  if (loadedAt && Date.now() - loadedAt < PINCODES.REFRESH_MS) return;
  loading ??= load();
  await loading;
};

/** Forget the list (tests, after a load): the next ensurePincodes reads it again. */
export const resetPincodes = (): void => { map = new Map(); loadedAt = 0; };

/** City + state of a pincode from the list in memory (call ensurePincodes first); null = unknown. */
export const pincodeInfo = (pincode: string | null | undefined): PincodeInfo | null => (pincode ? map.get(pincode.trim()) ?? null : null);

const squashState = (s: string): string => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');
const STATE_BY_KEY = new Map<string, string>([
  ...Object.entries(STATE_ALIASES).map(([k, v]): [string, string] => [squashState(k), v]),
  ...INDIAN_STATES.map((s): [string, string] => [squashState(s), s]),
]);

/** A typed state in the list's spelling ("west bengal" -> "West Bengal", "Orissa" -> "Odisha"); null = not a state ("Noida"). */
export const stateOf = (typed: string | null | undefined): string | null => (typed ? STATE_BY_KEY.get(squashState(typed)) ?? null : null);

/** The state we save for a directory row (our spelling; Leh / Kargil = Ladakh); null = the row has none. */
export const stateName = (directoryState: string, district: string): string | null => {
  const s = directoryState.trim().toUpperCase();
  if (PINCODE_NO_STATE.includes(s)) return null;
  if (PINCODE_LADAKH_DISTRICTS.includes(district.trim().toLowerCase())) return PINCODE_LADAKH;
  return PINCODE_STATE_NAME[s] ?? s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\bAnd\b/g, 'and');
};

/**
 * One row per pincode from the directory's post-office rows: the state and district most of its offices carry (a few
 * pincodes straddle a border). Rows with no state are skipped.
 */
export const pincodesFromDirectory = (rows: { pincode: string; district: string; state: string }[]): PincodeInfo[] => {
  const by = new Map<string, { states: Map<string, number>; cities: Map<string, number> }>();
  for (const r of rows) {
    const pin = r.pincode.trim();
    if (!/^[1-9]\d{5}$/.test(pin)) continue;
    const state = stateName(r.state, r.district);
    if (!state) continue;
    const e = by.get(pin) ?? { states: new Map(), cities: new Map() };
    e.states.set(state, (e.states.get(state) ?? 0) + 1);
    const city = r.district.trim();
    if (city) e.cities.set(city, (e.cities.get(city) ?? 0) + 1);
    by.set(pin, e);
  }
  const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? '';
  return [...by.entries()].map(([pincode, e]) => ({ pincode, city: top(e.cities).slice(0, 100), state: top(e.states).slice(0, 60) }));
};

/** Writes the list (insert new, update changed; nothing deleted). Dry run = counts only. */
export const loadPincodes = async (list: PincodeInfo[], apply: boolean): Promise<{ total: number; added: number; changed: number; same: number }> => {
  const repo = AppDataSource.getRepository(MasterPincode);
  const have = new Map((await repo.find()).map((r) => [r.pincode, r]));
  const write = list.filter((p) => { const h = have.get(p.pincode); return !h || h.city !== p.city || h.state !== p.state; });
  const added = write.filter((p) => !have.has(p.pincode)).length;
  if (apply) {
    for (let i = 0; i < write.length; i += PINCODES.BATCH) {
      await repo.upsert(write.slice(i, i + PINCODES.BATCH), ['pincode']);
    }
    resetPincodes();
    log.info(LOG_SOURCE.APP, `[pincodes] loaded: ${added} added, ${write.length - added} changed, ${list.length - write.length} same`);
  }
  return { total: list.length, added, changed: write.length - added, same: list.length - write.length };
};
