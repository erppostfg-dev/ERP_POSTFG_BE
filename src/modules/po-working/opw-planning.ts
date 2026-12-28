import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { ERROR_CODES, errorMessage, NOTICES, OPW_ENGINE, OPW_MFG, OPW_PLANNING, TABLES, USER_STATUS } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { AppState, Role, User, UserRole } from '../../entities';
import { appError } from '../../utils/AppError';
import { logError } from '../../utils/classify-error';
import { log } from '../../utils/logger';
import { istToday } from '../intransit/input-store';
import { sendMail } from '../mail/mailer.service';
import { sendSystemNotices } from '../notices/notices.service';
import { requestEngineRun } from './opw-engine.service';
import type { OpwActor } from './opw-masters.service';

/*
 * Open PO Working: requests to the PLANNING TEAM (rollout item 7, 2026-12-17, user: "send a mail to the planning team
 * with all the SKUs and by when we need them ... they open a link to POST_FG and add there ... notifications by role").
 *   - A planner ticks short POs in the SKU short drawer -> 'Ask planning' -> one opw_mfg_requests row (warehouse x SKU,
 *     qty, needed by). The engine counts it as stock coming on needed-by (unchanged).
 *   - Email (Users & Roles > Settings > Open PO Working, one app_state row): To / CC, subject + body with {placeholders}
 *     (prefilled, editable); mode 'each' = one email per request at once, 'summary' = every request not yet mailed in
 *     one email at the chosen IST times; 'Send now' (any editor of the page) sends the waiting ones at once. Lines =
 *     SKU, qty, needed by. A mail problem never fails the request (logged; the row stays 'not mailed' for the next try).
 *   - Bell: planningRoles hear when requests go to planning (or at once when emails are off); when planning answers,
 *     the requester + replyRoles hear it (never the person who acted).
 *   - Answer (POST /mfg-requests/:id/reply, editors of the page = give the planning people a role with Edit on Open PO
 *     Working): planned (date + qty: the engine counts these instead) or cannot (not counted: short again).
 * Our own table + app_state only: never PreFG, PO tables or Uniware.
 */

type Raw = Record<string, unknown>;
type Settings = { emails: boolean; to: string[]; cc: string[]; subject: string; body: string; mode: 'each' | 'summary'; times: string[]; planningRoles: string[]; replyRoles: string[] };
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const msg = errorMessage as (c: string, ...a: unknown[]) => string;
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[1-9]\d{0,9}$/;
const IST_OFFSET_MS = 330 * 60_000;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
const pageLink = () => `${env.auth.redirectUrl.replace(/\/$/, '')}${OPW_PLANNING.LINK}`;

// ---- settings --------------------------------------------------------------------------------------------------------

export const readPlanningSettings = async (): Promise<Settings> => {
  const row = await AppDataSource.getRepository(AppState).findOneBy({ key: OPW_PLANNING.SETTINGS_KEY });
  const d = OPW_PLANNING.DEFAULTS;
  return { ...d, to: [...d.to], cc: [...d.cc], times: [...d.times], planningRoles: [...d.planningRoles], replyRoles: [...d.replyRoles], ...((row?.value ?? {}) as Partial<Settings>) };
};

/** GET /po-working/planning/settings: the settings + the placeholders + how many requests wait for the next email. */
export const planningSettings = async () => {
  const s = await readPlanningSettings();
  return { settings: s, defaults: OPW_PLANNING.DEFAULTS, placeholders: OPW_PLANNING.PLACEHOLDERS, waiting: (await waitingRows()).length };
};

const cleanList = (v: unknown, field: string, bad: (f: string, m: string) => void): string[] | undefined => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) { bad(field, `${field}: a list of email addresses`); return undefined; }
  const list = [...new Set(v.map((x) => txt(x).trim().toLowerCase()).filter(Boolean))];
  const wrong = list.filter((x) => !EMAIL_RE.test(x));
  if (wrong.length) bad(field, `${field}: not an email address: ${wrong.slice(0, 3).join(', ')}`);
  else if (list.length > OPW_PLANNING.MAX_ADDRESSES) bad(field, `${field}: at most ${OPW_PLANNING.MAX_ADDRESSES} addresses`);
  return list;
};

