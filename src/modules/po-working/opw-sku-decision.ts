import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, errorMessage, OPW_COVER, OPW_ENGINE, OPW_FINAL, OPW_GROUP, OPW_SKU_DECISION, TABLES } from '../../constants';
import { appError } from '../../utils/AppError';
import { istToday } from '../intransit/input-store';
import { coverOf } from './opw-channel-cover';
import { latestDoneRun } from './opw-engine.service';
import { checkRun, closedWhy, engineRows, rerunIfSplitMoves, writeRows, type FinalRow } from './opw-final-actions';
import { currentFinals, opwTableExists } from './opw-final-read';
import type { OpwActor } from './opw-masters.service';
import { daysBetween } from './opw-open-pos';
import { readOpwSettings, reasonsOf } from './opw-settings.service';
import { enginePos, skuNames } from './opw-sku-short';

/*
 * Decide per SKU (2026-12-30, PM design P2 + the SKU view's actions). For every SKU still to send: ship what is there and
 * cancel the rest / wait for the stock coming / wait for a transfer / cancel the SKU. RULE (user 2026-12-30): a PO goes to
 * the channel ONCE, with what we can send, and is closed. There is no split: an SKU that waits holds the whole PO. The PO's
 * final action follows from its SKUs and is saved as any other final action (a record only: never Uniware / PO tables);
 * what was chosen per SKU goes to opw_final_action_skus.
 */

type Raw = Record<string, unknown>;
type Choice = (typeof OPW_SKU_DECISION.CHOICES)[number];
type Line = Awaited<ReturnType<typeof enginePos>>[number]['lines'][number];
const C = OPW_SKU_DECISION.CHOICE;
const O = OPW_ENGINE.OPTION;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const msg = errorMessage as (c: string, ...a: unknown[]) => string;
const sumQ = (xs: { qty: number }[]) => xs.reduce((a, x) => a + x.qty, 0);
const r2 = (n: number) => Math.round(n * 100) / 100;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface SkuChoice { choice: Choice; send: number; cancel: number; loss: number; until: string | null; from: string | null }
export interface SkuPlan { sku: string; required: number; now: number; unitPrice: number; options: SkuChoice[]; recommended: Choice }

/** What can be done with one SKU of a PO and what each choice sends / loses (pure). `recommended` follows the PO's own action. */
export const planSku = (l: Pick<Line, 'sku' | 'remaining' | 'now' | 'unitPrice' | 'coming' | 'transfers' | 'cancelChosen'>, poAction: string | null, recallCost: number): SkuPlan => {
  const now = Math.min(l.now, l.remaining), coming = sumQ(l.coming), moved = sumQ(l.transfers);
  const until = l.coming.map((c) => c.day).sort().at(-1) ?? null;
  const one = (choice: Choice, sendRaw: number, extra: Partial<SkuChoice> = {}): SkuChoice => {
    const send = Math.min(l.remaining, sendRaw), cancel = l.remaining - send;
    return { choice, send, cancel, loss: r2(cancel * l.unitPrice), until: null, from: null, ...extra };
  };
  const options = [one(C.SHIP, now)];
  if (coming > 0 && now < l.remaining) options.push(one(C.HOLD, now + coming, { until }));
  if (moved > 0) {
    const t = one(C.TRANSFER, now + coming + moved, { until, from: l.transfers[0].from });
    options.push({ ...t, loss: r2(t.loss + moved * recallCost) });
  }
  // an SKU cancelled earlier gets no stock any more: the choice stays on the list, so it is shown (and can be undone)
  if (now > 0 || l.cancelChosen) options.push(one(C.CANCEL, 0));
  const has = (c: Choice) => options.some((o) => o.choice === c);
  const recommended = poAction === O.TRANSFER && has(C.TRANSFER) ? C.TRANSFER : (poAction === O.TRANSFER || poAction === O.HOLD) && has(C.HOLD) ? C.HOLD : C.SHIP;
  return { sku: l.sku, required: l.remaining, now, unitPrice: l.unitPrice, options, recommended };
};

