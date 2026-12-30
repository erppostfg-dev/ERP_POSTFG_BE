import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, errorMessage, OPW_ENGINE, OPW_FINAL, OPW_OPEN, OPW_STOCK, TABLES } from '../../constants';
import { appError } from '../../utils/AppError';
import { istToday } from '../intransit/input-store';
import { latestDoneRun, requestEngineRun } from './opw-engine.service';
import { anySkuCancelled, currentFinals, FINAL_COLUMNS, opwFinalBriefOf, opwTableExists, type OpwFinalBrief } from './opw-final-read';
import type { OpwActor } from './opw-masters.service';
import { addDays } from './opw-open-pos';
import { readOpwSettings, reasonsOf } from './opw-settings.service';

/*
 * Open PO Working step 7 (2026-12-07): final actions. The planner's decision per open PO is RECORDED here
 * (opw_final_actions) and nothing else: no write to Uniware, PO Overview or any PO table (user rule). A save names the run
 * the screen showed; a newer run = 409 OPW_RUN_CHANGED (look again). Anything but the recommendation = override: a reason
 * from the settings' list + a remark. A new decision switches the old one off (never deleted). The engine runs again
 * when Cancel short qty comes in or goes out (only that changes its stock split).
 */

type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const msg = errorMessage as (c: string, ...a: unknown[]) => string;
const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',');
const jsonOf = <T>(v: unknown, fallback: T): T => {
  if (v && typeof v === 'object') return v as T;
  if (typeof v !== 'string') return fallback;
  try { return JSON.parse(v) as T; } catch { return fallback; }
};
const O = OPW_ENGINE.OPTION;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UID_RE = /^[1-9]\d{0,9}$/;

interface Option { option: string; feasible: boolean; units: number; loss: number | null; days?: number | null; from?: string[] | null; worth?: boolean }
interface EngineRow { uid: number; poNumber: string; warehouse: string | null; tag: string; recommended: string | null; options: Option[] }
interface Problem { field: string; code: string; message: string }

/** Text of an option as the screen names it (Hold n days, Recall from X ...). */
export const optionText = (option: string | null, days?: number | null, from?: string | null): string | null => {
  if (!option) return null;
  const name = OPW_ENGINE.OPTION_LABEL[option] ?? option;
  if (option === O.HOLD && typeof days === 'number') return days > 0 ? `${name} ${days} day${days === 1 ? '' : 's'}` : "Hold for today's putaway";
  if (option === O.TRANSFER && from) return OPW_FINAL.TEXT.RECALL(from);
  return name;
};
const recommendedOf = (e: EngineRow): Option | undefined => e.options.find((o) => o.option === e.recommended);
const recommendedText = (e: EngineRow): string | null => {
  const o = recommendedOf(e);
  return optionText(e.recommended, o?.days ?? null, o?.from?.[0] ?? null);
};

/** The engine's rows of these POs in a run (with their options). */
export const engineRows = async (runId: number, uids: number[]): Promise<Map<number, EngineRow>> => {
  const map = new Map<number, EngineRow>();
  for (let i = 0; i < uids.length; i += OPW_OPEN.IN_CHUNK) {
    const ids = uids.slice(i, i + OPW_OPEN.IN_CHUNK);
    const rows = await AppDataSource.query<Raw[]>(
      `SELECT po_uid, po_number, facility_code, tag, recommended, JSON_EXTRACT(detail, '$.options') options
         FROM ${TABLES.OPW_ENGINE_POS} WHERE run_id = ? AND po_uid IN (${placeholders(ids.length)})`, [runId, ...ids]);
    for (const r of rows) {
      map.set(num(r.po_uid), {
        uid: num(r.po_uid), poNumber: txt(r.po_number), warehouse: r.facility_code === null ? null : txt(r.facility_code), tag: txt(r.tag),
        recommended: r.recommended === null ? null : txt(r.recommended), options: jsonOf<Option[]>(r.options, []),
      });
    }
  }
  return map;
};

