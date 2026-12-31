import { randomUUID } from 'crypto';
import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { APPOINTMENT_FIELD, ColumnDef, ERROR_CODES, PO_BULK_STATUS as S, PO_BULK_UPDATE as P, COLUMN_KIND, PO_TEAM_COLUMNS, PO_TEAM_ORDER, PO_ACTIVE_STATUS, PoBulkStatus, SALE_ORDER_CODE, SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, TABLES } from '../../constants';
import { CACHE_NS } from '../../constants/cache';
import { MasterPurchaseOrder, ShipmentLog, User } from '../../entities';
import { appError } from '../../utils/AppError';
import { forgetCache } from '../cache/cache.service';
import { dateOf } from '../manual-po/manual-po.rules';
import { cellText, poFinder, poKey } from '../partial-picklists/partial-picklists.rules';
import { readPos } from '../partial-picklists/partial-picklists.service';
import { accessFor, PoOverviewAccess } from '../po-overview/po-overview.access';
import { appointmentLists, checkValues, editableFields, editMasters, same, storedShape } from '../po-overview/po-overview.edit';
import { flushChanges } from '../po-overview/po-overview.live';

/*
 * PO Overview bulk update (constants/po-bulk-update.ts). The same rights and value checks as saving one PO on the screen
 * (po-overview.edit.ts): the person's own columns, their warehouses, statuses / transporters / appointment remark from the
 * masters. One read for the whole file; the masters once.
 */
type Value = string | number | null;
export interface BulkChange { field: string; label: string; from: Value; to: Value }
export interface BulkRow {
  row: number; poNumber: string; uid: string | null; channel: string | null; facility: string | null;
  changes: BulkChange[]; status: PoBulkStatus; error: string | null; note: string | null;
}
export interface BulkCheck { fileName: string; counts: { rows: number; change: number; same: number; errors: number }; rows: BulkRow[] }
interface Planned extends BulkRow { links: Record<string, number | null>; remark?: string }

/** The columns this person may fill by file. */
const columnsOf = (a: PoOverviewAccess): ColumnDef[] => {
  const may = editableFields(a);
  return PO_TEAM_ORDER.flatMap((t) => [...PO_TEAM_COLUMNS[t]]).filter((c) => may.has(c.field));
};
const madeHere = (code: unknown) => cellText(code).toLowerCase().startsWith(SALE_ORDER_CODE.PREFIX);

/** New sale order codes that another PO already has, saved or in the same file (one query, only when the file has any). */
const refuseUsedCodes = async (rows: Planned[]): Promise<void> => {
  const codeOf = (r: Planned) => { const c = r.changes.find((x) => x.field === P.SALE_ORDER_FIELD); return c ? String(c.to).toLowerCase() : ''; };
  const withCode = rows.filter((r) => r.status === S.CHANGE && codeOf(r));
  if (!withCode.length) return;
  const used = await AppDataSource.query<{ uid: string | number; poNumber: string | null; code: string }[]>(
    `SELECT uid, poNumber, orderNo1 code FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE orderNo1 IN (?) AND (statusActive IS NULL OR statusActive <> ?)`,
    [[...new Set(withCode.map(codeOf))], PO_ACTIVE_STATUS.INACTIVE],
  );
  const inFile = new Map<string, number>();
  for (const r of withCode) {
    const code = codeOf(r);
    const other = used.find((u) => u.code.toLowerCase() === code && String(u.uid) !== r.uid);
    const first = inFile.get(code);
    if (other) Object.assign(r, { status: S.ERROR, error: `This sale order code is already on PO ${other.poNumber ?? other.uid}` });
    else if (first !== undefined) Object.assign(r, { status: S.ERROR, error: `The same sale order code is also on row ${first}` });
    else inFile.set(code, r.row);
  }
};
const isDate = (c: ColumnDef) => c.kind === COLUMN_KIND.DATE || P.DATE_TEXT_FIELDS.includes(c.field);

