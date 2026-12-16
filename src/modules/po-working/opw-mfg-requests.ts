import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, errorMessage, OPW_ENGINE, OPW_MFG, OPW_STOCK, TABLES } from '../../constants';
import { appError } from '../../utils/AppError';
import { istToday } from '../intransit/input-store';
import { requestEngineRun } from './opw-engine.service';
import type { OpwActor } from './opw-masters.service';

/*
 * Open PO Working rollout item 7 (2026-12-16, user: build what we can without anyone): in the SKU short drawer a planner
 * ticks POs and sends their short qty to a manufacturer. A record in our own table (opw_mfg_requests) only: never PreFG,
 * PO Overview, the PO tables or Uniware. While 'requested' the engine counts it as stock coming on its needed-by day (+ the
 * warehouse's putaway days), so those POs move to Hold (new inward) at once; cancel = status 'cancelled' (row kept) and
 * the qty is short again. PreFG picking the request up for the FG PO waits for the PreFG owner; the manufacturer is typed
 * (earlier requests' manufacturers for the SKU are offered) until the PreFG manufacturer list is linked.
 */

type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : txt(v) ? txt(v).slice(0, 10) : null);
const msg = errorMessage as (c: string, ...a: unknown[]) => string;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[1-9]\d{0,9}$/;
const realDay = (s: string) => DATE_RE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const jsonOf = <T>(v: unknown, fallback: T): T => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') { try { return JSON.parse(v) as T; } catch { return fallback; } }
  return v as T;
};

export interface OpwMfgRow { id: number; warehouse: string; sku: string; qty: number; neededBy: string; manufacturer: string; poUids: number[]; note: string | null;
  status: string; userId: number | null; byEmail: string | null; createdAt: Date; cancelledAt: Date | null }