/** A PO the engine has nothing to decide on (done / not a mother warehouse): why, else null. */
export const closedWhy = (e: EngineRow): string | null => {
  if (e.tag === OPW_ENGINE.TAG.DONE) return 'nothing is left to send (done): no action needed';
  if (e.tag === OPW_ENGINE.TAG.NOT_MOTHER) return 'its warehouse is not a mother warehouse: not worked here';
  return null;
};

export interface FinalRow {
  e: EngineRow; runId: number; action: string; actionText: string; loss: number | null; holdUntil: string | null; recallFrom: string | null;
  appointmentDate: string | null; isOverride: boolean; reason: string | null; remark: string | null; source: string;
}
/** Switch off the current decisions of these POs and write the new ones (one transaction). */
export const writeRows = async (m: EntityManager, rows: FinalRow[], by: OpwActor): Promise<void> => {
  const uids = rows.map((r) => r.e.uid);
  for (let i = 0; i < uids.length; i += OPW_OPEN.IN_CHUNK) {
    const ids = uids.slice(i, i + OPW_OPEN.IN_CHUNK);
    await m.query(`UPDATE ${TABLES.OPW_FINAL_ACTIONS} SET is_current = 0 WHERE is_current = 1 AND po_uid IN (${placeholders(ids.length)})`, ids);
  }
  for (let i = 0; i < rows.length; i += OPW_ENGINE.INSERT_CHUNK) {
    const part = rows.slice(i, i + OPW_ENGINE.INSERT_CHUNK);
    await m.query(
      `INSERT INTO ${TABLES.OPW_FINAL_ACTIONS} (po_uid, po_number, facility_code, run_id, recommended, recommended_text, recommended_loss, action, action_text,
         loss_value, hold_until, recall_from, appointment_date, is_override, reason, remark, source, is_current, user_id)
       VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)').join(', ')}`,
      part.flatMap((r) => [
        r.e.uid, r.e.poNumber, r.e.warehouse, r.runId, r.e.recommended, recommendedText(r.e), recommendedOf(r.e)?.loss ?? null, r.action, r.actionText,
        r.loss, r.holdUntil, r.recallFrom, r.appointmentDate, r.isOverride ? 1 : 0, r.reason, r.remark, r.source, by.id,
      ]));
  }
};
/** Cancel short qty or a cancelled SKU came in or went out: the engine's split changes, so it runs again (in the background). */
export const rerunIfSplitMoves = async (rows: FinalRow[], before: Map<number, OpwFinalBrief>) => {
  if (!rows.length) return;
  const moves = rows.some((r) => r.action === O.CANCEL_SHORT || before.get(r.e.uid)?.action === O.CANCEL_SHORT)
    || await anySkuCancelled([...before.values(), ...(await currentFinals(rows.map((r) => r.e.uid))).values()].map((f) => f.id));
  if (moves) requestEngineRun(OPW_ENGINE.TRIGGER.FINAL_ACTION);
};

/** The run the screen showed must still be the newest good one. */
export const checkRun = async (rawRunId: unknown, po: string) => {
  const run = await latestDoneRun();
  if (!run) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, po);
  if (num(rawRunId) !== run.id) throw appError(ERROR_CODES.OPW_RUN_CHANGED, po);
  return run;
};

/**
 * POST /po-working/final-actions { uid, runId, action, days?, from?, date?, reason?, remark? }: one PO's final action.
 * hold: days 0-60 (default the recommended hold's days); transfer: from = another mother warehouse (default the
 * recommended one); appointment_change: date YYYY-MM-DD from today. Not the recommendation = override: reason + remark.
 */