/** PUT /po-working/planning/settings (admin / developer): any of the fields; returns the settings now. */
export const savePlanningSettings = async (body: unknown, by: OpwActor) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const problems: { field: string; code: string; message: string }[] = [];
  const bad = (field: string, message: string) => problems.push({ field, code: ERROR_CODES.VALIDATION_FAILED, message });
  const next = await readPlanningSettings();
  if (b.emails !== undefined) { if (typeof b.emails === 'boolean') next.emails = b.emails; else bad('emails', 'emails: true or false'); }
  const to = cleanList(b.to, 'to', bad); if (to) next.to = to;
  const cc = cleanList(b.cc, 'cc', bad); if (cc) next.cc = cc;
  if (b.subject !== undefined) {
    const v = txt(b.subject).trim();
    if (!v || v.length > OPW_PLANNING.SUBJECT_MAX) bad('subject', `subject: 1 to ${OPW_PLANNING.SUBJECT_MAX} characters`); else next.subject = v;
  }
  if (b.body !== undefined) {
    const v = txt(b.body).replace(/\r\n/g, '\n').trim();
    if (!v || v.length > OPW_PLANNING.BODY_MAX) bad('body', `body: 1 to ${OPW_PLANNING.BODY_MAX} characters`);
    else if (!v.includes('{list}')) bad('body', 'body: keep {list} (where the SKUs go)');
    else next.body = v;
  }
  if (b.mode !== undefined) {
    if (b.mode === OPW_PLANNING.MODE.EACH || b.mode === OPW_PLANNING.MODE.SUMMARY) next.mode = b.mode; else bad('mode', 'mode: each or summary');
  }
  if (b.times !== undefined) {
    const list = Array.isArray(b.times) ? [...new Set(b.times.map((x) => txt(x).trim()))].sort() : null;
    if (!list || list.some((x) => !TIME_RE.test(x)) || list.length > OPW_PLANNING.MAX_TIMES) bad('times', `times: up to ${OPW_PLANNING.MAX_TIMES} times as HH:MM (IST)`);
    else next.times = list;
  }
  const known = new Set((await AppDataSource.getRepository(Role).find({ select: { key: true } })).map((r) => r.key));
  for (const field of ['planningRoles', 'replyRoles'] as const) {
    if (b[field] === undefined) continue;
    const list = Array.isArray(b[field]) ? [...new Set((b[field] as unknown[]).map((x) => txt(x).trim()).filter(Boolean))] : null;
    const wrong = list ? list.filter((x) => !known.has(x)) : [];
    if (!list || wrong.length) bad(field, `${field}: a list of role keys${wrong.length ? ` (unknown: ${wrong.join(', ')})` : ''}`);
    else next[field] = list;
  }
  if (next.mode === OPW_PLANNING.MODE.SUMMARY && !next.times.length) bad('times', 'times: at least one time for the summary email');
  if (next.emails && !next.to.length) bad('to', 'to: at least one address before emails are switched on');
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  await AppDataSource.getRepository(AppState).save({ key: OPW_PLANNING.SETTINGS_KEY, value: { ...next }, updatedAt: new Date() });
  log.info(LOG_SOURCE.API, `[po-working] planning email settings saved by ${by.email} (emails ${next.emails ? 'on' : 'off'}, ${next.to.length} to, ${next.cc.length} cc, ${next.mode})`);
  return planningSettings();
};

// ---- who hears it ----------------------------------------------------------------------------------------------------

export const peopleWithRoles = async (roles: readonly string[]): Promise<number[]> => {
  if (!roles.length) return [];
  const ids = [...new Set((await AppDataSource.getRepository(UserRole).find({ select: { userId: true }, where: { role: In([...roles]) } })).map((r) => r.userId))];
  if (!ids.length) return [];
  return (await AppDataSource.getRepository(User).find({ select: { id: true }, where: { id: In(ids), status: USER_STATUS.ACTIVE } })).map((u) => u.id);
};

