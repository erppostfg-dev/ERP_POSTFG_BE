import { randomUUID } from 'crypto';
import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import {
  BULK_SALE, ERROR_CODES, errorMessage, OTHERS_CHANNEL, OPW_DELIVERY_TYPES, OPW_LIMITS, OPW_LOG_ACTION, OPW_LOG_SOURCE, OPW_MASTER, OPW_PINCODE_RE, OPW_PO_TYPES, OPW_STOCK,
  OpwMaster, TABLES,
} from '../../constants';
import { OpwChangeLog } from '../../entities';
import { appError } from '../../utils/AppError';

/*
 * Open PO Working masters (2026-12-02, step 1): channel rules, warehouses, rate cities, lanes (warehouse -> rate city),
 * pincode -> rate city, city -> rate city (fallback), SKU case pack (zones replaced by logistics' rate cities 2026-12-03). Own NEW
 * tables (TABLES.OPW_*) pointing at the existing masters by id; nothing existing is changed. Same habits as the Masters
 * pages: keys locked after Add (a wrong key = switch the row off, add a new one), every problem at once (400
 * VALIDATION_FAILED), conflict check on Edit (409 MASTER_EDIT_CONFLICT { field, now }), one transaction per save with
 * one opw_change_logs row per changed field, never deleted (switch off). Bulk upload = rows by their key: new -> added,
 * known -> only filled cells change (empty cell = keep), all or nothing.
 * Who: viewer of /operations/po-working reads; editor of it (admin / developer always) writes (the routes check it).
 */

type Row = Record<string, unknown>;
type Problem = { field: string; code: string; message: string };
export interface OpwActor { id: number; email: string }
type Source = (typeof OPW_LOG_SOURCE)[keyof typeof OPW_LOG_SOURCE];
type Value = string | number | null;

interface Field {
  col: string;
  label: string;
  /** ref = a name in another master (rate city), checked against it (any case) and saved as spelt there. */
  /** yesNo = Yes / No (also true / false, 1 / 0), saved as 1 / 0. */
  /** date = a day (yyyy-mm-dd, dd-mm-yyyy or dd/mm/yyyy, or an Excel day number), saved as yyyy-mm-dd. */
  kind: 'int' | 'oneOf' | 'text' | 'ref' | 'yesNo' | 'date';
  range?: { min: number; max: number };
  allowed?: readonly string[];
  max?: number;
  /** kind ref: the name as saved, or null when there is no such active row. */
  ref?: (m: EntityManager, v: string) => Promise<string | null>;
  /** Must have a value (else empty = not set). */
  required?: boolean;
}

interface KeyPart {
  /** Body key on Add (an id or text). */
  key: string;
  /** Bulk file column (a name / code people know). */
  fileKey: string;
  label: string;
  col: string;
  /** Turns the Add value / file value into the column value; null = not found (problem recorded by the caller). */
  resolve: (m: EntityManager, v: string, fromFile: boolean) => Promise<string | number | null>;
}

interface Spec {
  table: string;
  label: string;
  keys: KeyPart[];
  fields: Record<string, Field>;
  /** The list: every row with its key names (+ for channel rules: channels with no row yet). */
  list: (m: EntityManager) => Promise<Row[]>;
  /** What the row is to people (opw_change_logs.row_key). */
  rowKey: (m: EntityManager, id: string) => Promise<string>;
}

const one = async <T>(m: EntityManager, sql: string, params: unknown[]): Promise<T | undefined> => (await m.query<T[]>(sql, params))[0];
const str = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v)
  : v instanceof Date ? v.toISOString().slice(0, 10) : '');
/** A day as yyyy-mm-dd, or null when it is not a real day. */
const dayOf = (s: string): string | null => {
  let y: number, mo: number, d: number;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else if ((m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s))) [y, mo, d] = [Number(m[3]), Number(m[2]), Number(m[1])];
  else if (/^\d{5}$/.test(s)) return new Date(Date.UTC(1899, 11, 30) + Number(s) * 86_400_000).toISOString().slice(0, 10); // Excel day number
  else return null;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
};
const problem = (field: string, code: keyof typeof ERROR_CODES, ...args: unknown[]): Problem =>
  ({ field, code, message: (errorMessage as (c: string, ...a: unknown[]) => string)(ERROR_CODES[code], ...args) });
const fail = (problems: Problem[]) => { if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems); };

// ---- key lookups ---------------------------------------------------------------------------------------------------
const channelById = (m: EntityManager, v: string) => one<{ id: number }>(m,
  `SELECT id FROM ${TABLES.MASTER_CHANNELS} WHERE id = ? AND id <> ${OTHERS_CHANNEL.ID}`, [Number(v) || 0]).then((r) => r?.id ?? null);
const channelByName = (m: EntityManager, v: string) => one<{ id: number }>(m,
  `SELECT id FROM ${TABLES.MASTER_CHANNELS} WHERE LOWER(TRIM(display_name)) = LOWER(?) AND id <> ${OTHERS_CHANNEL.ID} ORDER BY is_active DESC, id LIMIT 1`, [v])
  .then((r) => r?.id ?? null);
// facility codes: upper and lower case are DIFFERENT facilities (MUM_WAREHOUSE2 main vs MUM_Warehouse2 child): exact match
const facilityById = (m: EntityManager, v: string) => one<{ id: number }>(m, `SELECT id FROM ${TABLES.MASTER_FACILITIES} WHERE id = ?`, [Number(v) || 0]).then((r) => r?.id ?? null);
const facilityByCode = (m: EntityManager, v: string) => one<{ id: number }>(m, `SELECT id FROM ${TABLES.MASTER_FACILITIES} WHERE BINARY code = ?`, [v]).then((r) => r?.id ?? null);
const skuById = (m: EntityManager, v: string) => one<{ id: string }>(m, `SELECT id FROM ${TABLES.MASTER_SKUS} WHERE id = ?`, [/^\d{1,19}$/.test(v) ? v : '0']).then((r) => (r ? String(r.id) : null));
const skuByCode = (m: EntityManager, v: string) => one<{ id: string }>(m, `SELECT id FROM ${TABLES.MASTER_SKUS} WHERE pep_code = ? ORDER BY is_active DESC, id LIMIT 1`, [v]).then((r) => (r ? String(r.id) : null));
/** A rate city by its name (any case; the collation ignores case), only switched-on ones: the name as saved. */
const rateCityByName = (m: EntityManager, v: string) => one<{ name: string }>(m,
  `SELECT name FROM ${TABLES.OPW_RATE_CITIES} WHERE name = ? AND is_active = 1`, [v]).then((r) => r?.name ?? null);