export const takeFinalAction = async (body: unknown, by: OpwActor) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const uidText = txt(b.uid);
  if (!UID_RE.test(uidText)) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'uid', code: ERROR_CODES.FIELD_REQUIRED, message: msg(ERROR_CODES.FIELD_REQUIRED, 'uid') }]);
  const run = await checkRun(b.runId, uidText);
  const e = (await engineRows(run.id, [num(uidText)])).get(num(uidText));
  if (!e) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uidText);
  const closed = closedWhy(e);
  if (closed) throw appError(ERROR_CODES.OPW_FINAL_NOT_ALLOWED, e.poNumber, closed);

  const problems: Problem[] = [];
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...args: unknown[]) =>
    problems.push({ field, code, message: msg(ERROR_CODES[code], ...args) });
  const today = istToday();
  const action = txt(b.action);
  if (!OPW_FINAL.ACTIONS.includes(action)) bad('action', 'FIELD_NOT_ONE_OF', 'action', OPW_FINAL.ACTIONS.join(', '));
  const option = e.options.find((o) => o.option === action);
  const rec = recommendedOf(e);
  let holdUntil: string | null = null, recallFrom: string | null = null, appointmentDate: string | null = null, actionText = OPW_ENGINE.OPTION_LABEL[action] ?? action;

  if (action === O.HOLD) {
    const raw = b.days ?? (e.recommended === O.HOLD ? rec?.days : undefined);
    const days = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
    if (!Number.isInteger(days) || days < OPW_FINAL.HOLD_DAYS.MIN || days > OPW_FINAL.HOLD_DAYS.MAX) bad('days', 'FIELD_NOT_INT_RANGE', 'Hold days', OPW_FINAL.HOLD_DAYS.MIN, OPW_FINAL.HOLD_DAYS.MAX);
    else { holdUntil = addDays(today, days); actionText = OPW_FINAL.TEXT.HOLD(days, holdUntil); }
  } else if (action === O.TRANSFER) {
    const from = txt(b.from).trim() || option?.from?.[0] || '';
    const [m] = from ? await AppDataSource.query<Raw[]>(
      `SELECT code FROM ${TABLES.MASTER_FACILITIES} WHERE code = ? AND intransit_type = ? AND parent_facility_id IS NULL AND is_active = 1`, [from, OPW_STOCK.MOTHER_TYPE]) : [];
    if (!from) bad('from', 'FIELD_REQUIRED', 'Recall from');
    else if (!m || txt(m.code) === e.warehouse) bad('from', 'FIELD_NOT_FOUND', 'Recall from (another mother warehouse)', from);
    else { recallFrom = txt(m.code); actionText = OPW_FINAL.TEXT.RECALL(recallFrom); }
  } else if (action === O.APPOINTMENT) {
    const d = txt(b.date).trim();
    if (!DAY_RE.test(d)) bad('date', 'FIELD_NOT_DAY', 'New appointment date');
    else if (d < today) bad('date', 'FIELD_BAD_FORMAT', 'New appointment date', `today (${today}) or later`);
    else { appointmentDate = d; actionText = OPW_FINAL.TEXT.APPOINTMENT(d); }
  }

  const isOverride = action !== (e.recommended ?? '');
  const reasonRaw = txt(b.reason).trim();
  const remark = txt(b.remark).trim() || null;
  const reasons = reasonsOf((await readOpwSettings()).overrideReasons) ?? [];
  const reason = reasons.find((r) => r.toLowerCase() === reasonRaw.toLowerCase()) ?? null;
  if (isOverride) {
    if (!reasonRaw) bad('reason', 'FIELD_REQUIRED', 'Override reason');
    else if (!reason) bad('reason', 'FIELD_NOT_ONE_OF', 'Override reason', reasons.join(', '));
    if (!remark) bad('remark', 'FIELD_REQUIRED', 'Remark (why not the recommendation)');
  }
  if (remark && remark.length > OPW_FINAL.REMARK_MAX) bad('remark', 'FIELD_TOO_LONG', 'Remark', OPW_FINAL.REMARK_MAX);
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);

  const before = await currentFinals([e.uid]);
  const row: FinalRow = {
    e, runId: run.id, action, actionText, loss: option?.loss ?? null, holdUntil, recallFrom, appointmentDate,
    isOverride, reason: isOverride ? reason : null, remark, source: OPW_FINAL.SOURCE.SINGLE,
  };
  await AppDataSource.transaction((m) => writeRows(m, [row], by));
  await rerunIfSplitMoves([row], before);
  return { final: (await currentFinals([e.uid])).get(e.uid) ?? null };
};

/**
 * POST /po-working/final-actions/accept { runId, uids[] }: the recommendation becomes the final action for each ticked PO
 * (no reason needed). Skipped with why: not in the run, done / not mother, no recommendation, already decided as
 * recommended. -> { saved, skipped: [{ uid, poNumber, why }] }.
 */
