import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, errorMessage, OPW_DATES, OPW_ENGINE, TABLES } from '../../constants';
import { appError } from '../../utils/AppError';
import { istToday } from '../intransit/input-store';
import { planDates } from './opw-dates';
import { lastChannelOut, requestEngineRunSoon } from './opw-engine.service';
import { currentDateEdits, currentEscalations, editInForce } from './opw-final-read';
import type { OpwActor } from './opw-masters.service';
import { listOpenPos } from './opw-open-pos';

/*
 * Open PO Working rollout step A (2026-12-16): a planner (editor of the page; no approval, user) sets a PO's working or
 * dispatch date, or resets it to the calculated one (date null). A record only (opw_po_date_edits): never PO Overview,
 * the PO tables or Uniware. A new value switches the old row off (rows never deleted); the same value again changes
 * nothing. The edit is kept with the PO's deadline of that moment: a new appointment = calculated again. The engine runs
 * again after a change (class, order, allocation, mode).
 */

const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const msg = errorMessage as (c: string, ...a: unknown[]) => string;
const UID_RE = /^[1-9]\d{0,9}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FIELDS: readonly string[] = Object.values(OPW_DATES.FIELD);
const realDay = (s: string) => DATE_RE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/** POST /po-working/dates { uid, field: 'working' | 'dispatch', date: 'yyyy-mm-dd' | null (= reset) }. */
export const saveDateEdit = async (body: unknown, by: OpwActor) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const problems: { field: string; code: string; message: string }[] = [];
  const today = istToday();
  const uidText = txt(b.uid);
  if (!UID_RE.test(uidText)) problems.push({ field: 'uid', code: ERROR_CODES.FIELD_REQUIRED, message: msg(ERROR_CODES.FIELD_REQUIRED, 'uid') });
  const field = txt(b.field);
  if (!FIELDS.includes(field)) problems.push({ field: 'field', code: ERROR_CODES.FIELD_NOT_ONE_OF, message: msg(ERROR_CODES.FIELD_NOT_ONE_OF, 'field', FIELDS.join(', ')) });
  if (!('date' in b)) problems.push({ field: 'date', code: ERROR_CODES.FIELD_REQUIRED, message: msg(ERROR_CODES.FIELD_REQUIRED, 'date') });
  const date = b.date === null ? null : txt(b.date);
  if ('date' in b && date !== null) {
    if (!realDay(date)) problems.push({ field: 'date', code: ERROR_CODES.FIELD_NOT_ISO_DATE, message: msg(ERROR_CODES.FIELD_NOT_ISO_DATE, 'date') });
    else if (date < today) problems.push({ field: 'date', code: ERROR_CODES.FIELD_DATE_BEFORE_TODAY, message: msg(ERROR_CODES.FIELD_DATE_BEFORE_TODAY, 'date') });
  }
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  const uid = Number(uidText);

  // only an open PO (the same rule as the list), with its live deadline
  const [po] = (await listOpenPos([uid])).rows;
  if (!po) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uidText);

  const edits = (await currentDateEdits([uid])).get(uid) ?? {};
  const now = editInForce(edits[field as 'working' | 'dispatch'], po.deadline)?.date ?? null;
  const plan = async () => {
    const e = (await currentDateEdits([uid])).get(uid) ?? {};
    return planDates({ deadline: po.deadline, lanes: po.lanes, escalated: (await currentEscalations([uid])).has(uid),
      workingEdit: editInForce(e.working, po.deadline), dispatchEdit: editInForce(e.dispatch, po.deadline),
      channelOut: await lastChannelOut(uid) }, today);
  };
  if (now === date) return { uid, poNumber: po.poNumber, field, date, changed: false, plan: await plan() };

  await AppDataSource.transaction(async (m) => {
    await m.query(`UPDATE ${TABLES.OPW_PO_DATE_EDITS} SET is_current = 0 WHERE po_uid = ? AND field = ? AND is_current = 1`, [uid, field]);
    await m.query(`INSERT INTO ${TABLES.OPW_PO_DATE_EDITS} (po_uid, po_number, field, date, deadline_at_edit, is_current, user_id) VALUES (?, ?, ?, ?, ?, 1, ?)`,
      [uid, po.poNumber.slice(0, 255), field, date, po.deadline, by.id]);
  });
  requestEngineRunSoon(OPW_ENGINE.TRIGGER.DATE_EDIT);
  return { uid, poNumber: po.poNumber, field, date, changed: true, plan: await plan() };
};