const plan = async (body: Record<string, unknown>, user: User, roles: string[]): Promise<{ fileName: string; rows: Planned[] }> => {
  const a = await accessFor(user, roles);
  const columns = columnsOf(a);
  if (!columns.length) throw appError(ERROR_CODES.FIELDS_NOT_EDITABLE, 'every column');
  const input = (Array.isArray(body.rows) ? body.rows : []).filter((r): r is Record<string, unknown> => !!r && typeof r === 'object').filter((r) => cellText(r.poNumber) || cellText(r.uid));
  if (!input.length) throw appError(ERROR_CODES.PO_BULK_EMPTY);
  if (input.length > P.MAX_ROWS) throw appError(ERROR_CODES.PO_BULK_TOO_MANY, input.length, P.MAX_ROWS);

  const [pos, masters] = await Promise.all([readPos([...new Set(input.map((r) => poKey(cellText(r.poNumber))).filter(Boolean))], a), editMasters()]);
  const stored = pos.length ? await AppDataSource.getRepository(MasterPurchaseOrder).find({
    select: ['uid', ...columns.map((c) => c.field)] as (keyof MasterPurchaseOrder)[], where: { uid: In(pos.map((p) => p.uid)) },
  }) : [];
  const valuesOf = new Map(stored.map((r) => [String(r.uid), r as unknown as Record<string, unknown>]));
  const find = poFinder(pos);
  const labelOf = new Map(columns.map((c) => [c.field, c.label]));

  const rows = input.map((raw, i): Planned => {
    const poNumber = cellText(raw.poNumber);
    const { po, error, note } = find(poNumber, cellText(raw.uid));
    const base: Planned = {
      row: Number.isInteger(raw._row) ? (raw._row as number) : i + 2, poNumber: po?.poNumber ?? poNumber, uid: po?.uid ?? null, channel: po?.channel ?? null,
      facility: po?.facility ?? null, changes: [], status: S.ERROR, error, note, links: {},
    };
    if (error || !po) return base;
    const typed: Record<string, unknown> = {};
    const wrong: string[] = [];
    for (const c of columns) {
      const v = cellText(raw[c.field]);
      if (!v) continue; // empty = no change
      if (!isDate(c)) { typed[c.field] = typeof raw[c.field] === 'number' ? raw[c.field] : v; continue; }
      const day = dateOf(v);
      if (day) typed[c.field] = day;
      else wrong.push(`${c.label} "${v}" is not a clear date: write it as 2026-12-31`);
    }
    const was = valuesOf.get(po.uid) ?? {};
    // only what differs is checked: a file made from a download carries values that were always there
    const changed = Object.fromEntries(Object.entries(typed).filter(([f, v]) => !same(storedShape(f, was[f]), v)));
    const code = was[P.SALE_ORDER_FIELD];
    if (P.SALE_ORDER_FIELD in changed && madeHere(code)) wrong.push(`${labelOf.get(P.SALE_ORDER_FIELD)}: this PO already has ${cellText(code)}, made by POST FG. Use Re-punch to get a new code`);
    const remark = cellText(raw[P.APPOINTMENT_REMARK]);
    const v = checkValues(changed, remark, masters);
    for (const p of v.problems) wrong.push(p.message.replace(p.field, labelOf.get(p.field) ?? p.field));
    if (v.remarkMissing) wrong.push(remark ? `${P.APPOINTMENT_REMARK_LABEL} "${remark}" is not in the list` : `Fill ${P.APPOINTMENT_REMARK_LABEL}: it is required to change the Current Appointment Date`);
    if (wrong.length) return { ...base, error: wrong.join('. ') };
    const changes = Object.keys(changed).filter((f) => !same(storedShape(f, was[f]), v.next[f]))
      .map((f): BulkChange => ({ field: f, label: labelOf.get(f) ?? f, from: storedShape(f, was[f]), to: v.next[f] }));
    return { ...base, changes, status: changes.length ? S.CHANGE : S.SAME, links: v.links, remark: v.appointmentRemark };
  });

  const seen = new Map<string, number>();
  for (const r of rows) {
    if (r.status === S.ERROR || !r.uid) continue;
    const first = seen.get(r.uid);
    if (first === undefined) seen.set(r.uid, r.row);
    else Object.assign(r, { status: S.ERROR, error: `The same PO is also on row ${first}: put its changes in one row` });
  }
  await refuseUsedCodes(rows);
  return { fileName: typeof body.fileName === 'string' ? body.fileName.trim().slice(0, P.FILE_NAME_MAX) : '', rows };
};