/** A location's pincode: the consignee's, else the buyer's (as the location match does). */
const LOC_PIN = `COALESCE(NULLIF(TRIM(d.consignee_pin_code), ''), TRIM(d.buyer_pin_code))`;

const CHANNEL_KEY: KeyPart = { key: 'channelId', fileKey: 'channel', label: 'Channel', col: 'channel_id', resolve: (m, v, f) => (f ? channelByName(m, v) : channelById(m, v)) };
const FACILITY_KEY: KeyPart = { key: 'facilityId', fileKey: 'warehouse', label: 'Warehouse', col: 'facility_id', resolve: (m, v, f) => (f ? facilityByCode(m, v) : facilityById(m, v)) };
const TAT = OPW_LIMITS.TAT_DAYS;
const days = (label: string, col: string): Field => ({ col, label, kind: 'int', range: TAT });
const RATE_CITY_FIELD: Field = { col: 'rate_city', label: 'Rate city', kind: 'ref', ref: rateCityByName, required: true };
/** Step 5: a MOTHER warehouse by its code (exact case), same rule as the daily stock. */
const motherByCode = (m: EntityManager, v: string) => one<{ id: number }>(m,
  `SELECT id FROM ${TABLES.MASTER_FACILITIES} WHERE BINARY code = ? AND intransit_type = ? AND parent_facility_id IS NULL AND is_active = 1`, [v, OPW_STOCK.MOTHER_TYPE]).then((r) => r?.id ?? null);
const MOTHER_KEY: KeyPart = { key: 'warehouse', fileKey: 'warehouse', label: 'Mother warehouse', col: 'facility_id', resolve: (m, v) => motherByCode(m, v) };
const SKU_CODE_KEY: KeyPart = { key: 'pepCode', fileKey: 'pepCode', label: 'PEP code', col: 'sku_id', resolve: (m, v) => skuByCode(m, v) };
const WH_SKU_KEY = (t: string) => (m: EntityManager, id: string) => one<{ k: string }>(m,
  `SELECT CONCAT(f.code, ' / ', s.pep_code) k FROM \`${t}\` x JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = x.facility_id JOIN ${TABLES.MASTER_SKUS} s ON s.id = x.sku_id WHERE x.id = ?`, [id])
  .then((r) => r?.k ?? id);
const RATE_CITY_KEY: KeyPart = { key: 'rateCity', fileKey: 'rateCity', label: 'Rate city', col: 'rate_city', resolve: rateCityByName };

