import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import {
  D2C_LIMITS, D2C_PEPIMS_SHIPMENT_ORDERS, D2C_STATE_KEY, D2C_TRANSFER_TYPE, d2cOpenSaleReferenceId, d2cReferenceId, d2cSaleOrderCode, d2cTransferCode, d2cTransferMonth, IST_OFFSET_MS,
  PEPIMS_DATABASE, TABLES,
} from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { log } from '../../utils/logger';
import { D2cSettings, jsonOf } from './settings';

/*
 * Codes of a transfer (plan 2.7 / 2.10 + the user's answers, 2026-11-03):
 *   - Transfer ID IT-<FY>-<MM>-<NNN>: app_state d2c:transfer-code { month, last }, month of the day it is created.
 *   - Reference ID <location PO prefix>|DDMonYYYY|<tag><serial>: ONE daily counter for all transfers, keyed by PO date,
 *     in app_state d2c:ref-serial { byDate }. While PEPIMS may still raise transfers (no cutover date yet, or less than
 *     D2C_LIMITS.PEPIMS_REREAD_DAYS after it) every take re-reads PEPIMS's highest serial of that day (read only), so
 *     we never reuse a number PEPIMS already gave.
 *   - Open Sale reference <prefix>|DDMonYYYY|<NN>|<Xx> (user, 2026-12-09): its own serial per location prefix and PO
 *     date (byPrefixDate '<prefix>|YYYY-MM-DD', same app_state row), 01 upward; above that prefix's other references
 *     of the day (ours and PEPIMS's), and the daily counter is raised to it so no later reference repeats the number.
 * Both rows are locked (SELECT ... FOR UPDATE) inside the transaction that inserts the transfers; always in the order
 * transfer-code, then ref-serial, so two saves cannot deadlock.
 */

const DAY_MS = 86_400_000;
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const DMY = /^(\d{1,2})-(\d{1,2})-(\d{4})$/;

