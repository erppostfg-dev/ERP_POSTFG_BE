import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, errorMessage, OPW_ENGINE, OPW_FINAL, OPW_GROUP, OPW_MFG, TABLES } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { appError } from '../../utils/AppError';
import { logError } from '../../utils/classify-error';
import { log } from '../../utils/logger';
import { istToday } from '../intransit/input-store';
import { sendSystemNotices } from '../notices/notices.service';
import { requestEngineRun } from './opw-engine.service';
import { checkRun, closedWhy, engineRows, rerunIfSplitMoves, writeRows, type FinalRow } from './opw-final-actions';
import { currentFinals } from './opw-final-read';
import type { OpwActor } from './opw-masters.service';
import { addDays } from './opw-open-pos';
import { afterPlanningRequest, readPlanningSettings } from './opw-planning';
import { enginePos } from './opw-sku-short';
import { listTransfersWithState, requestTransferDrafts, type TransferActor, transfersDirect } from './opw-transfer-requests';

/*
 * One action for a whole group of partial POs (2026-12-28, PM POSTFG-64 item 7). POST /po-working/group-actions
 * { action, runId, uids, date?, remark?, preview? }; preview = the same answer, nothing written.
 *   planning  one production request per warehouse x SKU for the POs' short units (what the engine finds nowhere), then ONE
 *             planning email / bell. A PO + SKU that already has an open request is left out, so it is never asked twice.
 *   transfer  the suggested transfers that serve these POs -> D2C drafts / approvals (opw-transfer-requests.ts, whole rows)
 *   copt      final action 'Appointment change to <date>' on each PO + a bell to the COPT team
 *   partial   final action 'Cancel short qty' on each PO: only what is on the shelf goes (none on the shelf = left out)
 *   hold      final action 'Hold' on each PO for the days its own hold option says (2026-12-29); no feasible hold = left out
 * Final actions are a record only (never Uniware / PO tables), like the single ones.
 */

type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const msg = errorMessage as (c: string, ...a: unknown[]) => string;
const jsonList = (v: unknown): number[] => {
  try { const x: unknown = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(x) ? x.map(num) : []; } catch { return []; }
};
const G = OPW_GROUP.ACTION;
const O = OPW_ENGINE.OPTION;
const LOCK = 'opw-group-planning';

export interface GroupSkip { uid: number; poNumber: string | null; why: string }
export interface GroupAnswer {
  action: string; preview: boolean;
  /** POs the action is for. */
  pos: number; units: number; skipped: GroupSkip[];
  /** planning: requests (warehouse x SKU); transfer: rows; else 0. */
  rows: number;
  /** planning: units already asked for are left out. */
  already: number;
  /** transfer: the free suggestions, one per route x SKU. */
  transfers: { from: string; to: string; sameCity: boolean; sku: string; productName: string | null; qty: number; pos: number; saves: number }[];
  /** transfer: drafts at once (Planning / an approver) or a request on Approvals. */
  direct: boolean;
  /** hold: the latest day a PO is held to. */
  holdTo: string | null;
  /** partial: units cancelled and their value; hold: loss = what is lost even after waiting. */
  cancelUnits: number; loss: number;
  lanes: { from: string; to: string; sameCity: boolean; units: number }[];
  results: Awaited<ReturnType<typeof requestTransferDrafts>>['results'];
  /** planning: does the email go now? */
  emails: boolean;
}

const planningPlan = async (runId: number, uids: Set<number>, today: string) => {
  const putaway = new Map((await AppDataSource.query<Raw[]>(
    `SELECT f.code c, w.putaway_days p FROM ${TABLES.OPW_WAREHOUSES} w JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = w.facility_id WHERE w.is_active = 1`)).map((r) => [txt(r.c), num(r.p)]));
  const key = (w: string, sku: string) => `${w}\u0001${sku.toLowerCase()}`;
  const asked = new Map<string, Set<number>>();
  for (const r of await AppDataSource.query<Raw[]>(`SELECT facility_code w, sku_code s, po_uids p FROM ${TABLES.OPW_MFG_REQUESTS} WHERE status = ?`, [OPW_MFG.STATUS.REQUESTED])) {
    const k = key(txt(r.w), txt(r.s));
    asked.set(k, new Set([...(asked.get(k) ?? []), ...jsonList(r.p)]));
  }
  const want = new Map<string, { warehouse: string; sku: string; qty: number; neededBy: string; uids: number[] }>();
  const withShort = new Set<number>();
  let already = 0;
  for (const p of await enginePos(runId)) {
    if (!uids.has(p.uid)) continue;
    const last = p.lastDispatch ? addDays(p.lastDispatch, -(putaway.get(p.warehouse) ?? 0)) : today;
    const neededBy = last > today ? last : today;
    for (const l of p.lines) {
      if (l.short <= 0) continue;
      const k = key(p.warehouse, l.sku);
      if (asked.get(k)?.has(p.uid)) { already += l.short; continue; }
      withShort.add(p.uid);
      const w = want.get(k) ?? { warehouse: p.warehouse, sku: l.sku, qty: 0, neededBy, uids: [] };
      w.qty += l.short;
      if (!w.uids.includes(p.uid)) w.uids.push(p.uid);
      if (neededBy < w.neededBy) w.neededBy = neededBy;
      want.set(k, w);
    }
  }
  return { rows: [...want.values()], withShort, already };
};