export const acceptRecommended = async (body: unknown, by: OpwActor) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const raw = Array.isArray(b.uids) ? b.uids : null;
  const uids = raw ? [...new Set(raw.map((x) => txt(x)).filter((x) => UID_RE.test(x)).map(Number))] : [];
  if (!raw || !uids.length || uids.length !== raw.length || uids.length > OPW_FINAL.BULK_MAX) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'uids', code: ERROR_CODES.FIELD_NOT_ID_LIST, message: msg(ERROR_CODES.FIELD_NOT_ID_LIST, 'uids', OPW_FINAL.BULK_MAX) }]);
  }
  const run = await checkRun(b.runId, `${uids.length} POs`);
  const engine = await engineRows(run.id, uids);
  const before = await currentFinals(uids);
  const today = istToday();
  const rows: FinalRow[] = [];
  const skipped: { uid: number; poNumber: string | null; why: string }[] = [];
  for (const uid of uids) {
    const e = engine.get(uid);
    if (!e) { skipped.push({ uid, poNumber: null, why: OPW_FINAL.SKIP.NOT_IN_RUN }); continue; }
    const closed = closedWhy(e);
    const rec = recommendedOf(e);
    if (closed) { skipped.push({ uid, poNumber: e.poNumber, why: closed }); continue; }
    if (!e.recommended || !rec || !OPW_FINAL.ACTIONS.includes(e.recommended)) { skipped.push({ uid, poNumber: e.poNumber, why: OPW_FINAL.SKIP.NO_RECOMMENDATION }); continue; }
    const cur = before.get(uid);
    if (cur && !cur.isOverride && cur.action === e.recommended && cur.recommended === e.recommended) { skipped.push({ uid, poNumber: e.poNumber, why: OPW_FINAL.SKIP.SAME }); continue; }
    const days = typeof rec.days === 'number' ? rec.days : 0;
    const holdUntil = e.recommended === O.HOLD ? addDays(today, days) : null;
    const recallFrom = e.recommended === O.TRANSFER ? rec.from?.[0] ?? null : null;
    const actionText = e.recommended === O.HOLD ? OPW_FINAL.TEXT.HOLD(days, holdUntil!) : recallFrom ? OPW_FINAL.TEXT.RECALL(recallFrom) : OPW_ENGINE.OPTION_LABEL[e.recommended] ?? e.recommended;
    rows.push({ e, runId: run.id, action: e.recommended, actionText, loss: rec.loss, holdUntil, recallFrom, appointmentDate: null,
      isOverride: false, reason: null, remark: null, source: OPW_FINAL.SOURCE.BULK });
  }
  if (rows.length) await AppDataSource.transaction((m) => writeRows(m, rows, by));
  await rerunIfSplitMoves(rows, before);
  return { saved: rows.length, skipped };
};

/**
 * GET /po-working/final-actions/pos/:uid: the PO's activity log, newest first: every final action (who, when,
 * recommended -> final, override reason, remark) + the engine's recommendation per run when it changed (runs are kept
 * OPW_ENGINE.KEEP_DAYS) + the current final action.
 */
