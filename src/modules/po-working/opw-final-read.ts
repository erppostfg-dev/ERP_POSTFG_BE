import { AppDataSource } from '../../config/data-source';
import { OPW_OPEN, OPW_SKU_DECISION, TABLES } from '../../constants';

/*
 * Open PO Working step 7 (2026-12-07): reads of the CURRENT final action per PO (opw_final_actions, is_current = 1).
 * Own small file (no engine imports) so the engine, the PO list and PO Overview can all read it without an import cycle.
 * The table missing (migration not run yet) = no final actions, never an error.
 */

type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : txt(v) ? txt(v).slice(0, 10) : null);
const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',');

/** Whether a table exists in this database (a migration not run yet = false). */
export const opwTableExists = async (name: string): Promise<boolean> => num((await AppDataSource.query<{ n: number }[]>(
  'SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]))[0]?.n) > 0;

export interface OpwFinalBrief {
  id: number; action: string; actionText: string; recommended: string | null; recommendedText: string | null; runId: number | null;
  isOverride: boolean; reason: string | null; remark: string | null; holdUntil: string | null; recallFrom: string | null; appointmentDate: string | null;
  lossValue: number | null; source: string; by: string | null; at: Date;
}

const briefOf = (r: Raw): OpwFinalBrief => ({
  id: num(r.id), action: txt(r.action), actionText: txt(r.action_text), recommended: r.recommended === null ? null : txt(r.recommended),
  recommendedText: r.recommended_text === null ? null : txt(r.recommended_text), runId: r.run_id === null ? null : num(r.run_id),
  isOverride: !!num(r.is_override), reason: r.reason === null ? null : txt(r.reason), remark: r.remark === null ? null : txt(r.remark),
  holdUntil: day(r.hold_until), recallFrom: r.recall_from === null ? null : txt(r.recall_from), appointmentDate: day(r.appointment_date),
  lossValue: r.loss_value === null || r.loss_value === undefined ? null : num(r.loss_value), source: txt(r.source),
  by: r.who === null || r.who === undefined ? null : txt(r.who), at: r.created_at as Date,
});

export const FINAL_COLUMNS = `f.id, f.po_uid, f.run_id, f.recommended, f.recommended_text, f.recommended_loss, f.action, f.action_text, f.loss_value, f.hold_until,
  f.recall_from, f.appointment_date, f.is_override, f.reason, f.remark, f.source, f.is_current, f.created_at, COALESCE(u.name, u.email) who`;
export { briefOf as opwFinalBriefOf };

/** Current final action per PO uid: all of them (uids undefined) or only these POs (chunked IN). */
export const currentFinals = async (uids?: number[]): Promise<Map<number, OpwFinalBrief>> => {
  const map = new Map<number, OpwFinalBrief>();
  if (uids && !uids.length) return map;
  if (!(await opwTableExists(TABLES.OPW_FINAL_ACTIONS))) return map;
  const base = `SELECT ${FINAL_COLUMNS} FROM ${TABLES.OPW_FINAL_ACTIONS} f LEFT JOIN ${TABLES.USERS} u ON u.id = f.user_id WHERE f.is_current = 1`;
  const add = (rows: Raw[]) => { for (const r of rows) map.set(num(r.po_uid), briefOf(r)); };
  if (!uids) { add(await AppDataSource.query<Raw[]>(base)); return map; }
  for (let i = 0; i < uids.length; i += OPW_OPEN.IN_CHUNK) {
    const ids = uids.slice(i, i + OPW_OPEN.IN_CHUNK);
    add(await AppDataSource.query<Raw[]>(`${base} AND f.po_uid IN (${placeholders(ids.length)})`, ids));
  }
  return map;
};

/** 2026-12-30: SKUs the planner cancelled under these POs' current final action (Decide per SKU). */
export const cancelledSkus = async (uids: number[]): Promise<Map<number, Set<string>>> => {
  const map = new Map<number, Set<string>>();
  if (!uids.length || !(await opwTableExists(TABLES.OPW_FINAL_ACTION_SKUS))) return map;
  for (let i = 0; i < uids.length; i += OPW_OPEN.IN_CHUNK) {
    const ids = uids.slice(i, i + OPW_OPEN.IN_CHUNK);
    for (const r of await AppDataSource.query<Raw[]>(
      `SELECT f.po_uid u, s.sku_code k FROM ${TABLES.OPW_FINAL_ACTIONS} f JOIN ${TABLES.OPW_FINAL_ACTION_SKUS} s ON s.final_id = f.id
        WHERE f.is_current = 1 AND s.choice = ? AND f.po_uid IN (${placeholders(ids.length)})`, [OPW_SKU_DECISION.CHOICE.CANCEL, ...ids])) {
      map.set(num(r.u), (map.get(num(r.u)) ?? new Set<string>()).add(txt(r.k)));
    }
  }
  return map;
};
/** Whether any of these final actions (current or replaced) cancelled an SKU. */
export const anySkuCancelled = async (finalIds: number[]): Promise<boolean> => {
  if (!finalIds.length || !(await opwTableExists(TABLES.OPW_FINAL_ACTION_SKUS))) return false;
  return (await AppDataSource.query<Raw[]>(
    `SELECT id FROM ${TABLES.OPW_FINAL_ACTION_SKUS} WHERE choice = ? AND final_id IN (${placeholders(finalIds.length)}) LIMIT 1`, [OPW_SKU_DECISION.CHOICE.CANCEL, ...finalIds])).length > 0;
};

/** Board 2026-12-15: a PO's current escalation (opw_po_escalations, is_current = 1 and escalated = 1). */
export interface OpwEscalationBrief { note: string; by: string | null; at: Date }

/** Current escalations of these POs (all when no list); the table missing (migration not run) = none. */
export const currentEscalations = async (uids?: number[]): Promise<Map<number, OpwEscalationBrief>> => {
  const map = new Map<number, OpwEscalationBrief>();
  if (uids && !uids.length) return map;
  if (!(await opwTableExists(TABLES.OPW_PO_ESCALATIONS))) return map;
  const base = `SELECT e.po_uid, e.note, e.created_at, COALESCE(u.name, u.email) who FROM ${TABLES.OPW_PO_ESCALATIONS} e
    LEFT JOIN ${TABLES.USERS} u ON u.id = e.user_id WHERE e.is_current = 1 AND e.escalated = 1`;
  const add = (rows: Raw[]) => {
    for (const r of rows) map.set(num(r.po_uid), { note: txt(r.note), by: r.who === null || r.who === undefined ? null : txt(r.who), at: r.created_at as Date });
  };
  if (!uids) { add(await AppDataSource.query<Raw[]>(base)); return map; }
  for (let i = 0; i < uids.length; i += OPW_OPEN.IN_CHUNK) {
    const ids = uids.slice(i, i + OPW_OPEN.IN_CHUNK);
    add(await AppDataSource.query<Raw[]>(`${base} AND e.po_uid IN (${placeholders(ids.length)})`, ids));
  }
  return map;
};

/** Rollout step A (2026-12-16): a planner's working / dispatch date in force (null date rows = reset, not returned). */
export interface OpwDateEditRow { date: string; by: string | null; at: string; deadlineAtEdit: string | null }
export const currentDateEdits = async (uids?: number[]): Promise<Map<number, { working?: OpwDateEditRow; dispatch?: OpwDateEditRow }>> => {
  const map = new Map<number, { working?: OpwDateEditRow; dispatch?: OpwDateEditRow }>();
  if (uids && !uids.length) return map;
  if (!(await opwTableExists(TABLES.OPW_PO_DATE_EDITS))) return map;
  const base = `SELECT e.po_uid, e.field, DATE_FORMAT(e.date, '%Y-%m-%d') d, DATE_FORMAT(e.deadline_at_edit, '%Y-%m-%d') dl, e.created_at, COALESCE(u.name, u.email) who
    FROM ${TABLES.OPW_PO_DATE_EDITS} e LEFT JOIN ${TABLES.USERS} u ON u.id = e.user_id WHERE e.is_current = 1 AND e.date IS NOT NULL`;
  const add = (rows: Raw[]) => {
    for (const r of rows) {
      const at = r.created_at instanceof Date ? r.created_at.toISOString() : txt(r.created_at);
      const one: OpwDateEditRow = { date: txt(r.d), by: r.who === null || r.who === undefined ? null : txt(r.who), at, deadlineAtEdit: r.dl === null || r.dl === undefined ? null : txt(r.dl) };
      const cur = map.get(num(r.po_uid)) ?? {};
      if (txt(r.field) === 'working') cur.working = one; else if (txt(r.field) === 'dispatch') cur.dispatch = one;
      map.set(num(r.po_uid), cur);
    }
  };
  if (!uids) { add(await AppDataSource.query<Raw[]>(base)); return map; }
  for (let i = 0; i < uids.length; i += OPW_OPEN.IN_CHUNK) {
    const ids = uids.slice(i, i + OPW_OPEN.IN_CHUNK);
    add(await AppDataSource.query<Raw[]>(`${base} AND e.po_uid IN (${placeholders(ids.length)})`, ids));
  }
  return map;
};
/** An edit counts only while the PO's deadline is the one it was made on (a new appointment = calculated again). */
export const editInForce = (e: OpwDateEditRow | undefined, deadline: string | null) =>
  (e && e.deadlineAtEdit === deadline ? { date: e.date, by: e.by, at: e.at } : null);