const tellCopt = async (poNumbers: string[], date: string, by: OpwActor) => {
  const people = (await AppDataSource.query<Raw[]>(`SELECT id FROM ${TABLES.USERS} WHERE po_team = 'copt' AND status = 'active'`)).map((r) => num(r.id)).filter((id) => id !== by.id);
  if (people.length) await sendSystemNotices(people, OPW_GROUP.TEXT.COPT(poNumbers, date), OPW_GROUP.LINK);
};

export const groupAction = async (body: unknown, by: TransferActor): Promise<GroupAnswer> => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Raw;
  const action = txt(b.action), preview = b.preview === true, date = txt(b.date).trim(), remark = txt(b.remark).trim() || null;
  const raw = Array.isArray(b.uids) ? b.uids.map(txt) : [];
  const uids = [...new Set(raw.filter((x) => /^[1-9]\d{0,9}$/.test(x)).map(Number))];
  const today = istToday();
  const problems: { field: string; code: string; message: string }[] = [];
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...a: unknown[]) => problems.push({ field, code, message: msg(ERROR_CODES[code], ...a) });
  if (!(Object.values(G) as string[]).includes(action)) bad('action', 'FIELD_NOT_ONE_OF', 'action', Object.values(G).join(', '));
  if (!uids.length || uids.length !== raw.length || uids.length > OPW_FINAL.BULK_MAX) bad('uids', 'FIELD_NOT_ID_LIST', 'uids', OPW_FINAL.BULK_MAX);
  if (remark && remark.length > OPW_MFG.NOTE_MAX) bad('remark', 'FIELD_TOO_LONG', 'Remark', OPW_MFG.NOTE_MAX);
  if (action === G.COPT && !preview) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) bad('date', 'FIELD_NOT_DAY', 'New appointment date');
    else if (date < today) bad('date', 'FIELD_BAD_FORMAT', 'New appointment date', `today (${today}) or later`);
  }
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);

  const run = await checkRun(b.runId, `${uids.length} POs`);
  const engine = await engineRows(run.id, uids);
  const out: GroupAnswer = { action, preview, pos: 0, units: 0, skipped: [], rows: 0, already: 0, cancelUnits: 0, loss: 0, transfers: [], direct: transfersDirect(by.roles), holdTo: null, lanes: [], results: [], emails: false };
  const live: number[] = [];
  for (const uid of uids) {
    const e = engine.get(uid);
    const why = e ? closedWhy(e) : OPW_FINAL.SKIP.NOT_IN_RUN;
    if (why) out.skipped.push({ uid, poNumber: e?.poNumber ?? null, why }); else live.push(uid);
  }
  const skip = (uid: number, why: string) => out.skipped.push({ uid, poNumber: engine.get(uid)?.poNumber ?? null, why });

  if (action === G.PLANNING) {
    const settings = await readPlanningSettings();
    out.emails = settings.emails && settings.to.length > 0;
    const fill = (p: Awaited<ReturnType<typeof planningPlan>>) => {
      out.rows = p.rows.length; out.pos = p.withShort.size; out.already = p.already; out.units = p.rows.reduce((a, r) => a + r.qty, 0);
      for (const uid of live) if (!p.withShort.has(uid)) skip(uid, OPW_GROUP.SKIP.NOTHING_TO_ASK);
    };
    if (preview) { fill(await planningPlan(run.id, new Set(live), today)); return out; }
    const qr = AppDataSource.createQueryRunner(); // the lock belongs to one connection: two people never ask for the same units
    let ids: number[] = [];
    try {
      const [l] = await qr.query(`SELECT GET_LOCK('${LOCK}', 10) ok`) as Raw[];
      if (num(l?.ok) !== 1) throw appError(ERROR_CODES.OPW_ENGINE_BUSY);
      const plan = await planningPlan(run.id, new Set(live), today);
      fill(plan);
      if (plan.rows.length) {
        await qr.startTransaction();
        try {
          for (const r of plan.rows) {
            const ins = await qr.query(
              `INSERT INTO ${TABLES.OPW_MFG_REQUESTS} (facility_code, sku_code, qty, needed_by, po_uids, note, status, user_id) VALUES (?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?)`,
              [r.warehouse, r.sku, r.qty, r.neededBy, JSON.stringify(r.uids), remark, OPW_MFG.STATUS.REQUESTED, by.id]) as { insertId: number };
            ids.push(Number(ins.insertId));
          }
          await qr.commitTransaction();
        } catch (e) { await qr.rollbackTransaction(); ids = []; throw e; }
      }
    } finally {
      await qr.query(`SELECT RELEASE_LOCK('${LOCK}')`).catch(() => undefined);
      await qr.release();
    }
    if (ids.length) { requestEngineRun(OPW_ENGINE.TRIGGER.MFG_REQUEST); await afterPlanningRequest(ids, by); }
  } else if (action === G.TRANSFER) {
    const wanted = new Set(live);
    const list = await listTransfersWithState();
    const rows = list.rows.filter((r) => r.pos.some((p) => wanted.has(p.uid)));
    const free = rows.filter((r) => r.status === 'suggested');
    const served = new Set(free.flatMap((r) => r.pos.map((p) => p.uid)).filter((u) => wanted.has(u)));
    out.rows = free.length; out.already = rows.length - free.length; out.units = free.reduce((a, r) => a + r.qty, 0); out.pos = served.size;
    for (const uid of live) if (!served.has(uid)) skip(uid, OPW_GROUP.SKIP.NO_TRANSFER);
    const lanes = new Map<string, GroupAnswer['lanes'][number]>();
    for (const r of free) {
      const k = `${r.from}\u0001${r.to}`;
      const x = lanes.get(k) ?? { from: r.from, to: r.to, sameCity: r.sameCity, units: 0 };
      x.units += r.qty; lanes.set(k, x);
    }
    out.lanes = [...lanes.values()];
    out.transfers = free.map((r) => ({ from: r.from, to: r.to, sameCity: r.sameCity, sku: r.sku, productName: r.productName, qty: r.qty, pos: r.poCount, saves: r.valueSaved }));
    if (!preview && free.length) out.results = (await requestTransferDrafts({ runId: run.id, items: free.map(({ from, to, sku }) => ({ from, to, sku })) }, by)).results;
  } else {
    const option = action === G.COPT ? O.APPOINTMENT : action === G.HOLD ? O.HOLD : O.CANCEL_SHORT;
    const before = await currentFinals(live);
    const lines = new Map((await enginePos(run.id)).map((p) => [p.uid, p.lines]));
    const rows: FinalRow[] = [];
    for (const uid of live) {
      const e = engine.get(uid)!, cur = before.get(uid);
      const own = lines.get(uid) ?? [];
      const now = own.reduce((a, l) => a + l.now, 0), left = own.reduce((a, l) => a + Math.max(0, l.remaining - l.now), 0);
      if (action === G.PARTIAL && now <= 0) { skip(uid, OPW_GROUP.SKIP.NOTHING_ON_SHELF); continue; }
      const hold = action === G.HOLD ? e.options.find((o) => o.option === O.HOLD && o.feasible && typeof o.days === 'number') : undefined;
      if (action === G.HOLD && !hold) { skip(uid, OPW_GROUP.SKIP.NO_HOLD); continue; }
      if (hold?.worth === false) { skip(uid, OPW_GROUP.SKIP.HOLD_SMALL); continue; }
      const days = hold?.days ?? 0, holdUntil = hold ? addDays(today, days) : null;
      if (cur?.action === option && (action === G.PARTIAL || (action === G.HOLD ? cur.holdUntil === holdUntil : cur.appointmentDate === date))) { skip(uid, OPW_GROUP.SKIP.SAME); continue; }
      const isOverride = e.recommended !== option;
      const loss = e.options.find((o) => o.option === option)?.loss ?? null;
      out.units += action === G.HOLD ? own.reduce((a, l) => a + l.coming.reduce((s, c) => s + c.qty, 0), 0) : now;
      if (holdUntil) { out.loss += loss ?? 0; if (!out.holdTo || holdUntil > out.holdTo) out.holdTo = holdUntil; }
      if (action === G.PARTIAL) { out.cancelUnits += left; out.loss += loss ?? own.reduce((a, l) => a + Math.max(0, l.remaining - l.now) * l.unitPrice, 0); }
      rows.push({
        e, runId: run.id, action: option, actionText: action === G.COPT ? OPW_FINAL.TEXT.APPOINTMENT(date) : holdUntil ? OPW_FINAL.TEXT.HOLD(days, holdUntil) : OPW_ENGINE.OPTION_LABEL[option] ?? option, loss, holdUntil, recallFrom: null,
        appointmentDate: action === G.COPT ? date : null, isOverride, reason: isOverride ? OPW_GROUP.REASON : null, remark, source: OPW_FINAL.SOURCE.BULK,
      });
    }
    out.pos = rows.length;
    if (!preview && rows.length) {
      await AppDataSource.transaction((m) => writeRows(m, rows, by));
      await rerunIfSplitMoves(rows, before);
      // the decisions are saved: a bell that fails never undoes them
      if (action === G.COPT) await tellCopt(rows.map((r) => r.e.poNumber), date, by).catch((err) => logError(LOG_SOURCE.APP, '[po-working] COPT bell for a group action failed (the actions are saved)', err));
    }
  }
  if (!preview) log.info(LOG_SOURCE.API, `[po-working] group action ${action} by ${by.email}: ${out.pos} PO(s), ${out.rows} row(s), ${out.skipped.length} left out`);
  return out;
};