/** The PO's one final action from its SKUs' choices (pure): a transfer or a wait holds the whole PO. */
export const poActionOf = (picked: SkuChoice[], today: string) => {
  const send = picked.reduce((a, p) => a + p.send, 0), cancel = picked.reduce((a, p) => a + p.cancel, 0), loss = r2(picked.reduce((a, p) => a + p.loss, 0));
  const until = picked.map((p) => p.until).filter((d): d is string => !!d).sort().at(-1) ?? null;
  const from = picked.find((p) => p.choice === C.TRANSFER)?.from ?? null;
  const holdUntil = picked.some((p) => p.choice === C.HOLD) || (from && until) ? (until && until > today ? until : today) : null;
  const action = from ? O.TRANSFER : holdUntil ? O.HOLD : cancel > 0 ? O.CANCEL_SHORT : O.ALLOCATE;
  const actionText = from ? OPW_FINAL.TEXT.RECALL(from) : holdUntil ? OPW_FINAL.TEXT.HOLD(daysBetween(today, holdUntil), holdUntil) : OPW_ENGINE.OPTION_LABEL[action] ?? action;
  return { action, actionText, send, cancel, loss, holdUntil, recallFrom: from };
};

interface PoPlan { uid: number; channel: string | null; warehouse: string; skus: SkuPlan[] }
/** Every live PO of the run with its SKUs' choices. */
const plansOf = async (runId: number, uids: number[]) => {
  const engine = await engineRows(runId, uids);
  const recallCost = (await readOpwSettings()).recallCostPerUnit;
  const plans = new Map<number, PoPlan>();
  for (const p of await enginePos(runId, undefined, uids)) {
    const action = engine.get(p.uid)?.recommended ?? null;
    plans.set(p.uid, { uid: p.uid, channel: p.channel, warehouse: p.warehouse, skus: p.lines.filter((l) => l.remaining > 0).map((l) => planSku(l, action, recallCost)) });
  }
  return { engine, plans };
};

/** What is saved per SKU under these POs' current final actions. */
const savedChoices = async (uids: number[]): Promise<Map<number, Map<string, Choice>>> => {
  const out = new Map<number, Map<string, Choice>>();
  if (!uids.length || !(await opwTableExists(TABLES.OPW_FINAL_ACTION_SKUS))) return out;
  for (const r of await AppDataSource.query<Raw[]>(
    `SELECT f.po_uid u, s.sku_code k, s.choice c FROM ${TABLES.OPW_FINAL_ACTIONS} f JOIN ${TABLES.OPW_FINAL_ACTION_SKUS} s ON s.final_id = f.id
      WHERE f.is_current = 1 AND f.po_uid IN (${uids.map(() => '?').join(',')})`, uids)) {
    const m = out.get(num(r.u)) ?? new Map<string, Choice>();
    m.set(txt(r.k), txt(r.c) as Choice); out.set(num(r.u), m);
  }
  return out;
};

/** A saved choice counts only while the newest run still offers it. */
const pick = (s: SkuPlan, choice: Choice | undefined): SkuChoice => s.options.find((o) => o.choice === choice) ?? s.options.find((o) => o.choice === s.recommended)!;

/** GET /po-working/sku-decisions/pos/:uid: the PO's SKUs with every choice, what is saved, and the days left at the channel. */
export const skuDecisionOf = async (rawUid: unknown) => {
  const uidText = txt(rawUid);
  const run = /^[1-9]\d{0,9}$/.test(uidText) ? await latestDoneRun() : undefined;
  if (!run) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uidText);
  const uid = num(uidText);
  const { engine, plans } = await plansOf(run.id, [uid]);
  if (!engine.has(uid)) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uidText);
  const plan = plans.get(uid);
  const base = { runId: run.id, uid, recommended: engine.get(uid)!.recommended, coverDays: OPW_COVER.DAYS };
  if (!plan) return { ...base, skus: [] };
  const codes = plan.skus.map((s) => s.sku);
  const [names, cover, saved] = await Promise.all([skuNames(num(run.load_id), codes), coverOf(plan.channel, codes), savedChoices([uid])]);
  return { ...base, skus: plan.skus.map((s) => ({ ...s, name: names.get(s.sku) ?? '', cover: cover.get(s.sku) ?? null, saved: saved.get(uid)?.get(s.sku) ?? null })) };
};