const tableExists = async () => num((await AppDataSource.query<{ n: number }[]>(
  'SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [TABLES.OPW_MFG_REQUESTS]))[0]?.n) > 0;

const rowOut = (r: Raw): OpwMfgRow => ({
  id: num(r.id), warehouse: txt(r.facility_code), sku: txt(r.sku_code), qty: num(r.qty), neededBy: day(r.needed_by) ?? '', manufacturer: txt(r.manufacturer),
  poUids: jsonOf<unknown[]>(r.po_uids, []).map(num).filter((n) => n > 0), note: r.note === null ? null : txt(r.note), status: txt(r.status),
  userId: r.user_id === null ? null : num(r.user_id), byEmail: r.email === null || r.email === undefined ? null : txt(r.email),
  createdAt: r.created_at as Date, cancelledAt: (r.cancelled_at as Date | null) ?? null,
});

/** GET /po-working/mfg-requests?warehouse=&sku= : the requests (newest first), earlier manufacturers of the SKU, putaway days. */
export const listMfgRequests = async (query: Record<string, unknown>) => {
  const warehouse = txt(query.warehouse).trim(), sku = txt(query.sku).trim();
  const [wh] = warehouse ? await AppDataSource.query<Raw[]>(
    `SELECT w.putaway_days p FROM ${TABLES.OPW_WAREHOUSES} w JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = w.facility_id WHERE BINARY f.code = ? AND w.is_active = 1`, [warehouse]) : [];
  const putawayDays = wh?.p === null || wh?.p === undefined ? 0 : num(wh.p);
  if (!(await tableExists())) return { requests: [], manufacturers: [], putawayDays };
  const where: string[] = [], args: unknown[] = [];
  if (warehouse) { where.push('BINARY r.facility_code = ?'); args.push(warehouse); }
  if (sku) { where.push('r.sku_code = ?'); args.push(sku); }
  const requests = (await AppDataSource.query<Raw[]>(
    `SELECT r.*, u.email FROM ${TABLES.OPW_MFG_REQUESTS} r LEFT JOIN ${TABLES.USERS} u ON u.id = r.user_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.id DESC LIMIT 200`, args)).map(rowOut);
  const manufacturers = sku ? (await AppDataSource.query<Raw[]>(
    `SELECT manufacturer m, MAX(id) last FROM ${TABLES.OPW_MFG_REQUESTS} WHERE sku_code = ? GROUP BY manufacturer ORDER BY last DESC LIMIT 20`, [sku])).map((r) => txt(r.m)) : [];
  return { requests, manufacturers, putawayDays };
};

/** POST /po-working/mfg-requests { warehouse, sku, qty, neededBy, manufacturer, poUids[], note? } (editor). */
export const createMfgRequest = async (body: unknown, by: OpwActor) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const problems: { field: string; code: string; message: string }[] = [];
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...a: unknown[]) => problems.push({ field, code, message: msg(ERROR_CODES[code], ...a) });
  const today = istToday();
  const warehouse = txt(b.warehouse).trim(), sku = txt(b.sku).trim(), manufacturer = txt(b.manufacturer).trim();
  const note = txt(b.note).trim() || null;
  const qty = typeof b.qty === 'number' ? b.qty : typeof b.qty === 'string' && b.qty.trim() ? Number(b.qty) : NaN;
  const neededBy = txt(b.neededBy).trim();
  const poUids = Array.isArray(b.poUids) ? [...new Set(b.poUids.map((v) => txt(v)))] : null;

  if (!warehouse) bad('warehouse', 'FIELD_REQUIRED', 'warehouse');
  if (!sku) bad('sku', 'FIELD_REQUIRED', 'sku');
  if (!Number.isInteger(qty) || qty < OPW_MFG.QTY.MIN || qty > OPW_MFG.QTY.MAX) bad('qty', 'FIELD_NOT_INT_RANGE', 'Qty', OPW_MFG.QTY.MIN, OPW_MFG.QTY.MAX);
  if (!realDay(neededBy)) bad('neededBy', 'FIELD_NOT_ISO_DATE', 'neededBy');
  else if (neededBy < today) bad('neededBy', 'FIELD_DATE_BEFORE_TODAY', 'neededBy');
  if (!manufacturer) bad('manufacturer', 'FIELD_REQUIRED', 'Manufacturer');
  else if (manufacturer.length > OPW_MFG.MANUFACTURER_MAX) bad('manufacturer', 'FIELD_TOO_LONG', 'Manufacturer', OPW_MFG.MANUFACTURER_MAX);
  if (note && note.length > OPW_MFG.NOTE_MAX) bad('note', 'FIELD_TOO_LONG', 'Note', OPW_MFG.NOTE_MAX);
  if (!poUids || !poUids.length || poUids.length > OPW_MFG.MAX_POS || poUids.some((u) => !ID_RE.test(u))) bad('poUids', 'FIELD_REQUIRED', `poUids (1 to ${OPW_MFG.MAX_POS} PO uids)`);
  if (warehouse) {
    const [m] = await AppDataSource.query<Raw[]>(
      `SELECT code FROM ${TABLES.MASTER_FACILITIES} WHERE BINARY code = ? AND intransit_type = ? AND parent_facility_id IS NULL AND is_active = 1`, [warehouse, OPW_STOCK.MOTHER_TYPE]);
    if (!m) bad('warehouse', 'FIELD_NOT_FOUND', 'Warehouse (an active mother warehouse)', warehouse);
  }
  if (sku) {
    const [s] = await AppDataSource.query<Raw[]>(`SELECT pep_code FROM ${TABLES.MASTER_SKUS} WHERE pep_code = ? LIMIT 1`, [sku]);
    if (!s) bad('sku', 'FIELD_NOT_FOUND', 'SKU (PEP code)', sku);
  }
  if (poUids?.length && poUids.every((u) => ID_RE.test(u))) {
    const found = new Set((await AppDataSource.query<Raw[]>(
      `SELECT uid FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE uid IN (${poUids.map(() => '?').join(',')})`, poUids.map(Number))).map((r) => num(r.uid)));
    const missing = poUids.filter((u) => !found.has(Number(u)));
    if (missing.length) bad('poUids', 'FIELD_NOT_FOUND', 'PO', missing.slice(0, 5).join(', '));
  }
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);

  const ins = await AppDataSource.query<{ insertId: number }>(
    `INSERT INTO ${TABLES.OPW_MFG_REQUESTS} (facility_code, sku_code, qty, needed_by, manufacturer, po_uids, note, status, user_id) VALUES (?, ?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?)`,
    [warehouse, sku, qty, neededBy, manufacturer, JSON.stringify((poUids ?? []).map(Number)), note, OPW_MFG.STATUS.REQUESTED, by.id]);
  requestEngineRun(OPW_ENGINE.TRIGGER.MFG_REQUEST);
  const [row] = await AppDataSource.query<Raw[]>(`SELECT r.*, u.email FROM ${TABLES.OPW_MFG_REQUESTS} r LEFT JOIN ${TABLES.USERS} u ON u.id = r.user_id WHERE r.id = ?`, [ins.insertId]);
  return { request: rowOut(row) };
};

/** POST /po-working/mfg-requests/:id/cancel (editor): the qty is short again on the next engine run. */
export const cancelMfgRequest = async (idText: string, by: OpwActor) => {
  if (!ID_RE.test(idText) || !(await tableExists())) throw appError(ERROR_CODES.OPW_MFG_NOT_FOUND, idText);
  const [r] = await AppDataSource.query<Raw[]>(`SELECT id, status FROM ${TABLES.OPW_MFG_REQUESTS} WHERE id = ?`, [Number(idText)]);
  if (!r) throw appError(ERROR_CODES.OPW_MFG_NOT_FOUND, idText);
  if (txt(r.status) === OPW_MFG.STATUS.CANCELLED) throw appError(ERROR_CODES.OPW_MFG_CLOSED, idText);
  await AppDataSource.query(`UPDATE ${TABLES.OPW_MFG_REQUESTS} SET status = ?, cancelled_at = CURRENT_TIMESTAMP(6), cancelled_by = ? WHERE id = ? AND status = ?`,
    [OPW_MFG.STATUS.CANCELLED, by.id, Number(idText), OPW_MFG.STATUS.REQUESTED]);
  requestEngineRun(OPW_ENGINE.TRIGGER.MFG_REQUEST);
  const [row] = await AppDataSource.query<Raw[]>(`SELECT r.*, u.email FROM ${TABLES.OPW_MFG_REQUESTS} r LEFT JOIN ${TABLES.USERS} u ON u.id = r.user_id WHERE r.id = ?`, [Number(idText)]);
  return { request: rowOut(row) };
};