const answer = (fileName: string, rows: Planned[]): BulkCheck => {
  const n = (s: string) => rows.filter((r) => r.status === s).length;
  return { fileName, counts: { rows: rows.length, change: n(S.CHANGE), same: n(S.SAME), errors: n(S.ERROR) }, rows: rows.map(({ links: _l, remark: _r, ...r }) => r) };
};

export const checkBulkUpdate = async (body: Record<string, unknown>, user: User, roles: string[]): Promise<BulkCheck> => {
  const p = await plan(body, user, roles);
  return answer(p.fileName, p.rows);
};

/** Saves the good rows (one transaction); the answer is the same list, with what could not be saved. */
export const applyBulkUpdate = async (body: Record<string, unknown>, user: User, roles: string[]): Promise<BulkCheck & { saved: number }> => {
  const { fileName, rows } = await plan(body, user, roles);
  // the old values the person saw on the check: { uid: { field: value } }
  const seen = (body.seen && typeof body.seen === 'object' ? body.seen : {}) as Record<string, Record<string, unknown> | undefined>;
  const todo = rows.filter((r) => r.status === S.CHANGE);
  let saved = 0;
  if (todo.length) {
    await AppDataSource.transaction(async (m) => {
      const repo = m.getRepository(MasterPurchaseOrder);
      const now = new Map((await repo.find({ where: { uid: In(todo.map((r) => r.uid!)) }, order: { uid: 'ASC' }, lock: { mode: 'pessimistic_write' } })).map((p) => [String(p.uid), p]));
      const logs: Pick<ShipmentLog, 'shipmentUid' | 'userId' | 'action' | 'source' | 'fieldName' | 'oldValue' | 'newValue' | 'remark' | 'batchId'>[] = [];
      const updatedAt = new Date();
      for (const r of todo) {
        const po = now.get(r.uid!);
        const cur = (f: string) => storedShape(f, (po as unknown as Record<string, unknown>)[f]);
        const old = (c: BulkChange) => { const s = seen[r.uid!]; return s && c.field in s ? s[c.field] : c.from; };
        const moved = po ? r.changes.filter((c) => !same(cur(c.field), old(c))) : r.changes;
        if (!po || moved.length) {
          Object.assign(r, { status: S.ERROR, error: `Someone changed ${moved.map((c) => c.label).join(', ')} meanwhile: check it and upload again` });
          continue;
        }
        const set: Record<string, unknown> = { updatedAt, ...r.links };
        for (const c of r.changes) set[c.field] = c.to;
        const appt = r.changes.find((c) => c.field === APPOINTMENT_FIELD);
        if (appt) Object.assign(set, appointmentLists(po, String(appt.to), r.remark));
        await repo.update(r.uid!, set);
        const batchId = randomUUID();
        logs.push(...r.changes.map((c) => ({
          shipmentUid: r.uid!, userId: user.id, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: SHIPMENT_LOG_SOURCE.BULK_CSV, fieldName: c.field,
          oldValue: c.from === null ? null : String(c.from), newValue: c.to === null ? null : String(c.to), remark: c === appt ? r.remark ?? null : P.REMARK(fileName), batchId,
        })));
        saved++;
      }
      if (logs.length) await m.getRepository(ShipmentLog).insert(logs);
    });
    await forgetCache(CACHE_NS.PO_OVERVIEW_COUNTS);
    void flushChanges();
  }
  return { ...answer(fileName, rows), saved };
};