interface Decided { row: FinalRow; picked: { sku: string; c: SkuChoice }[] }
const save = async (list: Decided[], by: OpwActor) => {
  const uids = list.map((d) => d.row.e.uid);
  const before = await currentFinals(uids);
  await AppDataSource.transaction(async (m) => {
    await writeRows(m, list.map((d) => d.row), by);
    const ids = new Map((await m.query<Raw[]>(`SELECT id, po_uid FROM ${TABLES.OPW_FINAL_ACTIONS} WHERE is_current = 1 AND po_uid IN (${uids.map(() => '?').join(',')})`, uids)).map((r) => [num(r.po_uid), num(r.id)]));
    const rows = list.flatMap((d) => d.picked.map(({ sku, c }) => [ids.get(d.row.e.uid), sku, c.choice, c.send, c.cancel, c.until, c.from, c.loss]));
    for (let i = 0; i < rows.length; i += OPW_ENGINE.INSERT_CHUNK) {
      const part = rows.slice(i, i + OPW_ENGINE.INSERT_CHUNK);
      await m.query(`INSERT INTO ${TABLES.OPW_FINAL_ACTION_SKUS} (final_id, sku_code, choice, send_qty, cancel_qty, until_day, from_code, loss_value)
        VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`, part.flat());
    }
  });
  await rerunIfSplitMoves(list.map((d) => d.row), before);
};
const needTable = async (po: string) => {
  if (!(await opwTableExists(TABLES.OPW_FINAL_ACTION_SKUS))) throw appError(ERROR_CODES.OPW_FINAL_NOT_ALLOWED, po, OPW_SKU_DECISION.NO_TABLE);
};

/**
 * POST /po-working/sku-decisions { uid, runId, skus: [{ sku, choice }], reason?, remark? }: one PO. An SKU not named keeps the
 * recommended choice. Any SKU not as recommended = override: reason from the settings' list + remark.
 */
export const decideSkus = async (body: unknown, by: OpwActor) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Raw;
  const uidText = txt(b.uid), uid = num(uidText);
  const problems: { field: string; code: string; message: string }[] = [];
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...a: unknown[]) => problems.push({ field, code, message: msg(ERROR_CODES[code], ...a) });
  if (!/^[1-9]\d{0,9}$/.test(uidText)) bad('uid', 'FIELD_REQUIRED', 'uid');
  if (!Array.isArray(b.skus)) bad('skus', 'FIELD_REQUIRED', 'skus');
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  const run = await checkRun(b.runId, uidText);
  const { engine, plans } = await plansOf(run.id, [uid]);
  const e = engine.get(uid), plan = plans.get(uid);
  if (!e) throw appError(ERROR_CODES.OPW_ENGINE_PO_NOT_FOUND, uidText);
  const closed = closedWhy(e) ?? (plan?.skus.length ? null : OPW_SKU_DECISION.NOTHING_LEFT);
  if (closed) throw appError(ERROR_CODES.OPW_FINAL_NOT_ALLOWED, e.poNumber, closed);

  const asked = new Map<string, string>();
  for (const x of b.skus as Raw[]) asked.set(txt(x?.sku), txt(x?.choice));
  for (const [sku, choice] of asked) {
    const s = plan!.skus.find((x) => x.sku === sku);
    if (!s) bad('skus', 'FIELD_NOT_FOUND', 'SKU of this PO', sku);
    else if (!s.options.some((o) => o.choice === choice)) bad('skus', 'FIELD_NOT_ONE_OF', sku, s.options.map((o) => o.choice).join(', '));
  }
  const picked = plan!.skus.map((s) => ({ sku: s.sku, c: pick(s, asked.get(s.sku) as Choice | undefined) }));
  const po = poActionOf(picked.map((p) => p.c), istToday());
  const isOverride = po.action !== e.recommended || picked.some((p, i) => p.c.choice !== plan!.skus[i].recommended);
  const remark = txt(b.remark).trim() || null, reasonRaw = txt(b.reason).trim();
  const reasons = reasonsOf((await readOpwSettings()).overrideReasons) ?? [];
  const reason = reasons.find((r) => same(r, reasonRaw)) ?? null;
  if (isOverride) {
    if (!reasonRaw) bad('reason', 'FIELD_REQUIRED', 'Override reason');
    else if (!reason) bad('reason', 'FIELD_NOT_ONE_OF', 'Override reason', reasons.join(', '));
    if (!remark) bad('remark', 'FIELD_REQUIRED', 'Remark (why not the recommendation)');
  }
  if (remark && remark.length > OPW_FINAL.REMARK_MAX) bad('remark', 'FIELD_TOO_LONG', 'Remark', OPW_FINAL.REMARK_MAX);
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  if (po.send <= 0) throw appError(ERROR_CODES.OPW_FINAL_NOT_ALLOWED, e.poNumber, OPW_SKU_DECISION.SENDS_NOTHING);
  await needTable(e.poNumber);
  await save([{ picked, row: { e, runId: run.id, action: po.action, actionText: po.actionText, loss: po.loss, holdUntil: po.holdUntil, recallFrom: po.recallFrom,
    appointmentDate: null, isOverride, reason: isOverride ? reason : null, remark, source: OPW_FINAL.SOURCE.SINGLE } }], by);
  return { final: (await currentFinals([uid])).get(uid) ?? null };
};

