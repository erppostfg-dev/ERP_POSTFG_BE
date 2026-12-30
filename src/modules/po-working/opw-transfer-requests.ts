import { AppDataSource } from '../../config/data-source';
import { D2C_UNDISPATCHED_STAGES, ERROR_CODES, OPW_TRANSFERS, TABLES } from '../../constants';
import { AppError, appError } from '../../utils/AppError';
import { isSameCity } from '../d2c-transfers/inward-po.service';
import { createFromForm } from '../d2c-transfers/transfers.service';
import { opwTableExists } from './opw-final-read';
import type { OpwActor } from './opw-masters.service';
import { listTransfers } from './opw-transfers';

/*
 * Open PO Working > Transfers -> D2C internal transfer DRAFTS (2026-12-28, PM POSTFG-64 item 3). The planner ticks suggested
 * transfers; one draft per route (from -> to). Asked by Planning / an approver = made at once; by anyone
 * else (the warehouse team) = a request on Approvals, made when approved (PM 2026-12-30; was: by same / another city). The draft itself is made by the D2C module's own createFromForm (its checks, routes,
 * references, logs): nothing is sent to Uniware here, that stays the D2C tab's 'Create sale order'.
 * Never twice: a row is claimed ('creating') before the draft is made, and the draft carries 'Open PO Working #<id>' in its
 * remarks, so a claim left by a crash finds its draft instead of making a second one.
 */

type Raw = Record<string, unknown>;
const S = OPW_TRANSFERS.REQUEST;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const jsonOf = <T>(v: unknown, fallback: T): T => { if (typeof v !== 'string') return (v as T) ?? fallback; try { return JSON.parse(v) as T; } catch { return fallback; } };
const lane = (from: string, to: string) => `${from} -> ${to}`;
const LOCK = 'opw-transfer-requests';
const tagOf = (id: number) => `Open PO Working #${id}`;
export interface TransferActor extends OpwActor { roles: string[] }
/** Their own transfers need no approval. */
export const transfersDirect = (roles: readonly string[]): boolean => roles.some((x) => OPW_TRANSFERS.APPROVER_ROLES.includes(x));
export interface RequestSku { sku: string; productName: string | null; qty: number; pos: number }

/** Why the draft was refused, in the D2C module's own words. */
const whyOf = (e: unknown): string => {
  if (!(e instanceof AppError)) throw e;
  const list = Array.isArray(e.details) ? (e.details as { message?: string }[]).map((d) => d.message).filter(Boolean) : [];
  return (list.length ? [...new Set(list)].join('; ') : e.message).slice(0, 1000);
};

/** Makes the draft of a claimed request; on a refusal the row goes to `back` with the reason and the reason is returned. */
const makeDraft = async (r: { id: number; from: string; to: string; skus: RequestSku[] }, by: OpwActor, back: string): Promise<{ code: string; reference: string } | { error: string }> => {
  const done = async (uid: unknown, code: string, reference: string) => {
    await AppDataSource.query(`UPDATE ${TABLES.OPW_TRANSFER_REQUESTS} SET status = ?, error = NULL, transfer_uid = ?, transfer_code = ?, transfer_reference = ?, status_at = NOW(6) WHERE id = ?`,
      [S.CREATED, uid, code, reference, r.id]);
    return { code, reference };
  };
  const [have] = await AppDataSource.query<Raw[]>(
    `SELECT uid, transferCode, poNumber FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE transferCode IS NOT NULL AND facility = ? AND specialRemarksCOPT = ? LIMIT 1`, [r.from, tagOf(r.id)]);
  if (have) return done(have.uid, txt(have.transferCode), txt(have.poNumber));
  try {
    const made = await createFromForm({
      sender: r.from, channel: r.to, location: r.to, remarks: tagOf(r.id), lines: r.skus.map((s) => ({ skuCode: s.sku, qty: s.qty })),
    }, { id: by.id });
    return await done(made.uid, made.transferCode, made.reference);
  } catch (e) {
    const release = (why: string) => AppDataSource.query(`UPDATE ${TABLES.OPW_TRANSFER_REQUESTS} SET status = ?, error = ?, status_at = NOW(6) WHERE id = ? AND status = ?`, [back, why, r.id, S.CREATING]);
    if (!(e instanceof AppError)) { await release('The draft could not be made: try again').catch(() => undefined); throw e; }
    const error = whyOf(e);
    await release(error);
    return { error };
  }
};