const bell = async (ids: number[], text: string, except: number | null) => {
  const to = [...new Set(ids)].filter((id) => id !== except);
  if (to.length) await sendSystemNotices(to, text.slice(0, NOTICES.TEXT_MAX), OPW_PLANNING.LINK);
};

// ---- the email -------------------------------------------------------------------------------------------------------

interface Line { id: number; sku: string; qty: number; neededBy: string }

const waitingRows = async (ids?: number[]): Promise<Line[]> => {
  const [t] = await AppDataSource.query<{ n: number }[]>(
    `SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'mailed_at'`, [TABLES.OPW_MFG_REQUESTS]);
  if (!num(t?.n)) return [];
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT id, sku_code s, qty, DATE_FORMAT(needed_by, '%Y-%m-%d') d FROM ${TABLES.OPW_MFG_REQUESTS}
      WHERE status = ? AND mailed_at IS NULL ${ids?.length ? `AND id IN (${ids.map(() => '?').join(',')})` : ''} ORDER BY needed_by, sku_code, id LIMIT ${OPW_PLANNING.MAX_ROWS}`,
    [OPW_MFG.STATUS.REQUESTED, ...(ids ?? [])]);
  return rows.map((r) => ({ id: num(r.id), sku: txt(r.s), qty: num(r.qty), neededBy: txt(r.d) }));
};

/** The subject + body with the placeholders filled (text + HTML). Exported for the tests. */
export const renderPlanningEmail = (s: Pick<Settings, 'subject' | 'body'>, lines: Line[], sender: string, today = istToday()) => {
  const units = lines.reduce((a, l) => a + l.qty, 0);
  const link = pageLink();
  const values: Record<string, string> = { '{count}': String(lines.length), '{units}': units.toLocaleString('en-IN'), '{link}': link, '{sender}': sender, '{date}': fmtDay(today) };
  const fill = (t: string) => t.replace(/\{(count|units|link|sender|date)\}/g, (m) => values[m] ?? m);
  const listText = ['SKU | Qty | Needed by', ...lines.map((l) => `${l.sku} | ${l.qty.toLocaleString('en-IN')} | ${fmtDay(l.neededBy)}`)].join('\n');
  const cell = 'border:1px solid #d0d5dd;padding:6px 10px';
  const listHtml = `<table style="border-collapse:collapse;font-size:13px"><thead><tr><th style="${cell};text-align:left">SKU</th><th style="${cell};text-align:right">Qty</th><th style="${cell};text-align:left">Needed by</th></tr></thead><tbody>${
    lines.map((l) => `<tr><td style="${cell};font-family:monospace">${esc(l.sku)}</td><td style="${cell};text-align:right">${l.qty.toLocaleString('en-IN')}</td><td style="${cell}">${fmtDay(l.neededBy)}</td></tr>`).join('')}</tbody></table>`;
  const subject = fill(s.subject).replace(/[\r\n]+/g, ' ');
  const text = fill(s.body).replace('{list}', listText);
  const part = (t: string) => esc(fill(t)).replace(esc(link), `<a href="${esc(link)}">${esc(link)}</a>`).replace(/\n/g, '<br>');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${s.body.split('{list}').map(part).join(listHtml)}</div>`;
  return { subject, text, html, count: lines.length, units };
};

/**
 * Sends the requests not mailed yet (all, or these ids) in ONE email and marks them mailed; tells planningRoles in the
 * bell. Returns how many went. Throws OPW_PLANNING_EMAILS_OFF / OPW_PLANNING_NO_TO / a mail error (nothing marked).
 */