/**
 * POST /po-working/sku-decisions/sku { runId, sku, choice, uids[], remark?, preview? }: one choice for an SKU on all these POs.
 * The POs' other SKUs keep what is saved, else the recommendation. preview = the same answer, nothing written.
 */
export const decideOneSku = async (body: unknown, by: OpwActor) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Raw;
  const sku = txt(b.sku).trim(), choice = txt(b.choice) as Choice, preview = b.preview === true, remark = txt(b.remark).trim() || null;
  const raw = Array.isArray(b.uids) ? b.uids.map(txt) : [];
  const uids = [...new Set(raw.filter((x) => /^[1-9]\d{0,9}$/.test(x)).map(Number))];
  const problems: { field: string; code: string; message: string }[] = [];
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...a: unknown[]) => problems.push({ field, code, message: msg(ERROR_CODES[code], ...a) });
  if (!sku) bad('sku', 'FIELD_REQUIRED', 'SKU');
  if (!OPW_SKU_DECISION.CHOICES.includes(choice)) bad('choice', 'FIELD_NOT_ONE_OF', 'choice', OPW_SKU_DECISION.CHOICES.join(', '));
  if (!uids.length || uids.length !== raw.length || uids.length > OPW_FINAL.BULK_MAX) bad('uids', 'FIELD_NOT_ID_LIST', 'uids', OPW_FINAL.BULK_MAX);
  if (remark && remark.length > OPW_FINAL.REMARK_MAX) bad('remark', 'FIELD_TOO_LONG', 'Remark', OPW_FINAL.REMARK_MAX);
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);

  const run = await checkRun(b.runId, `${uids.length} POs`);
  const [{ engine, plans }, saved] = [await plansOf(run.id, uids), await savedChoices(uids)];
  const today = istToday();
  const out = { sku, choice, preview, pos: 0, send: 0, cancel: 0, loss: 0, until: null as string | null, skipped: [] as { uid: number; poNumber: string | null; why: string }[] };
  const list: Decided[] = [];
  for (const uid of uids) {
    const e = engine.get(uid), plan = plans.get(uid);
    const skip = (why: string) => { out.skipped.push({ uid, poNumber: e?.poNumber ?? null, why }); };
    const why = e ? closedWhy(e) : OPW_FINAL.SKIP.NOT_IN_RUN;
    if (!e || why) { skip(why ?? OPW_FINAL.SKIP.NOT_IN_RUN); continue; }
    const mine = plan?.skus.find((s) => s.sku === sku), opt = mine?.options.find((o) => o.choice === choice);
    if (!mine || !opt) { skip(mine ? OPW_SKU_DECISION.NOT_POSSIBLE : OPW_SKU_DECISION.NO_SKU); continue; }
    const picked = plan!.skus.map((s) => ({ sku: s.sku, c: s.sku === sku ? opt : pick(s, saved.get(uid)?.get(s.sku)) }));
    const po = poActionOf(picked.map((p) => p.c), today);
    if (po.send <= 0) { skip(OPW_SKU_DECISION.SENDS_NOTHING); continue; }
    const isOverride = po.action !== e.recommended || picked.some((p, i) => p.c.choice !== plan!.skus[i].recommended);
    out.pos++; out.send += opt.send; out.cancel += opt.cancel; out.loss = r2(out.loss + opt.loss);
    if (opt.until && (!out.until || opt.until > out.until)) out.until = opt.until;
    list.push({ picked, row: { e, runId: run.id, action: po.action, actionText: po.actionText, loss: po.loss, holdUntil: po.holdUntil, recallFrom: po.recallFrom,
      appointmentDate: null, isOverride, reason: isOverride ? OPW_GROUP.REASON : null, remark, source: OPW_FINAL.SOURCE.BULK } });
  }
  if (!preview && list.length) { await needTable(`${list.length} POs`); await save(list, by); }
  return out;
};