export const SPECS: Record<Exclude<OpwMaster, 'settings'>, Spec> = {
  [OPW_MASTER.CHANNEL_RULE]: {
    table: TABLES.OPW_CHANNEL_RULES, label: 'channel rule', keys: [CHANNEL_KEY],
    fields: {
      poType: { col: 'po_type', label: 'PO type', kind: 'oneOf', allowed: OPW_PO_TYPES },
      priority: { col: 'priority', label: 'Priority', kind: 'int', range: OPW_LIMITS.PRIORITY },
      closingTatDays: { col: 'closing_tat_days', label: 'Closing TAT (days)', kind: 'int', range: TAT },
      channelGroup: { col: 'channel_group', label: 'Channel group', kind: 'text', max: OPW_LIMITS.GROUP_MAX },
      // step 4 (2026-12-07): the rules team decides; empty = not set (the engine flags it)
      minFillPct: { col: 'min_fill_pct', label: 'Minimum fill %', kind: 'int', range: OPW_LIMITS.FILL_PCT },
      partialAllowed: { col: 'partial_allowed', label: 'Partial dispatch allowed', kind: 'yesNo' },
      // board 2026-12-15 (user): Drop-in / Pickup + the days a PO with no appointment is projected at (inputs, never in code)
      deliveryType: { col: 'delivery_type', label: 'Delivery (Drop-in / Pickup)', kind: 'oneOf', allowed: OPW_DELIVERY_TYPES },
      assumeAppointmentDays: { col: 'assume_appointment_days', label: 'Days to assume (no appointment)', kind: 'int', range: OPW_LIMITS.ASSUME_DAYS },
    },
    // every channel of ours with its rule when it has one (id null = not set yet); the bulk channels (Bulk Marketing / Institutional,
    // switched off in the channel master) are listed too: their POs need a PO type + deadline rule (user 2026-12-17). 'Others' left out.
    list: (m) => m.query(
      `SELECT r.id, c.id channelId, c.display_name channel, c.channel_type masterChannelType, c.is_active channelActive,
              r.po_type poType, r.priority, r.closing_tat_days closingTatDays, r.channel_group channelGroup,
              r.min_fill_pct minFillPct, r.partial_allowed partialAllowed, r.delivery_type deliveryType,
              r.assume_appointment_days assumeAppointmentDays, r.is_active isActive, r.updated_at updatedAt
         FROM ${TABLES.MASTER_CHANNELS} c LEFT JOIN ${TABLES.OPW_CHANNEL_RULES} r ON r.channel_id = c.id
        WHERE c.id <> ${OTHERS_CHANNEL.ID} AND (c.is_active = 1 OR r.id IS NOT NULL OR c.id IN (${BULK_SALE.CHANNEL_IDS.join(',')}))
        ORDER BY c.display_name`),
    rowKey: (m, id) => one<{ k: string }>(m, `SELECT c.display_name k FROM ${TABLES.OPW_CHANNEL_RULES} r JOIN ${TABLES.MASTER_CHANNELS} c ON c.id = r.channel_id WHERE r.id = ?`, [id]).then((r) => r?.k ?? id),
  },
  [OPW_MASTER.WAREHOUSE]: {
    table: TABLES.OPW_WAREHOUSES, label: 'warehouse', keys: [FACILITY_KEY],
    fields: {
      packingTables: { col: 'packing_tables', label: 'Packing tables', kind: 'int', range: OPW_LIMITS.TABLES },
      unitsPerTableDay: { col: 'units_per_table_day', label: 'Units per table per day', kind: 'int', range: OPW_LIMITS.UNITS_PER_TABLE },
      bufferDays: { col: 'buffer_days', label: 'Buffer days (pack -> dispatch)', kind: 'int', range: OPW_LIMITS.WH_DAYS },
      putawayDays: { col: 'putaway_days', label: 'Putaway days (arrived -> pickable)', kind: 'int', range: OPW_LIMITS.WH_DAYS },
    },
    list: (m) => m.query(
      `SELECT w.id, f.id facilityId, f.code warehouse, f.is_active facilityActive, w.packing_tables packingTables,
              w.units_per_table_day unitsPerTableDay, w.buffer_days bufferDays, w.putaway_days putawayDays, w.is_active isActive, w.updated_at updatedAt
         FROM ${TABLES.OPW_WAREHOUSES} w JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = w.facility_id ORDER BY f.code`),
    rowKey: (m, id) => one<{ k: string }>(m, `SELECT f.code k FROM ${TABLES.OPW_WAREHOUSES} w JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = w.facility_id WHERE w.id = ?`, [id]).then((r) => r?.k ?? id),
  },
  [OPW_MASTER.RATE_CITY]: {
    table: TABLES.OPW_RATE_CITIES, label: 'rate city',
    keys: [{ key: 'rateCity', fileKey: 'rateCity', label: 'Rate city', col: 'name',
      resolve: (_m, v) => Promise.resolve(v.length <= OPW_LIMITS.RATE_CITY_MAX ? v : null) }],
    fields: {},
    // + how much points at it (a rate city with no lane = POs there get no transit days)
    list: (m) => m.query(
      `SELECT r.id, r.name rateCity, r.is_active isActive, r.updated_at updatedAt,
              (SELECT COUNT(*) FROM ${TABLES.OPW_LANES} l WHERE l.is_active = 1 AND l.rate_city = r.name) lanes,
              (SELECT COUNT(*) FROM ${TABLES.OPW_PINCODE_RATE_CITIES} p WHERE p.is_active = 1 AND p.rate_city = r.name) pincodes,
              (SELECT COUNT(*) FROM ${TABLES.OPW_CITY_RATE_CITIES} c WHERE c.is_active = 1 AND c.rate_city = r.name) cities
         FROM ${TABLES.OPW_RATE_CITIES} r ORDER BY r.name`),
    rowKey: (m, id) => one<{ k: string }>(m, `SELECT name k FROM ${TABLES.OPW_RATE_CITIES} WHERE id = ?`, [id]).then((r) => r?.k ?? id),
  },
  [OPW_MASTER.LANE]: {
    table: TABLES.OPW_LANES, label: 'lane',
    keys: [FACILITY_KEY, RATE_CITY_KEY],
    fields: {
      ptlDays: days('PTL days', 'ptl_days'), ftlDays: days('FTL days', 'ftl_days'), trainDays: days('Train days', 'train_days'), airDays: days('Air days', 'air_days'),
    },
    list: (m) => m.query(
      `SELECT l.id, f.id facilityId, f.code warehouse, l.rate_city rateCity, l.ptl_days ptlDays, l.ftl_days ftlDays, l.train_days trainDays, l.air_days airDays,
              l.is_active isActive, l.updated_at updatedAt
         FROM ${TABLES.OPW_LANES} l JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = l.facility_id ORDER BY f.code, l.rate_city`),
    rowKey: (m, id) => one<{ k: string }>(m, `SELECT CONCAT(f.code, ' -> ', l.rate_city) k FROM ${TABLES.OPW_LANES} l JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = l.facility_id WHERE l.id = ?`, [id]).then((r) => r?.k ?? id),
  },
  [OPW_MASTER.PINCODE]: {
    table: TABLES.OPW_PINCODE_RATE_CITIES, label: 'pincode',
    keys: [{ key: 'pincode', fileKey: 'pincode', label: 'Pincode', col: 'pincode', resolve: (_m, v) => Promise.resolve(OPW_PINCODE_RE.test(v) ? v : null) }],
    fields: { rateCity: RATE_CITY_FIELD },
    // + how many active channel locations deliver to that pincode
    list: (m) => m.query(
      `SELECT p.id, p.pincode, p.rate_city rateCity, p.is_active isActive, p.updated_at updatedAt,
              (SELECT COUNT(*) FROM ${TABLES.DETAILS_CHANNELS} d WHERE d.is_active = 1 AND ${LOC_PIN} = p.pincode) locations
         FROM ${TABLES.OPW_PINCODE_RATE_CITIES} p ORDER BY p.pincode`),
    rowKey: (m, id) => one<{ k: string }>(m, `SELECT pincode k FROM ${TABLES.OPW_PINCODE_RATE_CITIES} WHERE id = ?`, [id]).then((r) => r?.k ?? id),
  },
  [OPW_MASTER.CITY]: {
    table: TABLES.OPW_CITY_RATE_CITIES, label: 'city',
    keys: [{ key: 'city', fileKey: 'city', label: 'City', col: 'city', resolve: (_m, v) => Promise.resolve(v.length <= OPW_LIMITS.CITY_MAX ? v : null) }],
    fields: { rateCity: RATE_CITY_FIELD },
    // + how many active channel locations carry that spelling (a city nobody uses = still kept)
    list: (m) => m.query(
      `SELECT c.id, c.city, c.rate_city rateCity, c.is_active isActive, c.updated_at updatedAt,
              (SELECT COUNT(*) FROM ${TABLES.DETAILS_CHANNELS} d WHERE d.is_active = 1 AND LOWER(TRIM(d.city)) = LOWER(c.city)) locations
         FROM ${TABLES.OPW_CITY_RATE_CITIES} c ORDER BY c.city`),
    rowKey: (m, id) => one<{ k: string }>(m, `SELECT city k FROM ${TABLES.OPW_CITY_RATE_CITIES} WHERE id = ?`, [id]).then((r) => r?.k ?? id),
  },
  [OPW_MASTER.SKU_PACK]: {
    table: TABLES.OPW_SKU_PACKS, label: 'SKU pack', keys: [{ key: 'skuId', fileKey: 'pepCode', label: 'PEP code', col: 'sku_id', resolve: (m, v, f) => (f ? skuByCode(m, v) : skuById(m, v)) }],
    fields: { casePack: { col: 'case_pack', label: 'Units per box (case pack)', kind: 'int', range: OPW_LIMITS.CASE_PACK } },
    list: (m) => m.query(
      `SELECT p.id, s.id skuId, s.pep_code pepCode, s.product_name productName, p.case_pack casePack, p.is_active isActive, p.updated_at updatedAt
         FROM ${TABLES.OPW_SKU_PACKS} p JOIN ${TABLES.MASTER_SKUS} s ON s.id = p.sku_id ORDER BY s.pep_code`),
    rowKey: (m, id) => one<{ k: string }>(m, `SELECT s.pep_code k FROM ${TABLES.OPW_SKU_PACKS} p JOIN ${TABLES.MASTER_SKUS} s ON s.id = p.sku_id WHERE p.id = ?`, [id]).then((r) => r?.k ?? id),
  },
  // step 5 (2026-12-07): one entry per mother warehouse x SKU (the latest promise); a passed date is not counted by the engine
  [OPW_MASTER.VIRTUAL_STOCK]: {
    table: TABLES.OPW_VIRTUAL_STOCK, label: 'virtual stock', keys: [MOTHER_KEY, SKU_CODE_KEY],
    fields: {
      qty: { col: 'qty', label: 'Units', kind: 'int', range: OPW_LIMITS.VIRTUAL_QTY, required: true },
      receivedBy: { col: 'received_by', label: 'Received by', kind: 'date', required: true },
      note: { col: 'note', label: 'Note', kind: 'text', max: OPW_LIMITS.NOTE_MAX },
    },
    list: (m) => m.query(
      `SELECT v.id, f.code warehouse, s.pep_code pepCode, s.product_name productName, v.qty, DATE_FORMAT(v.received_by, '%Y-%m-%d') receivedBy, v.note,
              v.is_active isActive, v.updated_at updatedAt
         FROM ${TABLES.OPW_VIRTUAL_STOCK} v JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = v.facility_id JOIN ${TABLES.MASTER_SKUS} s ON s.id = v.sku_id
        ORDER BY v.is_active DESC, v.received_by, f.code, s.pep_code`),
    rowKey: WH_SKU_KEY(TABLES.OPW_VIRTUAL_STOCK),
  },
  [OPW_MASTER.SKU_REMARK]: {
    table: TABLES.OPW_SKU_REMARKS, label: 'SKU remark', keys: [MOTHER_KEY, SKU_CODE_KEY],
    fields: { remark: { col: 'remark', label: 'Remark', kind: 'text', max: OPW_LIMITS.NOTE_MAX } },
    list: (m) => m.query(
      `SELECT r.id, f.code warehouse, s.pep_code pepCode, s.product_name productName, r.remark, r.is_active isActive, r.updated_at updatedAt
         FROM ${TABLES.OPW_SKU_REMARKS} r JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = r.facility_id JOIN ${TABLES.MASTER_SKUS} s ON s.id = r.sku_id
        ORDER BY f.code, s.pep_code`),
    rowKey: WH_SKU_KEY(TABLES.OPW_SKU_REMARKS),
  },
  // 2026-12-08: transfer days per pair (from a mother warehouse, to any warehouse); a pair not set = setting transferDays
  [OPW_MASTER.TRANSFER_DAY]: {
    table: TABLES.OPW_TRANSFER_DAYS, label: 'transfer days',
    keys: [
      { key: 'fromWarehouse', fileKey: 'fromWarehouse', label: 'From (mother warehouse)', col: 'from_facility_id', resolve: (m, v) => motherByCode(m, v) },
      { key: 'toWarehouse', fileKey: 'toWarehouse', label: 'To warehouse', col: 'to_facility_id', resolve: (m, v) => facilityByCode(m, v) },
    ],
    fields: { days: { col: 'days', label: 'Transfer days', kind: 'int', range: OPW_LIMITS.WH_DAYS, required: true } },
    list: (m) => m.query(
      `SELECT t.id, a.code fromWarehouse, b.code toWarehouse, t.days, t.is_active isActive, t.updated_at updatedAt
         FROM ${TABLES.OPW_TRANSFER_DAYS} t JOIN ${TABLES.MASTER_FACILITIES} a ON a.id = t.from_facility_id JOIN ${TABLES.MASTER_FACILITIES} b ON b.id = t.to_facility_id
        ORDER BY a.code, b.code`),
    rowKey: (m, id) => one<{ k: string }>(m, `SELECT CONCAT(a.code, ' -> ', b.code) k FROM ${TABLES.OPW_TRANSFER_DAYS} t JOIN ${TABLES.MASTER_FACILITIES} a ON a.id = t.from_facility_id JOIN ${TABLES.MASTER_FACILITIES} b ON b.id = t.to_facility_id WHERE t.id = ?`, [id]).then((r) => r?.k ?? id),
  },
};