const sendWaitingToPlanning = async (by: OpwActor | null, ids?: number[]): Promise<{ sent: number; units: number }> => {
  const s = await readPlanningSettings();
  if (!s.emails) throw appError(ERROR_CODES.OPW_PLANNING_EMAILS_OFF);
  if (!s.to.length) throw appError(ERROR_CODES.OPW_PLANNING_NO_TO);
  const lines = await waitingRows(ids);
  if (!lines.length) return { sent: 0, units: 0 };
  const mail = renderPlanningEmail(s, lines, by?.email ?? 'POST_FG · Open PO Working');
  await sendMail({ to: s.to, cc: s.cc, subject: mail.subject, text: mail.text, html: mail.html });
  await AppDataSource.query(`UPDATE ${TABLES.OPW_MFG_REQUESTS} SET mailed_at = CURRENT_TIMESTAMP(6) WHERE id IN (${lines.map(() => '?').join(',')}) AND mailed_at IS NULL`, lines.map((l) => l.id));
  log.info(LOG_SOURCE.MAIL, `[po-working] planning email: ${lines.length} request(s), ${mail.units} units to ${s.to.length} + ${s.cc.length} cc (${by ? `by ${by.email}` : 'summary timer'})`);
  await bell(await peopleWithRoles(s.planningRoles), OPW_PLANNING.TEXT.NEW(lines.length), by?.id ?? null).catch((err) => logError(LOG_SOURCE.APP, '[po-working] planning bell failed (the email went)', err));
  return { sent: lines.length, units: mail.units };
};

/** POST /po-working/planning/send (editor): the waiting ones now. */
export const sendPlanningNow = (by: OpwActor) => sendWaitingToPlanning(by);

/**
 * After a new request (never throws): mode 'each' + emails on -> its own email now (background); emails off -> the
 * planningRoles hear it in the bell at once; summary -> waits for the next time (or Send now).
 */
export const afterPlanningRequest = async (id: number | number[], by: OpwActor): Promise<void> => {
  const ids = Array.isArray(id) ? id : [id];
  try {
    const s = await readPlanningSettings();
    if (s.emails && s.to.length && s.mode === OPW_PLANNING.MODE.EACH) {
      void sendWaitingToPlanning(by, ids).catch((err) => logError(LOG_SOURCE.MAIL, `[po-working] planning email for request ${ids.join(', ')} not sent (the next summary / Send now takes it)`, err));
    } else if (!s.emails) {
      await bell(await peopleWithRoles(s.planningRoles), OPW_PLANNING.TEXT.NEW(ids.length), by.id);
    }
  } catch (err) {
    logError(LOG_SOURCE.APP, `[po-working] planning notice for request ${ids.join(', ')} failed (the request stands)`, err);
  }
};

// ---- the planning team's answer --------------------------------------------------------------------------------------