export const finalActionLog = async (rawUid: unknown) => {
  const uid = txt(rawUid);
  if (!UID_RE.test(uid)) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uid);
  const has = await opwTableExists(TABLES.OPW_FINAL_ACTIONS);
  const finals = has ? (await AppDataSource.query<Raw[]>(
    `SELECT ${FINAL_COLUMNS} FROM ${TABLES.OPW_FINAL_ACTIONS} f LEFT JOIN ${TABLES.USERS} u ON u.id = f.user_id
      WHERE f.po_uid = ? ORDER BY f.id DESC LIMIT ${OPW_FINAL.LOG_MAX}`, [uid])).map((r) => ({ ...opwFinalBriefOf(r), isCurrent: !!num(r.is_current), recommendedLoss: r.recommended_loss === null ? null : num(r.recommended_loss) })) : [];
  const recs = await AppDataSource.query<Raw[]>(
    `SELECT e.run_id, r.started_at, r.trigger_source, e.tag, e.recommended, e.loss_value, JSON_EXTRACT(e.detail, '$.options') options
       FROM ${TABLES.OPW_ENGINE_POS} e JOIN ${TABLES.OPW_ENGINE_RUNS} r ON r.id = e.run_id
      WHERE e.po_uid = ? AND r.status = ? ORDER BY e.run_id ASC`, [uid, OPW_ENGINE.STATUS.DONE]);
  // one entry per change of the recommendation (oldest first, then turned newest first)
  const runs: { kind: 'recommendation'; runId: number; at: Date; trigger: string; tag: string; recommended: string | null; text: string | null; loss: number }[] = [];
  let last: string | undefined;
  for (const r of recs) {
    const rec = r.recommended === null ? null : txt(r.recommended);
    const opts = jsonOf<Option[]>(r.options, []);
    const o = opts.find((x) => x.option === rec);
    const text = optionText(rec, o?.days ?? null, o?.from?.[0] ?? null);
    const sig = `${txt(r.tag)}|${text ?? ''}`;
    if (sig === last) continue;
    last = sig;
    runs.push({ kind: 'recommendation', runId: num(r.run_id), at: r.started_at as Date, trigger: txt(r.trigger_source), tag: txt(r.tag), recommended: rec, text, loss: num(r.loss_value) });
  }
  const items = [...finals.map((f) => ({ kind: 'final' as const, ...f })), ...runs]
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  return { uid: num(uid), current: finals.find((f) => f.isCurrent) ?? null, items };
};

/**
 * GET /po-working/final-actions/accuracy?days=30: decisions taken in the window (every record, replaced ones too):
 * accepted (= recommended) vs overridden, overrides by reason, accepted % per recommended action.
 */
export const finalAccuracy = async (q: Record<string, unknown>) => {
  const raw = q.days === undefined || q.days === '' ? OPW_FINAL.ACCURACY_DAYS.DEFAULT : Number(q.days);
  if (!Number.isInteger(raw) || raw < OPW_FINAL.ACCURACY_DAYS.MIN || raw > OPW_FINAL.ACCURACY_DAYS.MAX) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'days', code: ERROR_CODES.FIELD_NOT_INT_RANGE,
      message: msg(ERROR_CODES.FIELD_NOT_INT_RANGE, 'days', OPW_FINAL.ACCURACY_DAYS.MIN, OPW_FINAL.ACCURACY_DAYS.MAX) }]);
  }
  const days = raw;
  const empty = { days, total: 0, accepted: 0, overridden: 0, acceptedPct: null as number | null, byReason: [] as { reason: string; count: number }[],
    byAction: [] as { recommended: string; label: string; total: number; accepted: number; acceptedPct: number | null }[] };
  if (!(await opwTableExists(TABLES.OPW_FINAL_ACTIONS))) return empty;
  const since = addDays(istToday(), -(days - 1));
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT recommended, is_override, reason FROM ${TABLES.OPW_FINAL_ACTIONS} WHERE created_at >= ? AND recommended IS NOT NULL`, [`${since} 00:00:00`]);
  const pct = (a: number, t: number) => (t ? Math.round((a / t) * 1000) / 10 : null);
  const reasons = new Map<string, number>();
  const actions = new Map<string, { total: number; accepted: number }>();
  let accepted = 0;
  for (const r of rows) {
    const over = !!num(r.is_override);
    if (!over) accepted++;
    else reasons.set(txt(r.reason) || '—', (reasons.get(txt(r.reason) || '—') ?? 0) + 1);
    const a = actions.get(txt(r.recommended)) ?? { total: 0, accepted: 0 };
    a.total++; if (!over) a.accepted++;
    actions.set(txt(r.recommended), a);
  }
  return {
    ...empty, total: rows.length, accepted, overridden: rows.length - accepted, acceptedPct: pct(accepted, rows.length),
    byReason: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    byAction: [...actions].map(([recommended, a]) => ({ recommended, label: OPW_ENGINE.OPTION_LABEL[recommended] ?? recommended, total: a.total, accepted: a.accepted, acceptedPct: pct(a.accepted, a.total) }))
      .sort((a, b) => b.total - a.total),
  };
};