const MASTERS = Object.keys(SPECS);
export const specOf = (type: unknown): Spec => {
  if (typeof type !== 'string' || !MASTERS.includes(type)) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([problem('type', 'FIELD_NOT_ONE_OF', 'type', MASTERS.join(', '))]);
  }
  return SPECS[type as keyof typeof SPECS];
};
const masterOf = (spec: Spec) => Object.entries(SPECS).find(([, s]) => s === spec)![0];

/** One field's value: empty = null (or a problem when required); else checked. undefined = a problem was recorded. */
const parse = (f: Field, key: string, raw: unknown, problems: Problem[]): Value | undefined => {
  const s = str(raw);
  if (raw !== undefined && raw !== null && typeof raw !== 'string' && typeof raw !== 'number') return void problems.push(problem(key, 'FIELD_NOT_TEXT', f.label));
  if (!s) return f.required ? void problems.push(problem(key, 'FIELD_REQUIRED', f.label)) : null;
  if (f.kind === 'int') {
    const n = Number(s.replace(/,/g, ''));
    const r = f.range!;
    if (!Number.isInteger(n) || n < r.min || n > r.max) return void problems.push(problem(key, 'FIELD_NOT_INT_RANGE', f.label, r.min, r.max));
    return n;
  }
  if (f.kind === 'date') return dayOf(s) ?? void problems.push(problem(key, 'FIELD_NOT_DATE', f.label));
  if (f.kind === 'yesNo') {
    const v = s.toLowerCase();
    if (['yes', 'y', 'true', '1'].includes(v)) return 1;
    if (['no', 'n', 'false', '0'].includes(v)) return 0;
    return void problems.push(problem(key, 'FIELD_NOT_ONE_OF', f.label, 'Yes, No'));
  }
  if (f.kind === 'oneOf') {
    const hit = f.allowed!.find((a) => a.toLowerCase() === s.toLowerCase());
    return hit ?? void problems.push(problem(key, 'FIELD_NOT_ONE_OF', f.label, f.allowed!.join(', ')));
  }
  return s.length > (f.max ?? 255) ? void problems.push(problem(key, 'FIELD_TOO_LONG', f.label, f.max ?? 255)) : s;
};