/** What already covers a suggested transfer (route + SKU): a request waiting, or a D2C transfer not dispatched yet. */
export const transferStates = async (): Promise<{ stateOf: (from: string, to: string, sku: string) => { status: string; code: string | null }; }> => {
  const map = new Map<string, { status: string; code: string | null }>();
  const k = (from: string, to: string, sku: string) => `${from}\u0001${to}\u0001${sku.toLowerCase()}`;
  for (const t of await AppDataSource.query<Raw[]>(
    `SELECT p.facility f, r.code t, l.skuCode s, MAX(p.transferCode) c FROM ${TABLES.MASTER_PURCHASE_ORDERS} p
       JOIN ${TABLES.DETAILS_CHANNELS} d ON d.id = p.locationId JOIN ${TABLES.MASTER_FACILITIES} r ON r.id = d.transfer_facility_id
       JOIN ${TABLES.DETAILS_PURCHASE_ORDERS} l ON l.shipmentOrderId = p.uid
      WHERE p.transferCode IS NOT NULL AND p.transferStage IN (?) AND COALESCE(l.updatedQty, l.qty, 0) > 0
        AND p.poDate >= CURDATE() - INTERVAL ${OPW_TRANSFERS.OPEN_DAYS} DAY
      GROUP BY p.facility, r.code, l.skuCode`, [D2C_UNDISPATCHED_STAGES])) map.set(k(txt(t.f), txt(t.t), txt(t.s)), { status: OPW_TRANSFERS.STATUS.IN_TRANSFER, code: txt(t.c) });
  if (await opwTableExists(TABLES.OPW_TRANSFER_REQUESTS)) {
    for (const r of await AppDataSource.query<Raw[]>(`SELECT id, from_code, to_code, skus FROM ${TABLES.OPW_TRANSFER_REQUESTS} WHERE status IN (?, ?)`, [S.PENDING, S.CREATING])) {
      for (const s of jsonOf<RequestSku[]>(r.skus, [])) map.set(k(txt(r.from_code), txt(r.to_code), s.sku), { status: OPW_TRANSFERS.STATUS.WAITING, code: `#${num(r.id)}` });
    }
  }
  return { stateOf: (from, to, sku) => map.get(k(from, to, sku)) ?? { status: OPW_TRANSFERS.STATUS.SUGGESTED, code: null } };
};

/** GET /po-working/transfers: the suggested transfers + what already covers each, and whether the two warehouses share a city. */
export const listTransfersWithState = async () => {
  const list = await listTransfers();
  if (!list.rows.length) return { ...list, rows: [] };
  const { stateOf } = await transferStates();
  const city = new Map((await AppDataSource.query<Raw[]>(`SELECT code, pickup_location c FROM ${TABLES.MASTER_FACILITIES}`)).map((f) => [txt(f.code), txt(f.c)]));
  return { ...list, rows: list.rows.map((r) => { const s = stateOf(r.from, r.to, r.sku); return { ...r, status: s.status, coveredBy: s.code, sameCity: isSameCity(city.get(r.from), city.get(r.to)) }; }) };
};