/** POST /po-working/mfg-requests/:id/reply (editor): { status: planned, plannedDate, plannedQty, note? } | { status: cannot, note? }. */
export const replyMfgRequest = async (idText: string, body: unknown, by: OpwActor) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  if (!ID_RE.test(idText)) throw appError(ERROR_CODES.OPW_MFG_NOT_FOUND, idText);
  const [r] = await AppDataSource.query<Raw[]>(`SELECT id, status, user_id, facility_code w, sku_code s, qty FROM ${TABLES.OPW_MFG_REQUESTS} WHERE id = ?`, [Number(idText)]);
  if (!r) throw appError(ERROR_CODES.OPW_MFG_NOT_FOUND, idText);
  if (txt(r.status) === OPW_MFG.STATUS.CANCELLED) throw appError(ERROR_CODES.OPW_MFG_CLOSED, idText);
  const problems: { field: string; code: string; message: string }[] = [];
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...a: unknown[]) => problems.push({ field, code, message: msg(ERROR_CODES[code], ...a) });
  const status = txt(b.status);
  const note = txt(b.note).trim() || null;
  const today = istToday();
  let plannedDate: string | null = null, plannedQty: number | null = null;
  if (status === OPW_PLANNING.REPLY.PLANNED) {
    plannedDate = txt(b.plannedDate).trim();
    const okDay = DATE_RE.test(plannedDate) && new Date(`${plannedDate}T00:00:00Z`).toISOString().slice(0, 10) === plannedDate;
    if (!okDay) bad('plannedDate', 'FIELD_NOT_ISO_DATE', 'plannedDate');
    else if (plannedDate < today) bad('plannedDate', 'FIELD_DATE_BEFORE_TODAY', 'plannedDate');
    plannedQty = typeof b.plannedQty === 'number' ? b.plannedQty : typeof b.plannedQty === 'string' && b.plannedQty.trim() ? Number(b.plannedQty) : NaN;
    if (!Number.isInteger(plannedQty) || plannedQty < OPW_MFG.QTY.MIN || plannedQty > OPW_MFG.QTY.MAX) bad('plannedQty', 'FIELD_NOT_INT_RANGE', 'Planned qty', OPW_MFG.QTY.MIN, OPW_MFG.QTY.MAX);
  } else if (status !== OPW_PLANNING.REPLY.CANNOT) {
    bad('status', 'FIELD_REQUIRED', `status (${OPW_PLANNING.REPLY.PLANNED} or ${OPW_PLANNING.REPLY.CANNOT})`);
  }
  if (note && note.length > OPW_MFG.NOTE_MAX) bad('note', 'FIELD_TOO_LONG', 'Note', OPW_MFG.NOTE_MAX);
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  await AppDataSource.query(
    `UPDATE ${TABLES.OPW_MFG_REQUESTS} SET planning_status = ?, planned_date = ?, planned_qty = ?, planning_note = ?, replied_by = ?, replied_at = CURRENT_TIMESTAMP(6) WHERE id = ?`,
    [status, plannedDate, plannedQty, note, by.id, Number(idText)]);
  requestEngineRun(OPW_ENGINE.TRIGGER.MFG_REQUEST);
  try {
    const s = await readPlanningSettings();
    const what = status === OPW_PLANNING.REPLY.PLANNED ? OPW_PLANNING.TEXT.PLANNED(plannedQty ?? 0, fmtDay(plannedDate ?? today)) : OPW_PLANNING.TEXT.CANNOT;
    const requester = r.user_id === null ? [] : [num(r.user_id)];
    await bell([...requester, ...(await peopleWithRoles(s.replyRoles))], OPW_PLANNING.TEXT.REPLY(txt(r.s), txt(r.w), what), by.id);
  } catch (err) {
    logError(LOG_SOURCE.APP, `[po-working] planning answer notice for request ${idText} failed (the answer is saved)`, err);
  }
  log.info(LOG_SOURCE.API, `[po-working] planning answered request ${idText}: ${status} by ${by.email}`);
  return { id: Number(idText), status, plannedDate, plannedQty, note };
};

// ---- the summary timer -----------------------------------------------------------------------------------------------

const istHm = (now = Date.now()) => { const d = new Date(now + IST_OFFSET_MS).toISOString(); return { day: d.slice(0, 10), hm: d.slice(11, 16) }; };

/** One minute's look: a summary time reached and not sent for today's slot -> send the waiting ones. Exported for tests. */
export const planningTick = async (now = Date.now()): Promise<number> => {
  const s = await readPlanningSettings();
  if (!s.emails || !s.to.length || s.mode !== OPW_PLANNING.MODE.SUMMARY) return 0;
  const { day, hm } = istHm(now);
  const due = s.times.filter((t) => t <= hm).pop();
  if (!due) return 0;
  const slot = `${day} ${due}`;
  const repo = AppDataSource.getRepository(AppState);
  const last = await repo.findOneBy({ key: OPW_PLANNING.SLOT_KEY });
  if (txt((last?.value as { slot?: string } | undefined)?.slot) >= slot) return 0;
  await repo.save({ key: OPW_PLANNING.SLOT_KEY, value: { slot }, updatedAt: new Date() });
  return (await sendWaitingToPlanning(null)).sent;
};

/** Server start (not on a laptop): looks every minute. */
export const startPlanningTimer = () => {
  let busy = false;
  const t = setInterval(() => {
    if (busy) return;
    busy = true;
    planningTick().catch((err) => logError(LOG_SOURCE.MAIL, '[po-working] planning summary email not sent (tries again at the next time / Send now)', err)).finally(() => { busy = false; });
  }, OPW_PLANNING.TICK_MS);
  t.unref?.();
  return { stop: () => clearInterval(t) };
};