/** kind ref fields (by field key): the name as saved in the other master, else a FIELD_NOT_FOUND problem (value dropped). */
const resolveRefs = async (m: EntityManager, spec: Spec, values: Record<string, Value>, problems: Problem[]): Promise<void> => {
  for (const [k, v] of Object.entries(values)) {
    const f = spec.fields[k];
    if (f?.kind !== 'ref' || v === null) continue;
    const hit = await f.ref!(m, String(v));
    if (hit === null) { problems.push(problem(k, 'FIELD_NOT_FOUND', f.label, v)); delete values[k]; } else values[k] = hit;
  }
};

const remarkOf = (raw: unknown, problems: Problem[]): string | null => {
  const s = str(raw);
  if (raw !== undefined && raw !== null && typeof raw !== 'string') return problems.push(problem('remark', 'FIELD_NOT_TEXT', 'remark')), null;
  if (s.length > OPW_LIMITS.REMARK_MAX) return problems.push(problem('remark', 'FIELD_TOO_LONG', 'remark', OPW_LIMITS.REMARK_MAX)), null;
  return s || null;
};
const obj = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
const idOf = (raw: unknown): string => {
  const id = str(raw);
  if (!/^[1-9]\d{0,9}$/.test(id)) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([problem('id', 'FIELD_NOT_NUMBER', 'id')]);
  return id;
};
/** Two values the same as the form shows them (numbers by value, text trimmed, empty = empty). */
const same = (a: unknown, b: unknown): boolean => {
  const x = str(a), y = str(b);
  if (!x || !y) return x === y;
  const na = Number(x), nb = Number(y);
  return Number.isFinite(na) && Number.isFinite(nb) ? na === nb : x.toLowerCase() === y.toLowerCase();
};

interface LogEntry { master: string; recordId: string | null; rowKey: string; action: string; field?: string | null; oldValue?: Value; newValue?: Value }
export const writeLog = async (m: EntityManager, entries: LogEntry[], by: { id: number | null }, source: Source, remark: string | null): Promise<void> => {
  if (!entries.length) return;
  const batchId = randomUUID();
  await m.getRepository(OpwChangeLog).insert(entries.map((e) => ({
    master: e.master, recordId: e.recordId, rowKey: e.rowKey.slice(0, 255), action: e.action, source, fieldName: e.field ?? null,
    oldValue: e.oldValue === null || e.oldValue === undefined || e.oldValue === '' ? null : String(e.oldValue).slice(0, 1000),
    newValue: e.newValue === null || e.newValue === undefined || e.newValue === '' ? null : String(e.newValue).slice(0, 1000),
    remark, batchId, userId: by.id,
  })));
};

// ---- read ----------------------------------------------------------------------------------------------------------
const bool = (v: unknown) => v === true || Number(v) === 1;
export const listMaster = async (type: unknown): Promise<Row[]> => {
  const spec = specOf(type);
  const rows = await spec.list(AppDataSource.manager);
  return rows.map((r) => {
    const out: Row = { ...r, id: r.id === null || r.id === undefined ? null : Number(r.id) };
    for (const k of ['isActive', 'channelActive', 'facilityActive', 'partialAllowed']) if (k in out) out[k] = out[k] === null || out[k] === undefined ? null : bool(out[k]);
    if ('skuId' in out) out.skuId = String(out.skuId);
    for (const k of ['locations', 'lanes', 'pincodes', 'cities']) if (k in out) out[k] = Number(out[k]);
    return out;
  });
};