/** POST /po-working/transfers/drafts { runId, items: [{ from, to, sku }] } (editor, or the warehouse team): one draft / request per route; quantities are the run's own. */
export const requestTransferDrafts = async (body: unknown, by: TransferActor) => {
  const direct = transfersDirect(by.roles);
  const b = (body && typeof body === 'object' ? body : {}) as { runId?: unknown; items?: unknown };
  const items = Array.isArray(b.items) ? b.items as Raw[] : [];
  if (!items.length || items.length > OPW_TRANSFERS.MAX_ITEMS) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'items', code: ERROR_CODES.FIELD_BAD_FORMAT, message: `Tick 1 to ${OPW_TRANSFERS.MAX_ITEMS} transfers` }]);
  }
  const list = await listTransfersWithState();
  if (!list.run || num(b.runId) !== list.run.id) throw appError(ERROR_CODES.OPW_TRANSFER_RUN_CHANGED);
  const key = (r: { from: unknown; to: unknown; sku: unknown }) => `${txt(r.from)}\u0001${txt(r.to)}\u0001${txt(r.sku)}`;
  const asked = new Set(items.map((i) => key(i as { from: unknown; to: unknown; sku: unknown })));
  const picked = list.rows.filter((r) => asked.has(key(r)));
  if (picked.length !== asked.size) throw appError(ERROR_CODES.OPW_TRANSFER_RUN_CHANGED);
  const skipped = picked.filter((r) => r.status !== OPW_TRANSFERS.STATUS.SUGGESTED).map((r) => ({ from: r.from, to: r.to, sku: r.sku, coveredBy: r.coveredBy }));
  const lanes = new Map<string, typeof picked>();
  for (const r of picked) if (r.status === OPW_TRANSFERS.STATUS.SUGGESTED) lanes.set(lane(r.from, r.to), [...(lanes.get(lane(r.from, r.to)) ?? []), r]);

  const results: { from: string; to: string; id: number; status: string; units: number; transferCode: string | null; reference: string | null; error: string | null }[] = [];
  for (const rows of lanes.values()) {
    const { from, to, sameCity } = rows[0];
    const skus: RequestSku[] = rows.map((r) => ({ sku: r.sku, productName: r.productName, qty: r.qty, pos: r.poCount }));
    const units = skus.reduce((a, s) => a + s.qty, 0);
    // one at a time: a double click / two people never make two drafts of the same rows
    const qr = AppDataSource.createQueryRunner(); // the lock belongs to one connection
    let id: number;
    try {
      const [l] = await qr.query(`SELECT GET_LOCK('${LOCK}', 10) ok`) as Raw[];
      if (num(l?.ok) !== 1) throw appError(ERROR_CODES.OPW_TRANSFER_BUSY, lane(from, to));
      const { stateOf } = await transferStates(); // again, now that nobody else can add one
      if (skus.some((s) => stateOf(from, to, s.sku).status !== OPW_TRANSFERS.STATUS.SUGGESTED)) throw appError(ERROR_CODES.OPW_TRANSFER_BUSY, lane(from, to));
      const res = await qr.query(
        `INSERT INTO ${TABLES.OPW_TRANSFER_REQUESTS} (from_code, to_code, same_city, run_id, skus, units, value_saved, status, requested_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [from, to, sameCity ? 1 : 0, list.run.id, JSON.stringify(skus), units, rows.reduce((x, r) => x + r.valueSaved, 0).toFixed(2), direct ? S.CREATING : S.PENDING, by.id]) as { insertId: number };
      id = Number(res.insertId);
    } finally {
      await qr.query(`SELECT RELEASE_LOCK('${LOCK}')`).catch(() => undefined);
      await qr.release();
    }
    const made = direct ? await makeDraft({ id, from, to, skus }, by, S.FAILED) : null;
    results.push({ from, to, id, units, status: !made ? S.PENDING : 'error' in made ? S.FAILED : S.CREATED,
      transferCode: made && 'code' in made ? made.code : null, reference: made && 'code' in made ? made.reference : null, error: made && 'error' in made ? made.error : null });
  }
  return { results, skipped };
};

// ---- Approvals > Transfers -----------------------------------------------------------------------------------------

const mayDecide = (r: { status: string; requestedBy: number | null; statusAt: Date }, a: TransferActor): string | null => {
  const stuck = r.status === S.CREATING && Date.now() - r.statusAt.getTime() > OPW_TRANSFERS.STUCK_MS;
  if (r.status !== S.PENDING && !stuck) return `it is ${r.status}`;
  if (!transfersDirect(a.roles)) return OPW_TRANSFERS.WHY.ROLE;
  return r.requestedBy === a.id ? OPW_TRANSFERS.WHY.ASKED : null;
};

const read = async (where: string, args: unknown[], a: TransferActor) => (await AppDataSource.query<Raw[]>(
  `SELECT r.*, u.email asked_email, u.name asked_name, d.email decided_email, d.name decided_name FROM ${TABLES.OPW_TRANSFER_REQUESTS} r
     LEFT JOIN ${TABLES.USERS} u ON u.id = r.requested_by LEFT JOIN ${TABLES.USERS} d ON d.id = r.decided_by WHERE ${where} ORDER BY r.id DESC LIMIT ${OPW_TRANSFERS.LIST_MAX}`, args)).map((r) => {
  const base = { status: txt(r.status), requestedBy: r.requested_by === null ? null : num(r.requested_by), statusAt: r.status_at as Date };
  const whyNot = mayDecide(base, a);
  return {
    id: num(r.id), from: txt(r.from_code), to: txt(r.to_code), sameCity: num(r.same_city) === 1, skus: jsonOf<RequestSku[]>(r.skus, []), units: num(r.units), valueSaved: num(r.value_saved),
    status: base.status, error: r.error === null ? null : txt(r.error), requestedBy: txt(r.asked_name) || txt(r.asked_email) || null, requestedAt: r.requested_at as Date,
    decidedBy: txt(r.decided_name) || txt(r.decided_email) || null, decidedAt: (r.decided_at as Date | null) ?? null, remark: r.remark === null ? null : txt(r.remark),
    transferCode: r.transfer_code === null ? null : txt(r.transfer_code), reference: r.transfer_reference === null ? null : txt(r.transfer_reference), canDecide: whyNot === null, whyNot,
  };
});

/** GET /approvals/transfer-requests?status=open|created|rejected */
export const listTransferRequests = async (status: unknown, a: TransferActor) => {
  if (!(await opwTableExists(TABLES.OPW_TRANSFER_REQUESTS))) return { items: [], open: 0 };
  const want = status === S.CREATED ? [S.CREATED] : status === S.REJECTED ? [S.REJECTED, S.FAILED] : [S.PENDING, S.CREATING];
  const [n] = await AppDataSource.query<Raw[]>(`SELECT COUNT(*) n FROM ${TABLES.OPW_TRANSFER_REQUESTS} WHERE status IN (?, ?)`, [S.PENDING, S.CREATING]);
  return { items: await read('r.status IN (?)', [want], a), open: num(n?.n) };
};

const one = async (id: string, a: TransferActor) => {
  const [r] = /^[1-9]\d{0,9}$/.test(id) && (await opwTableExists(TABLES.OPW_TRANSFER_REQUESTS)) ? await read('r.id = ?', [id], a) : [];
  if (!r) throw appError(ERROR_CODES.OPW_TRANSFER_NOT_FOUND, id);
  if (!r.canDecide) throw appError(r.whyNot === OPW_TRANSFERS.WHY.ROLE || r.whyNot === OPW_TRANSFERS.WHY.ASKED ? ERROR_CODES.OPW_TRANSFER_NOT_ALLOWED : ERROR_CODES.OPW_TRANSFER_CLOSED, id, r.whyNot ?? '');
  return r;
};
const remarkOf = (body: unknown): string => txt((body as Raw | null)?.remark).trim().slice(0, OPW_TRANSFERS.REMARK_MAX);
/** Claims the row for one decision (two people at once = the second gets 409). */
const claim = async (r: { id: number; status: string }, to: string, a: TransferActor, remark: string) => {
  const res = await AppDataSource.query<{ affectedRows: number }>(
    `UPDATE ${TABLES.OPW_TRANSFER_REQUESTS} SET status = ?, decided_by = ?, decided_at = NOW(6), remark = ?, status_at = NOW(6)
      WHERE id = ? AND status = ? AND (status = ? OR status_at < NOW(6) - INTERVAL ? SECOND)`, [to, a.id, remark || null, r.id, r.status, S.PENDING, OPW_TRANSFERS.STUCK_MS / 1000]);
  if (!res.affectedRows) throw appError(ERROR_CODES.OPW_TRANSFER_CLOSED, String(r.id), 'someone else just decided it');
};

/** POST /approvals/transfer-requests/:id/approve { remark? }: makes the D2C draft; refused by its checks = stays waiting, 422 with why. */
export const approveTransferRequest = async (id: string, body: unknown, a: TransferActor) => {
  const r = await one(id, a);
  await claim(r, S.CREATING, a, remarkOf(body));
  const made = await makeDraft(r, a, S.PENDING);
  if ('error' in made) throw appError(ERROR_CODES.OPW_TRANSFER_REFUSED, made.error);
  return (await read('r.id = ?', [id], a))[0];
};
/** POST /approvals/transfer-requests/:id/reject { remark } */
export const rejectTransferRequest = async (id: string, body: unknown, a: TransferActor) => {
  const remark = remarkOf(body);
  if (!remark) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'remark', code: ERROR_CODES.FIELD_REQUIRED, message: 'Write why it is rejected' }]);
  const r = await one(id, a);
  await claim(r, S.REJECTED, a, remark);
  return (await read('r.id = ?', [id], a))[0];
};
