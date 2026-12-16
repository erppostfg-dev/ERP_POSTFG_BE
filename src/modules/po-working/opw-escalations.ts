import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, errorMessage, OPW_CLASS, OPW_ENGINE, TABLES } from '../../constants';
import { appError } from '../../utils/AppError';
import { latestDoneRun, requestEngineRunSoon } from './opw-engine.service';
import { currentEscalations } from './opw-final-read';
import type { OpwActor } from './opw-masters.service';

/*
 * Open PO Working (2026-12-15, the PO working board): a planner escalates an open PO (= Priority on the next engine run)
 * or takes the escalation back. A record only (opw_po_escalations): never written to PO Overview, the PO tables or
 * Uniware. A new state switches the old row off (rows never deleted); the same state again changes nothing. A note is
 * required both ways (why). The engine runs again after a change.
 */

type Raw = Record<string, unknown>;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const msg = errorMessage as (c: string, ...a: unknown[]) => string;
const UID_RE = /^[1-9]\d{0,9}$/;
const NOT_WORKED: readonly string[] = [OPW_ENGINE.TAG.DONE, OPW_ENGINE.TAG.NOT_MOTHER];

/** POST /po-working/escalations { uid, escalated: true | false, note }. */
export const escalatePo = async (body: unknown, by: OpwActor) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const problems: { field: string; code: string; message: string }[] = [];
  const uidText = txt(b.uid);
  if (!UID_RE.test(uidText)) problems.push({ field: 'uid', code: ERROR_CODES.FIELD_REQUIRED, message: msg(ERROR_CODES.FIELD_REQUIRED, 'uid') });
  if (typeof b.escalated !== 'boolean') problems.push({ field: 'escalated', code: ERROR_CODES.FIELD_NOT_BOOLEAN, message: msg(ERROR_CODES.FIELD_NOT_BOOLEAN, 'escalated') });
  const note = txt(b.note).trim();
  if (!note) problems.push({ field: 'note', code: ERROR_CODES.FIELD_REQUIRED, message: msg(ERROR_CODES.FIELD_REQUIRED, 'note') });
  else if (note.length > OPW_CLASS.NOTE_MAX) problems.push({ field: 'note', code: ERROR_CODES.FIELD_TOO_LONG, message: msg(ERROR_CODES.FIELD_TOO_LONG, 'note', OPW_CLASS.NOTE_MAX) });
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  const uid = Number(uidText);
  const escalated = b.escalated === true;

  // only a PO the engine works (in its newest run, not done / not a mother warehouse)
  const run = await latestDoneRun();
  const [row] = run ? await AppDataSource.query<Raw[]>(
    `SELECT po_number, tag FROM ${TABLES.OPW_ENGINE_POS} WHERE run_id = ? AND po_uid = ?`, [run.id, uid]) : [];
  if (!row) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uidText);
  const poNumber = txt(row.po_number);
  if (NOT_WORKED.includes(txt(row.tag))) throw appError(ERROR_CODES.OPW_FINAL_NOT_ALLOWED, poNumber, 'it is not worked in Open PO Working (done / not a mother warehouse)');

  const now = (await currentEscalations([uid])).has(uid);
  if (now === escalated) return { uid, poNumber, escalated, changed: false };
  await AppDataSource.transaction(async (m) => {
    await m.query(`UPDATE ${TABLES.OPW_PO_ESCALATIONS} SET is_current = 0 WHERE po_uid = ? AND is_current = 1`, [uid]);
    await m.query(`INSERT INTO ${TABLES.OPW_PO_ESCALATIONS} (po_uid, po_number, escalated, note, is_current, user_id) VALUES (?, ?, ?, ?, 1, ?)`,
      [uid, poNumber.slice(0, 255), escalated ? 1 : 0, note, by.id]);
  });
  requestEngineRunSoon(OPW_ENGINE.TRIGGER.ESCALATION);
  return { uid, poNumber, escalated, changed: true };
};