// ---- add -----------------------------------------------------------------------------------------------------------
/** The key columns of a new row from the body (Add: ids) or a file row (bulk: names / codes). */
const resolveKeys = async (m: EntityManager, spec: Spec, body: Row, fromFile: boolean, problems: Problem[]): Promise<Record<string, string | number> | null> => {
  const cols: Record<string, string | number> = {};
  for (const k of spec.keys) {
    const field = fromFile ? k.fileKey : k.key;
    const v = str(body[field]);
    if (!v) { problems.push(problem(field, 'FIELD_REQUIRED', k.label)); continue; }
    const hit = await k.resolve(m, v, fromFile);
    if (hit === null) problems.push(problem(field, 'FIELD_NOT_FOUND', k.label, v));
    else cols[k.col] = hit;
  }
  return Object.keys(cols).length === spec.keys.length ? cols : null;
};
const findByKeys = (m: EntityManager, spec: Spec, cols: Record<string, string | number>) =>
  one<Row>(m, `SELECT * FROM \`${spec.table}\` WHERE ${Object.keys(cols).map((c) => `\`${c}\` = ?`).join(' AND ')} FOR UPDATE`, Object.values(cols));

/** POST /po-working/masters/:type { <keys>, <fields>, remark? } -> 201 { id }. A key already there -> 400 FIELD_ALREADY_EXISTS. */
export const addRow = async (type: unknown, body: unknown, by: OpwActor, source: Source = OPW_LOG_SOURCE.SCREEN): Promise<{ id: number }> => {
  const spec = specOf(type);
  const b = obj(body);
  return AppDataSource.transaction(async (m) => {
    const problems: Problem[] = [];
    const keys = await resolveKeys(m, spec, b, false, problems);
    const byKey: Record<string, Value> = {};
    for (const [k, f] of Object.entries(spec.fields)) {
      const v = parse(f, k, b[k], problems);
      if (v !== undefined) byKey[k] = v;
    }
    await resolveRefs(m, spec, byKey, problems);
    const values = Object.fromEntries(Object.entries(byKey).map(([k, v]) => [spec.fields[k].col, v]));
    const remark = remarkOf(b.remark, problems);
    if (keys && await findByKeys(m, spec, keys)) problems.push(problem(spec.keys[0].key, 'FIELD_ALREADY_EXISTS', spec.label, spec.keys.map((k) => str(b[k.key])).join(' / ')));
    fail(problems);
    return { id: await insertRow(m, spec, keys!, values, by, source, remark) };
  });
};

const insertRow = async (m: EntityManager, spec: Spec, keys: Record<string, string | number>, values: Record<string, Value>, by: OpwActor, source: Source, remark: string | null): Promise<number> => {
  const cols = { ...keys, ...values };
  const res = await m.query<{ insertId: number }>(`INSERT INTO \`${spec.table}\` (${Object.keys(cols).map((c) => `\`${c}\``).join(', ')}) VALUES (${Object.keys(cols).map(() => '?').join(', ')})`,
    Object.values(cols));
  const id = String(res.insertId);
  const added = Object.entries(spec.fields).map(([, f]) => [f.label, values[f.col]] as const).filter(([, v]) => v !== null && v !== undefined).map(([l, v]) => `${l}: ${String(v)}`).join('; ');
  await writeLog(m, [{ master: masterOf(spec), recordId: id, rowKey: await spec.rowKey(m, id), action: OPW_LOG_ACTION.CREATED, newValue: added || null }], by, source, remark);
  return Number(id);
};

// ---- edit ----------------------------------------------------------------------------------------------------------
const lockRow = async (m: EntityManager, spec: Spec, id: string): Promise<Row> => {
  const row = await one<Row>(m, `SELECT * FROM \`${spec.table}\` WHERE id = ? FOR UPDATE`, [id]);
  if (!row) throw appError(ERROR_CODES.MASTER_ROW_NOT_FOUND, spec.label, id);
  return row;
};

/** Saves the changed fields of a locked row + their log; returns the changed field keys. */
const updateRow = async (m: EntityManager, spec: Spec, id: string, row: Row, next: Record<string, Value>, by: OpwActor, source: Source, remark: string | null): Promise<string[]> => {
  const changed = Object.keys(next).filter((k) => !same(next[k], row[spec.fields[k].col]));
  if (!changed.length) return [];
  await m.query(`UPDATE \`${spec.table}\` SET ${changed.map((k) => `\`${spec.fields[k].col}\` = ?`).join(', ')} WHERE id = ?`, [...changed.map((k) => next[k]), id]);
  const rowKey = await spec.rowKey(m, id);
  await writeLog(m, changed.map((k) => ({
    master: masterOf(spec), recordId: id, rowKey, action: OPW_LOG_ACTION.UPDATED, field: spec.fields[k].label, oldValue: str(row[spec.fields[k].col]), newValue: next[k],
  })), by, source, remark);
  return changed;
};

/**
 * PATCH /po-working/masters/:type/:id { changes: { field: value }, original?: { field: value as seen }, remark? } ->
 * { changed }. Keys -> 400 FIELD_LOCKED; someone else changed a field meanwhile -> 409 MASTER_EDIT_CONFLICT [{ field, now }].
 */
export const editRow = async (type: unknown, rawId: unknown, body: unknown, by: OpwActor): Promise<{ changed: string[] }> => {
  const spec = specOf(type);
  const id = idOf(rawId);
  const b = obj(body);
  const changes = obj(b.changes);
  const original = obj(b.original);
  const problems: Problem[] = [];
  const next: Record<string, Value> = {};
  for (const [k, raw] of Object.entries(changes)) {
    if (spec.keys.some((p) => p.key === k || p.fileKey === k)) { problems.push(problem(k, 'FIELD_LOCKED', k)); continue; }
    const f = spec.fields[k];
    if (!f) { problems.push(problem(k, 'FIELD_NOT_ONE_OF', 'field', Object.keys(spec.fields).join(', '))); continue; }
    const v = parse(f, k, raw, problems);
    if (v !== undefined) next[k] = v;
  }
  if (!Object.keys(changes).length) problems.push(problem('changes', 'FIELD_REQUIRED', 'changes'));
  const remark = remarkOf(b.remark, problems);
  fail(problems);
  return AppDataSource.transaction(async (m) => {
    await resolveRefs(m, spec, next, problems);
    fail(problems);
    const row = await lockRow(m, spec, id);
    const conflicts = Object.keys(next).filter((k) => k in original && !same(original[k], row[spec.fields[k].col])).map((k) => ({ field: k, now: row[spec.fields[k].col] ?? null }));
    if (conflicts.length) throw appError(ERROR_CODES.MASTER_EDIT_CONFLICT).withDetails(conflicts);
    return { changed: await updateRow(m, spec, id, row, next, by, OPW_LOG_SOURCE.SCREEN, remark) };
  });
};

/** POST /po-working/masters/:type/:id/active { active: boolean, remark? } -> { changed }. Never deleted. */
export const setRowActive = async (type: unknown, rawId: unknown, body: unknown, by: OpwActor): Promise<{ changed: boolean }> => {
  const spec = specOf(type);
  const id = idOf(rawId);
  const b = obj(body);
  const problems: Problem[] = [];
  if (typeof b.active !== 'boolean') problems.push(problem('active', 'FIELD_NOT_BOOLEAN', 'active'));
  const remark = remarkOf(b.remark, problems);
  fail(problems);
  return AppDataSource.transaction(async (m) => {
    const row = await lockRow(m, spec, id);
    if (bool(row.is_active) === b.active) return { changed: false };
    await m.query(`UPDATE \`${spec.table}\` SET is_active = ? WHERE id = ?`, [b.active ? 1 : 0, id]);
    await writeLog(m, [{ master: masterOf(spec), recordId: id, rowKey: await spec.rowKey(m, id), action: b.active ? OPW_LOG_ACTION.ACTIVATED : OPW_LOG_ACTION.DEACTIVATED }], by, OPW_LOG_SOURCE.SCREEN, remark);
    return { changed: true };
  });
};