/** Today in India (YYYY-MM-DD). */
export const todayIst = (now = new Date()): string => new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/** A real calendar day given as YYYY-MM-DD or DD-MM-YYYY -> YYYY-MM-DD; anything else -> null. */
export const parseDay = (raw: unknown): string | null => {
  const s = typeof raw === 'string' ? raw.trim() : '';
  let y: number;
  let mo: number;
  let d: number;
  const a = YMD.exec(s);
  const b = DMY.exec(s);
  if (a) [y, mo, d] = [Number(a[1]), Number(a[2]), Number(a[3])];
  else if (b) [d, mo, y] = [Number(b[1]), Number(b[2]), Number(b[3])];
  else return null;
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return t.toISOString().slice(0, 10);
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DMY_SLASH = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const D_MON_Y = /^(\d{1,2})[- ]?([A-Za-z]{3})[A-Za-z]*[- ]?(\d{2}|\d{4})$/;

/**
 * An upload Date (user, 2026-12-10; Excel re-saves dates in the PC's style): everything parseDay reads plus D/M/YYYY,
 * D-Mon-YY, D-Mon-YYYY and DMonYYYY, always day first ("10/12/2026" = 10 December). A real calendar day -> YYYY-MM-DD.
 */
export const parseUploadDay = (raw: unknown): string | null => {
  const plain = parseDay(raw);
  if (plain) return plain;
  const s = typeof raw === 'string' ? raw.trim() : '';
  let y: number;
  let mo: number;
  let d: number;
  const a = DMY_SLASH.exec(s);
  const b = D_MON_Y.exec(s);
  if (a) [d, mo, y] = [Number(a[1]), Number(a[2]), Number(a[3])];
  else if (b) {
    mo = MONTHS.indexOf(b[2].toLowerCase()) + 1;
    if (!mo) return null;
    d = Number(b[1]);
    y = b[3].length === 2 ? 2000 + Number(b[3]) : Number(b[3]);
  } else return null;
  return parseDay(`${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
};

export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The date part of a reference ID: 2026-11-05 -> 05Nov2026. */
export const refDateToken = (day: string): string => d2cReferenceId('', day, D2C_TRANSFER_TYPE.REGULAR, 0).split('|')[1];

/**
 * The serial of a PEPIMS / our reference ID of that day (tag letters skipped), or null when it is not one of that day.
 * Also reads the Open Sale shape <prefix>|DDMonYYYY|NN|<Xx> (2026-12-09).
 */
export const serialOfReference = (poNumber: string, day: string): number | null => {
  const token = refDateToken(day);
  const m = new RegExp(`\\|${token}\\|[A-Za-z ]*(\\d+)(?:\\|[^|]*)?\\s*$`, 'i').exec(poNumber ?? '');
  return m ? Number(m[1]) : null;
};

/** The location prefix of a reference ID (the part before the first '|'), or null. */
export const prefixOfReference = (ref: string | null): string | null => {
  const i = (ref ?? '').indexOf('|');
  return i > 0 ? (ref as string).slice(0, i).trim() || null : null;
};

/** The tag of an Open Sale reference the tool would build for this prefix and PO date, or null when it is not one. */
export const openSaleTagOf = (ref: string | null, prefix: string | null, day: string | null): string | null => {
  if (!ref || !prefix || !day) return null;
  const m = /^(.*)\|([^|]+)\|(\d+)\|([^|]+)$/.exec(ref);
  if (!m || m[1] !== prefix || m[2] !== refDateToken(day)) return null;
  return ref === d2cOpenSaleReferenceId(prefix, day, Number(m[3]), m[4]) ? m[4] : null;
};

/** Key of the per-location serial: '<prefix>|YYYY-MM-DD'. */
const prefixKey = (prefix: string, day: string): string => `${prefix}|${day}`;
const dayOfKey = (k: string): string => k.slice(k.lastIndexOf('|') + 1);

/** A LIKE pattern for '<prefix>|<token>|%' with % _ ! escaped by '!' (mCaff_ has a '_'). */
export const prefixDayLike = (prefix: string, day: string): string =>
  `${`${prefix}|${refDateToken(day)}|`.replace(/[!%_]/g, (c) => `!${c}`)}%`;

/** A reference ID the tool would generate for this location prefix, PO date and type (any serial). */
export const isGeneratedReference = (ref: string | null, prefix: string | null, day: string | null, type: string | null): boolean => {
  if (!ref || !prefix || !day || !type) return false;
  const n = serialOfReference(ref, day);
  return n !== null && ref === d2cReferenceId(prefix, day, type, n);
};

/** Is PEPIMS still read on every take? Before a cutover date is set, and until cutoverDate + PEPIMS_REREAD_DAYS. */
export const shouldReadPepims = (cutoverDate: string | null, today: string): boolean =>
  !cutoverDate || today < addDays(cutoverDate, D2C_LIMITS.PEPIMS_REREAD_DAYS);

/** Next reference serial of a day: above both our counter and PEPIMS's highest. */
export const nextRefSerial = (stored: number, pepimsMax: number): number => Math.max(stored, pepimsMax) + 1;

/** d2c:ref-serial without days older than keepDays before today (the day being taken is always kept). */
export const pruneByDate = (
  byDate: Record<string, number>, today: string, keep: string[] = [], dayOf: (k: string) => string = (k) => k,
): Record<string, number> => {
  const oldest = addDays(today, -D2C_LIMITS.REF_SERIAL_KEEP_DAYS);
  return Object.fromEntries(Object.entries(byDate).filter(([k]) => dayOf(k) >= oldest || keep.includes(dayOf(k))));
};

/** Next transfer serial of the month (back to 1 in a new month). */
export const nextTransferSerial = (state: { month: string | null; last: number }, month: string): { month: string; last: number } =>
  ({ month, last: state.month === month ? Number(state.last || 0) + 1 : 1 });

// ---- database ----------------------------------------------------------------------------------------------------

type Q = Pick<EntityManager, 'query'>;
type RefState = { byDate: Record<string, number>; byPrefixDate?: Record<string, number> };
type CodeState = { month: string | null; last: number };

/**
 * Locks an app_state row (seeded by the migration) and returns its value. Only when the row is missing is it added
 * first: an INSERT IGNORE on an existing row would take a shared lock, and two saves upgrading it would deadlock.
 */
const lockState = async <T>(m: EntityManager, key: string, fallback: T): Promise<T> => {
  const select = () => m.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ? FOR UPDATE`, [key]);
  let [row] = await select();
  if (!row) {
    await m.query(`INSERT IGNORE INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), NOW())`, [key, JSON.stringify(fallback)]);
    [row] = await select();
  }
  return jsonOf<T>(row?.value, fallback);
};

const saveState = (m: EntityManager, key: string, value: unknown) =>
  m.query(`UPDATE ${TABLES.APP_STATE} SET value = CAST(? AS JSON), updated_at = NOW() WHERE state_key = ?`, [JSON.stringify(value), key]);

/** MySQL errors that mean "PEPIMS is not on this server" (the test database, a laptop copy): read as 0, logged. */
const PEPIMS_ABSENT = new Set(['ER_BAD_DB_ERROR', 'ER_NO_SUCH_TABLE', 'ER_DBACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR']);

/** PEPIMS's highest reference serial of a PO date (read only; plan 2.7). */
export const pepimsMaxSerial = async (q: Q, day: string): Promise<number> => {
  try {
    const rows = await q.query<{ poNumber: string | null }[]>(
      `SELECT poNumber FROM \`${PEPIMS_DATABASE}\`.\`${D2C_PEPIMS_SHIPMENT_ORDERS}\` WHERE poNumber LIKE ?`,
      [`%|${refDateToken(day)}|%`],
    );
    return rows.reduce((max, r) => Math.max(max, serialOfReference(String(r.poNumber ?? ''), day) ?? 0), 0);
  } catch (err) {
    const code = (err as { code?: string }).code ?? '';
    if (!PEPIMS_ABSENT.has(code)) throw err;
    log.warn(LOG_SOURCE.DB, '[d2c] PEPIMS shipment_orders not readable here: its reference serials are not checked', { code });
    return 0;
  }
};

/** PEPIMS's highest serial of one location prefix on a PO date (read only; Open Sale serials, 2026-12-09). */
export const pepimsMaxSerialFor = async (q: Q, prefix: string, day: string): Promise<number> => {
  try {
    const rows = await q.query<{ poNumber: string | null }[]>(
      `SELECT poNumber FROM \`${PEPIMS_DATABASE}\`.\`${D2C_PEPIMS_SHIPMENT_ORDERS}\` WHERE poNumber LIKE ? ESCAPE '!'`,
      [prefixDayLike(prefix, day)],
    );
    return rows.reduce((max, r) => Math.max(max, serialOfReference(String(r.poNumber ?? ''), day) ?? 0), 0);
  } catch (err) {
    const code = (err as { code?: string }).code ?? '';
    if (!PEPIMS_ABSENT.has(code)) throw err;
    return 0;
  }
};

/** Our own highest serial of one location prefix on a PO date (saved transfers; read once per prefix and day). */
export const ownMaxSerialFor = async (q: Q, prefix: string, day: string): Promise<number> => {
  const rows = await q.query<{ poNumber: string | null }[]>(
    `SELECT poNumber FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE transferCode IS NOT NULL AND poNumber LIKE ? ESCAPE '!'`,
    [prefixDayLike(prefix, day)],
  );
  return rows.reduce((max, r) => Math.max(max, serialOfReference(String(r.poNumber ?? ''), day) ?? 0), 0);
};

/**
 * Every PO number (any channel, lower case) of one location prefix on a PO date: a generated tagged reference must not
 * be one of them (2026-12-10: a channel PO or a number typed in an earlier file may already hold it).
 */
export const usedNumbersFor = async (q: Q, prefix: string, day: string): Promise<Set<string>> => {
  const rows = await q.query<{ poNumber: string | null }[]>(
    `SELECT poNumber FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE poNumber LIKE ? ESCAPE '!'`,
    [prefixDayLike(prefix, day)],
  );
  return new Set(rows.map((r) => String(r.poNumber ?? '').trim().toLowerCase()));
};

/** Reference serials of one transaction: the row stays locked until it commits; PEPIMS read once per day. */
export class RefSerials {
  private pepims = new Map<string, number>();
  private taken: string[] = [];
  private byPrefix: Record<string, number>;
  /** prefix|day whose saved transfers were read (once each; a noted sheet number no longer skips the read). */
  private ownRead = new Set<string>();
  private used = new Map<string, Set<string>>();

  private constructor(private m: EntityManager, private state: RefState, private readPepims: boolean, private today: string) {
    this.byPrefix = { ...(state.byPrefixDate ?? {}) };
  }

  static async open(m: EntityManager, settings: D2cSettings, today: string): Promise<RefSerials> {
    const state = await lockState<RefState>(m, D2C_STATE_KEY.REF_SERIAL, { byDate: {} });
    return new RefSerials(m, { byDate: { ...(state.byDate ?? {}) }, byPrefixDate: state.byPrefixDate }, shouldReadPepims(settings.cutoverDate, today), today);
  }

  private raisePrefix(prefix: string | null | undefined, day: string, n: number): void {
    if (!prefix) return;
    const k = prefixKey(prefix, day);
    this.byPrefix[k] = Math.max(Number(this.byPrefix[k] ?? 0), n);
  }

  /** The next daily serial (all locations); given the prefix, that location's Open Sale serial goes up to it too. */
  async take(day: string, prefix?: string | null): Promise<number> {
    if (this.readPepims && !this.pepims.has(day)) this.pepims.set(day, await pepimsMaxSerial(this.m, day));
    const next = nextRefSerial(Number(this.state.byDate[day] ?? 0), this.pepims.get(day) ?? 0);
    this.state.byDate[day] = next;
    this.raisePrefix(prefix, day, next);
    this.taken.push(day);
    return next;
  }

  /**
   * The next Open Sale serial of one location on a PO date: 1 + the highest of its stored serial, that prefix's PEPIMS
   * references (while PEPIMS is read) and, the first time the prefix and day are seen, our saved references of it.
   */
  async takeFor(prefix: string, day: string): Promise<number> {
    const k = prefixKey(prefix, day);
    let floor = Number(this.byPrefix[k] ?? 0);
    if (!this.ownRead.has(k)) {
      floor = Math.max(floor, await ownMaxSerialFor(this.m, prefix, day));
      this.ownRead.add(k);
    }
    if (this.readPepims) floor = Math.max(floor, await pepimsMaxSerialFor(this.m, prefix, day));
    const next = floor + 1;
    this.byPrefix[k] = next;
    // the daily counter never hands this number out again
    this.state.byDate[day] = Math.max(Number(this.state.byDate[day] ?? 0), next);
    this.taken.push(day);
    return next;
  }

  /**
   * A tagged reference <prefix>|<date>|<NN>|<tag> that is free: serials are taken (takeFor) until the number is neither
   * in `avoid` (the file's own PO numbers, lower case) nor already a PO number (any channel). Gives up after
   * D2C_LIMITS.TAGGED_REF_MAX_TRIES.
   */
  async nextTaggedRef(prefix: string, day: string, tag: string, avoid: ReadonlySet<string> = new Set()): Promise<string> {
    const k = prefixKey(prefix, day);
    if (!this.used.has(k)) this.used.set(k, await usedNumbersFor(this.m, prefix, day));
    const used = this.used.get(k) as Set<string>;
    for (let i = 0; i < D2C_LIMITS.TAGGED_REF_MAX_TRIES; i++) {
      const ref = d2cOpenSaleReferenceId(prefix, day, await this.takeFor(prefix, day), tag);
      const low = ref.toLowerCase();
      if (!avoid.has(low) && !used.has(low)) {
        used.add(low);
        return ref;
      }
    }
    throw new Error(`no free reference for ${prefix} on ${day} after ${D2C_LIMITS.TAGGED_REF_MAX_TRIES} tries`);
  }

  /** A PO number from the sheet of that day: the counters go up to its serial, so a generated one never repeats it. */
  note(day: string, ref: string): void {
    const n = serialOfReference(ref, day);
    if (n === null) return;
    this.state.byDate[day] = Math.max(Number(this.state.byDate[day] ?? 0), n);
    this.raisePrefix(prefixOfReference(ref), day, n);
    this.taken.push(day);
  }

  async save(): Promise<void> {
    const byPrefixDate = pruneByDate(this.byPrefix, this.today, this.taken, dayOfKey);
    await saveState(this.m, D2C_STATE_KEY.REF_SERIAL, {
      byDate: pruneByDate(this.state.byDate, this.today, this.taken),
      ...(Object.keys(byPrefixDate).length ? { byPrefixDate } : {}),
    });
  }
}

/** `n` transfer codes for transfers created today, in order. */
export const takeTransferCodes = async (m: EntityManager, today: string, n: number): Promise<string[]> => {
  let state = await lockState<CodeState>(m, D2C_STATE_KEY.TRANSFER_CODE, { month: null, last: 0 });
  const month = d2cTransferMonth(today);
  const codes: string[] = [];
  for (let i = 0; i < n; i++) {
    state = nextTransferSerial(state, month);
    codes.push(d2cTransferCode(today, state.last));
  }
  await saveState(m, D2C_STATE_KEY.TRANSFER_CODE, state);
  return codes;
};

/**
 * The reference IDs the next saves would get, without a lock (preview: "may change on save"). `wanted` in save order;
 * serials of the same day follow each other.
 */
export const peekReferences = async (
  wanted: { prefix: string; poDate: string; type: string; fixed?: string | null; tag?: string | null }[],
  settings: D2cSettings,
  today: string,
  q: Q = AppDataSource.manager,
): Promise<string[]> => {
  if (!wanted.length) return [];
  const [row] = await q.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [D2C_STATE_KEY.REF_SERIAL]);
  const stored = jsonOf<RefState>(row?.value, { byDate: {} });
  const byDate = { ...(stored.byDate ?? {}) };
  const byPrefix: Record<string, number> = { ...(stored.byPrefixDate ?? {}) };
  const raise = (prefix: string | null, day: string, n: number) => {
    if (prefix) byPrefix[prefixKey(prefix, day)] = Math.max(Number(byPrefix[prefixKey(prefix, day)] ?? 0), n);
  };
  const read = shouldReadPepims(settings.cutoverDate, today);
  const pepims = new Map<string, number>();
  const out: string[] = [];
  const ownRead = new Set<string>();
  const used = new Map<string, Set<string>>();
  const avoid = new Set(wanted.filter((w) => w.fixed).map((w) => (w.fixed as string).trim().toLowerCase()));
  // a PO number from the sheet keeps its serial: generated ones of that day go above it
  for (const w of wanted) {
    const n = w.fixed ? serialOfReference(w.fixed, w.poDate) : null;
    if (n === null) continue;
    byDate[w.poDate] = Math.max(Number(byDate[w.poDate] ?? 0), n);
    raise(prefixOfReference(w.fixed as string), w.poDate, n);
  }
  for (const w of wanted) {
    if (w.fixed) {
      out.push(w.fixed);
      continue;
    }
    if (w.tag != null) {
      // Open Sale shape: that location's own serial
      const k = prefixKey(w.prefix, w.poDate);
      let floor = Number(byPrefix[k] ?? 0);
      if (!ownRead.has(k)) {
        floor = Math.max(floor, await ownMaxSerialFor(q, w.prefix, w.poDate));
        ownRead.add(k);
      }
      if (read) floor = Math.max(floor, await pepimsMaxSerialFor(q, w.prefix, w.poDate));
      if (!used.has(k)) used.set(k, await usedNumbersFor(q, w.prefix, w.poDate));
      const taken = used.get(k) as Set<string>;
      let ref = '';
      for (let i = 0; i < D2C_LIMITS.TAGGED_REF_MAX_TRIES; i++) {
        floor += 1;
        ref = d2cOpenSaleReferenceId(w.prefix, w.poDate, floor, w.tag);
        if (!avoid.has(ref.toLowerCase()) && !taken.has(ref.toLowerCase())) break;
      }
      taken.add(ref.toLowerCase());
      byPrefix[k] = floor;
      byDate[w.poDate] = Math.max(Number(byDate[w.poDate] ?? 0), floor);
      out.push(ref);
      continue;
    }
    if (read && !pepims.has(w.poDate)) pepims.set(w.poDate, await pepimsMaxSerial(q, w.poDate));
    const next = nextRefSerial(Number(byDate[w.poDate] ?? 0), pepims.get(w.poDate) ?? 0);
    byDate[w.poDate] = next;
    raise(w.prefix, w.poDate, next);
    out.push(d2cReferenceId(w.prefix, w.poDate, w.type, next));
  }
  return out;
};

/**
 * The next Uniware SO code erp_it_<yyyymmdd><NNN> (user, 2026-11-03: own daily counter, app_state d2c:so-serial
 * { byDate: { 'YYYYMMDD': n } }, separate from the channel POs' erp_ codes). Locked in the caller's transaction (the
 * create-SO reserve); days older than REF_SERIAL_KEEP_DAYS are dropped.
 */
export const takeSoCode = async (m: EntityManager, today: string): Promise<string> => {
  const state = await lockState<RefState>(m, D2C_STATE_KEY.SO_SERIAL, { byDate: {} });
  const key = today.replace(/-/g, '');
  const next = Number(state.byDate?.[key] ?? 0) + 1;
  const oldest = addDays(today, -D2C_LIMITS.REF_SERIAL_KEEP_DAYS).replace(/-/g, '');
  const byDate = Object.fromEntries(Object.entries({ ...(state.byDate ?? {}), [key]: next }).filter(([d]) => d >= oldest));
  await saveState(m, D2C_STATE_KEY.SO_SERIAL, { byDate });
  return d2cSaleOrderCode(today, next);
};