// ---- history -------------------------------------------------------------------------------------------------------
export interface OpwHistoryItem { id: string; at: Date; by: string | null; action: string; source: string; field: string | null; oldValue: string | null; newValue: string | null; remark: string | null; batchId: string; rowKey: string }
export const historyOf = async (master: string, recordId: string | null): Promise<OpwHistoryItem[]> => {
  const rows = await AppDataSource.query<Row[]>(
    `SELECT l.id, l.created_at at, COALESCE(u.name, u.email) who, l.action, l.source, l.field_name field, l.old_value, l.new_value, l.remark, l.batch_id, l.row_key
       FROM ${TABLES.OPW_CHANGE_LOGS} l LEFT JOIN ${TABLES.USERS} u ON u.id = l.user_id
      WHERE l.master = ? AND ${recordId === null ? 'l.record_id IS NULL' : 'l.record_id = ?'} ORDER BY l.id DESC LIMIT ${OPW_LIMITS.HISTORY_MAX}`,
    recordId === null ? [master] : [master, recordId]);
  return rows.map((r) => ({
    id: String(r.id), at: r.at as Date, by: (r.who as string | null) ?? null, action: String(r.action), source: String(r.source), field: (r.field as string | null) ?? null,
    oldValue: (r.old_value as string | null) ?? null, newValue: (r.new_value as string | null) ?? null, remark: (r.remark as string | null) ?? null, batchId: String(r.batch_id), rowKey: String(r.row_key),
  }));
};
/** GET /po-working/masters/:type/:id/history. */
export const rowHistory = async (type: unknown, rawId: unknown): Promise<OpwHistoryItem[]> => {
  const spec = specOf(type);
  return historyOf(masterOf(spec), idOf(rawId));
};

// ---- bulk upload ---------------------------------------------------------------------------------------------------
export interface BulkRowResult { row: number; key: string; status: 'new' | 'update' | 'unchanged' | 'error'; changes: string[]; problems: Problem[] }
export interface BulkResult { rows: BulkRowResult[]; counts: Record<BulkRowResult['status'], number> }

/**
 * The file's rows (the browser reads the Excel / CSV) checked against the master: by its key (channel name, warehouse
 * code (+ rate city), rate city, pincode, city, PEP code); an empty cell keeps the value; a new key = a new row (needs the required fields).
 * apply = the same, saved in ONE transaction only when no row has a problem (else 422 MASTER_BULK_HAS_ERRORS).
 */
const runBulk = async (type: unknown, body: unknown, by: OpwActor, apply: boolean, source: Source = OPW_LOG_SOURCE.BULK, inside?: EntityManager): Promise<BulkResult> => {
  const spec = specOf(type);
  const b = obj(body);
  const top: Problem[] = [];
  const rows = Array.isArray(b.rows) ? (b.rows as unknown[]).map(obj) : null;
  if (!rows || !rows.length) top.push(problem('rows', 'FIELD_REQUIRED', 'rows'));
  const remark = remarkOf(b.remark, top);
  fail(top);
  if (rows!.length > OPW_LIMITS.BULK_ROWS) throw appError(ERROR_CODES.MASTER_BULK_TOO_MANY, rows!.length, OPW_LIMITS.BULK_ROWS);

  const work = async (m: EntityManager): Promise<BulkResult> => {
    const out: BulkRowResult[] = [];
    const seen = new Map<string, number>();
    for (const [i, r] of rows!.entries()) {
      const problems: Problem[] = [];
      const label = spec.keys.map((k) => str(r[k.fileKey])).join(' / ');
      const keys = await resolveKeys(m, spec, r, true, problems);
      const sig = keys ? JSON.stringify(keys).toLowerCase() : null;
      if (sig && seen.has(sig)) problems.push(problem(spec.keys[0].fileKey, 'FIELD_ALREADY_EXISTS', `row ${seen.get(sig)! + 2}`, label));
      if (sig) seen.set(sig, i);
      const filled: Record<string, Value> = {};
      for (const [k, f] of Object.entries(spec.fields)) {
        if (!str(r[k])) continue; // empty cell = keep
        const v = parse(f, k, r[k], problems);
        if (v !== undefined) filled[k] = v;
      }
      await resolveRefs(m, spec, filled, problems);
      const existing = keys ? await findByKeys(m, spec, keys) : undefined;
      if (!existing) for (const [k, f] of Object.entries(spec.fields)) if (f.required && !(k in filled)) problems.push(problem(k, 'FIELD_REQUIRED', f.label));
      if (problems.length) { out.push({ row: i + 2, key: label, status: 'error', changes: [], problems }); continue; }
      if (!existing) {
        out.push({ row: i + 2, key: label, status: 'new', changes: Object.keys(filled).map((k) => `${spec.fields[k].label}: ${String(filled[k])}`), problems: [] });
        if (apply) {
          const values = Object.fromEntries(Object.entries(spec.fields).map(([k, f]) => [f.col, k in filled ? filled[k] : null]));
          await insertRow(m, spec, keys!, values, by, source, remark);
        }
        continue;
      }
      const changes = Object.keys(filled).filter((k) => !same(filled[k], existing[spec.fields[k].col]));
      out.push({ row: i + 2, key: label, status: changes.length ? 'update' : 'unchanged', problems: [],
        changes: changes.map((k) => `${spec.fields[k].label}: ${str(existing[spec.fields[k].col]) || '—'} -> ${String(filled[k])}`) });
      if (apply && changes.length) await updateRow(m, spec, String(existing.id), existing, filled, by, source, remark);
    }
    const counts = { new: 0, update: 0, unchanged: 0, error: 0 };
    for (const r of out) counts[r.status] += 1;
    if (apply && counts.error) throw appError(ERROR_CODES.MASTER_BULK_HAS_ERRORS, counts.error).withDetails(out.filter((r) => r.status === 'error'));
    return { rows: out, counts };
  };
  // the check writes nothing and runs outside a transaction (no locks kept); apply = one transaction, all or nothing
  if (inside) return work(inside);
  return apply ? AppDataSource.transaction(work) : work(AppDataSource.manager);
};
export const bulkCheck = (type: unknown, body: unknown, by: OpwActor) => runBulk(type, body, by, false);
export const bulkApply = (type: unknown, body: unknown, by: OpwActor) => runBulk(type, body, by, true);
/** The Excel loader (npm run opw:load): the same, logged as source excel_load. */
export const bulkApplyFromExcel = (type: unknown, body: unknown, by: OpwActor) => runBulk(type, body, by, true, OPW_LOG_SOURCE.EXCEL_LOAD);
/** A loader running several masters in ONE transaction (npm run opw:load-tat): check / apply inside it, source excel_load. */
export const bulkRunIn = (m: EntityManager, type: unknown, body: unknown, by: OpwActor, apply: boolean) =>
  runBulk(type, body, by, apply, OPW_LOG_SOURCE.EXCEL_LOAD, m);

// ---- form options --------------------------------------------------------------------------------------------------
/**
 * GET /po-working/options: dropdowns + how the active channel locations find their rate city (pincode first, else city)
 * and the city spellings of the locations that find none yet.
 */
export const formOptions = async () => {
  const m = AppDataSource.manager;
  // a location's rate city: its pincode's, else its city's (both only when switched on)
  const DEST = `FROM ${TABLES.DETAILS_CHANNELS} d
      LEFT JOIN ${TABLES.OPW_PINCODE_RATE_CITIES} p ON p.is_active = 1 AND p.pincode = ${LOC_PIN}
      LEFT JOIN ${TABLES.OPW_CITY_RATE_CITIES} c ON c.is_active = 1 AND LOWER(c.city) = LOWER(TRIM(d.city))
     WHERE d.is_active = 1`;
  const [channels, facilities, groups, rateCities, cover, cities] = await Promise.all([
    m.query<Row[]>(`SELECT id, display_name name FROM ${TABLES.MASTER_CHANNELS} WHERE (is_active = 1 OR id IN (${BULK_SALE.CHANNEL_IDS.join(',')})) AND id <> ${OTHERS_CHANNEL.ID} ORDER BY display_name`),
    m.query<Row[]>(`SELECT id, code FROM ${TABLES.MASTER_FACILITIES} WHERE is_active = 1 ORDER BY code`),
    m.query<Row[]>(`SELECT DISTINCT channel_group g FROM ${TABLES.OPW_CHANNEL_RULES} WHERE channel_group IS NOT NULL ORDER BY channel_group`),
    m.query<Row[]>(`SELECT name FROM ${TABLES.OPW_RATE_CITIES} WHERE is_active = 1 ORDER BY name`),
    m.query<Row[]>(`SELECT COALESCE(SUM(p.id IS NOT NULL), 0) byPincode, COALESCE(SUM(p.id IS NULL AND c.id IS NOT NULL), 0) byCity,
                           COALESCE(SUM(p.id IS NULL AND c.id IS NULL), 0) none,
                           COALESCE(SUM(p.id IS NULL AND c.id IS NULL AND (d.city IS NULL OR TRIM(d.city) = '')), 0) noCity ${DEST}`),
    m.query<Row[]>(`SELECT TRIM(d.city) city, COUNT(*) locations ${DEST}
        AND p.id IS NULL AND c.id IS NULL AND d.city IS NOT NULL AND TRIM(d.city) <> ''
      GROUP BY TRIM(d.city) ORDER BY locations DESC, city`),
  ]);
  const cv = cover[0] ?? {};
  return {
    poTypes: OPW_PO_TYPES,
    /** Board 2026-12-15: channel rule Delivery (Drop-in / Pickup). */
    deliveryTypes: OPW_DELIVERY_TYPES,
    rateCities: rateCities.map((r) => String(r.name)),
    channels: channels.map((c) => ({ id: Number(c.id), name: String(c.name) })),
    facilities: facilities.map((f) => ({ id: Number(f.id), code: String(f.code) })),
    channelGroups: groups.map((g) => String(g.g)),
    /** Active channel locations: rate city found by pincode / by city / not found. */
    coverage: { byPincode: Number(cv.byPincode), byCity: Number(cv.byCity), none: Number(cv.none) },
    citiesWithoutRateCity: cities.map((c) => ({ city: String(c.city), locations: Number(c.locations) })),
    /** Locations with no rate city AND no city (fix the location in Masters, or add its pincode). */
    locationsWithoutCity: Number(cv.noCity),
  };
};
