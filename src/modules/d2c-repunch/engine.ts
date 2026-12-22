import crypto from 'node:crypto';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import {
  REPUNCH_CHANNEL_ROUTES, REPUNCH_COOLDOWN_DAYS, REPUNCH_ENGINE as E, REPUNCH_ENGINE_TEXT as T, REPUNCH_IN_FLIGHT_DAYS,
  REPUNCH_MAX_SUFFIX, REPUNCH_OUTCOME as O, REPUNCH_RAPID_COOLDOWN_CHOICES, REPUNCH_ROW_ORIGIN, REPUNCH_RUN_KIND, REPUNCH_RUN_STATE as S, REPUNCH_TICKET_TTL_SECONDS,
  type RepunchOutcome,
} from '../../constants/d2c-repunch';
import { TABLES } from '../../constants/db';
import { LOG_SOURCE } from '../../constants/logging';
import { log } from '../../utils/logger';
import { describeRefund, refundBlocks, type RefundRow } from './refunds';
import {
  buildCreatePayload, deliveredEvidence, extractCreatedDate, formatUcErrors, healMissingField, isDeliveredStatus, isDuplicateSaleOrder,
  isInFlight, knownChannelsList, missingRequiredField, newerD2cThan, normalizeChannel, parseTimestamp, pickSoCode, resolveTargetChannel,
  stripFieldDeep, suffixOf, unrecognizedField, type NewerOrder,
} from './rules';
import { CreateDisabled, repunchUc, repunchUcConfigured, UcAuthError, WafBlocked, type RepunchUc } from './uc-client';

/*
 * D2C Repunch Engine (2026-12-17, port of Abhiraj's repunch_worker.py). Same order of checks, same asymmetry:
 *   1. PRE-SCREEN on our night copy (d2c_repunch_orders): it can prove something EXISTS (a newer repunch, one still in
 *      flight, a delivery, a recent repunch, every suffix used, an unroutable channel) and so SKIP a code without a
 *      Uniware call; it can never approve (a repunch made an hour ago is not in the copy yet).
 *   2. REFUND guard on our refund copy (no Uniware call): completed / initiated refund = skip. (His console also asked
 *      the warehouse live; we read only our copy until the grants exist, and the answer says so.)
 *   3. LIVE checks in Uniware (search + get per version): newer D2C order after the list date, any version delivered,
 *      cooldown (our own log first: it knows creates whose answer was lost), next free code (base / _1 / _2).
 *   4. CREATE (runs only, switch D2C_REPUNCH_CREATE_ENABLED): heal unknown / missing fields from the source order; a
 *      "duplicate" is verified with saleorder/get, then the next suffix.
 * Preflight = 1-3, writes nothing. A run = 1-4 again (state moves between the two), one run at a time, logged per code
 * in d2c_repunch_log (origin postfg) with the run row's counters; a firewall block stops the run (remaining codes not
 * tried), a stop request stops before the next code, a server restart marks the run as interrupted.
 */

type Obj = Record<string, unknown>;
type Cutoffs = ReadonlyMap<string, number | null>;
type Verdict = { verdict: RepunchOutcome; detail: string };
const DAY = 86_400_000;
const IST_MS = 5.5 * 3_600_000;
/** Copy timestamps are IST wall clock read as UTC (parseTimestamp); compare them with "now" on the same clock. */
const istNowMs = () => Date.now() + IST_MS;
const istNow = () => new Date(istNowMs()).toISOString().slice(0, 19).replace('T', ' ');
const chunks = <X,>(xs: X[], n: number): X[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const s = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'number' ? String(v) : v instanceof Date ? v.toISOString().slice(0, 19).replace('T', ' ') : '');
const q = <R,>(sql: string, params: unknown[] = []): Promise<R[]> => AppDataSource.query<R[]>(sql, params);

export const cleanCodes = (codes: readonly unknown[]): string[] => {
  const out: string[] = [];
  for (const c of codes) { const v = s(c).trim(); if (v && !out.includes(v)) out.push(v); }
  return out;
};

// ── 1. pre-screen ───────────────────────────────────────────────────────────────────────────────────────────────────

interface CopyRow { display_order_code: string; sale_order_code: string; channel: string | null; created_at: string | null; rp_status: string | null; rp_courier_status: string | null; rp_courier_group: string | null }
export interface PrescreenStats { checked: number; skipped: number; delivered: number; cooldown: number; maxSuffix: number; unknownChannel: number; newerExists: number; inFlight: number }

/** Delivered only when BOTH tests agree (his measurement: they disagree on 1.3%); anything unsure goes to Uniware. */
const copyDelivered = (r: CopyRow) => (r.rp_status ?? '').trim().toLowerCase() === 'delivered' && isDeliveredStatus(r.rp_courier_status);

const prescreen = async (codes: string[], cooldownDays: number, cutoffs: Cutoffs): Promise<{ out: Map<string, Verdict>; stats: PrescreenStats }> => {
  const out = new Map<string, Verdict>();
  const stats: PrescreenStats = { checked: codes.length, skipped: 0, delivered: 0, cooldown: 0, maxSuffix: 0, unknownChannel: 0, newerExists: 0, inFlight: 0 };
  const rows = new Map<string, CopyRow[]>();
  for (const part of chunks(codes, E.CHUNK)) {
    const found = await q<CopyRow>(`SELECT display_order_code, sale_order_code, channel, created_at, rp_status, rp_courier_status, rp_courier_group
      FROM \`${TABLES.D2C_REPUNCH_ORDERS}\` WHERE display_order_code IN (${part.map(() => '?').join(',')})`, part);
    for (const r of found) rows.set(r.display_order_code, [...(rows.get(r.display_order_code) ?? []), r]);
  }
  const now = istNowMs();
  for (const [code, hits] of rows) {
    const cut = cutoffs.get(code);
    if (cut) {
      const newest = hits.map((h) => ({ h, ms: parseTimestamp(h.created_at) })).filter((x) => x.ms !== null && x.ms > cut).sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0))[0];
      if (newest) { out.set(code, { verdict: O.SKIPPED_NEWER_EXISTS, detail: T.NEWER_COPY(newest.h.sale_order_code, s(newest.h.created_at)) }); stats.newerExists++; continue; }
    }
    if (REPUNCH_IN_FLIGHT_DAYS) {
      const moving = hits.find((h) => { const ms = parseTimestamp(h.created_at); return isInFlight(h.rp_status) && ms !== null && (now - ms) / DAY <= REPUNCH_IN_FLIGHT_DAYS; });
      if (moving) { out.set(code, { verdict: O.SKIPPED_IN_FLIGHT, detail: T.IN_FLIGHT(moving.sale_order_code, (now - (parseTimestamp(moving.created_at) ?? now)) / DAY, s(moving.rp_status)) }); stats.inFlight++; continue; }
    }
    const done = hits.find(copyDelivered);
    if (done) { out.set(code, { verdict: O.SKIPPED_DELIVERED, detail: T.DELIVERED_COPY(done.sale_order_code, done.rp_courier_group ?? '?', done.rp_courier_status ?? '?') }); stats.delivered++; continue; }
    if (cooldownDays > 0) {
      const newest = hits.map((h) => ({ h, ms: parseTimestamp(h.created_at) })).filter((x) => x.ms !== null).sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0))[0];
      if (newest?.ms && (now - newest.ms) / DAY < cooldownDays) { out.set(code, { verdict: O.SKIPPED_COOLDOWN, detail: T.COOLDOWN_COPY((now - newest.ms) / DAY, newest.h.sale_order_code) }); stats.cooldown++; continue; }
    }
    const existing = new Set(hits.map((h) => h.sale_order_code));
    if (existing.has(code) && Array.from({ length: REPUNCH_MAX_SUFFIX }, (_, i) => `${code}_${i + 1}`).every((c) => existing.has(c))) {
      out.set(code, { verdict: O.SKIPPED_MAX_SUFFIX, detail: T.MAX_SUFFIX(code) }); stats.maxSuffix++; continue;
    }
    const ch = hits.find((h) => h.channel)?.channel;
    if (ch && !resolveTargetChannel(ch)) { out.set(code, { verdict: O.SKIPPED_UNKNOWN_CHANNEL, detail: T.UNKNOWN_CHANNEL(ch, knownChannelsList()) }); stats.unknownChannel++; }
  }
  stats.skipped = out.size;
  return { out, stats };
};

// ── 2. refunds (our copy) ───────────────────────────────────────────────────────────────────────────────────────────

const refundMap = async (codes: string[]): Promise<Map<string, RefundRow>> => {
  const found = new Map<string, RefundRow>();
  for (const part of chunks(codes, E.CHUNK)) {
    const rows = await q<RefundRow & { lookup_key: string }>(`SELECT lookup_key, status, refund_type, amount, refunded_at, is_chargeback
      FROM \`${TABLES.D2C_REPUNCH_REFUNDS}\` WHERE lookup_key IN (${part.map(() => '?').join(',')})`, part);
    for (const r of rows) {
      const old = found.get(r.lookup_key);
      if (!old || (!refundBlocks(old.status) && refundBlocks(r.status))) found.set(r.lookup_key, r);
    }
  }
  return found;
};

// ── 3. live inspection ──────────────────────────────────────────────────────────────────────────────────────────────

export interface Inspection {
  code: string; codes: string[]; channelFrom: string | null; channelTo: string | null; sameChannel: boolean; originalSo: string | null
  nextSo: string | null; dto: Obj | null; verdict: RepunchOutcome | null; detail: string | null
  evidence: unknown; refund: RefundRow | null; newer: NewerOrder | null
}

/** Our own last successful create of this code within the cooldown (knows creates whose Uniware answer was lost). */
const recentAttempt = async (code: string, days: number): Promise<{ new_so_code: string; completed_at: string } | null> => {
  const since = new Date(istNowMs() - days * DAY).toISOString().slice(0, 19).replace('T', ' ');
  const [r] = await q<{ new_so_code: string; completed_at: string }>(`SELECT new_so_code, completed_at FROM \`${TABLES.D2C_REPUNCH_LOG}\`
    WHERE display_order_code = ? AND outcome = ? AND new_so_code IS NOT NULL AND completed_at >= ? ORDER BY completed_at DESC LIMIT 1`, [code, O.SUCCESS, since]);
  return r ?? null;
};

const inspect = async (uc: RepunchUc, code: string, cooldownDays: number, refunds: Map<string, RefundRow>, cutoffMs: number | null): Promise<Inspection> => {
  const out: Inspection = { code, codes: [], channelFrom: null, channelTo: null, sameChannel: false, originalSo: null, nextSo: null, dto: null, verdict: null, detail: null, evidence: null, refund: null, newer: null };
  const end = (verdict: RepunchOutcome, detail: string) => { out.verdict = verdict; out.detail = detail; return out; };
  const rf = refunds.get(code);
  if (rf && refundBlocks(rf.status)) { out.refund = rf; return end(O.SKIPPED_REFUNDED, describeRefund(rf)); }

  let elements = await uc.search(code);
  if (!elements.length) {
    const dto = await uc.get(code);
    if (!dto) return end(O.SKIPPED_NO_ORDER, T.NOT_FOUND(code));
    elements = [dto];
  }
  if (cutoffMs) {
    const newer = newerD2cThan(elements, cutoffMs);
    if (newer) { out.newer = newer; return end(O.SKIPPED_NEWER_EXISTS, T.NEWER(newer.code, newer.channel, newer.created)); }
  }
  for (const el of elements) {
    const c = s(el.code) || s(el.saleOrderCode);
    if (c) out.codes.push(c);
    out.channelFrom ??= s(el.channel) || s(el.channelCode) || s(el.channelName) || null;
  }
  out.originalSo = out.codes[0] ?? null;
  const target = resolveTargetChannel(out.channelFrom);
  if (!target) return end(O.SKIPPED_UNKNOWN_CHANNEL, T.UNKNOWN_CHANNEL(out.channelFrom ?? '', knownChannelsList()));
  out.channelTo = target;
  out.sameChannel = normalizeChannel(out.channelFrom) === normalizeChannel(target);

  // Every version: ANY delivered blocks.
  let newest: { ms: number; code: string } | null = null;
  for (const c of out.codes) {
    const dto = await uc.get(c);
    if (!dto) continue;
    out.dto ??= dto;
    const ev = deliveredEvidence(dto);
    if (ev && !out.evidence) out.evidence = ev;
    const ms = parseTimestamp(extractCreatedDate(dto));
    if (ms !== null && (!newest || ms > newest.ms)) newest = { ms, code: c };
  }
  if (out.evidence) {
    const ev = out.evidence as { field?: string; value?: unknown };
    return end(O.SKIPPED_DELIVERED, T.DELIVERED(s(ev.field), s(ev.value)));
  }
  if (cooldownDays > 0) {
    const mine = await recentAttempt(code, cooldownDays);
    if (mine) return end(O.SKIPPED_COOLDOWN, T.COOLDOWN_MINE(mine.new_so_code, s(mine.completed_at)));
    if (newest) {
      const age = (Date.now() - newest.ms) / DAY;
      if (age < cooldownDays) return end(O.SKIPPED_COOLDOWN, T.COOLDOWN(age, newest.code, cooldownDays));
    }
  }
  const nxt = pickSoCode(code, out.sameChannel, out.codes);
  if (!nxt) return end(O.SKIPPED_MAX_SUFFIX, T.MAX_SUFFIX(code));
  out.nextSo = nxt;
  return out;
};

// ── preflight ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface PreflightRow {
  code: string; verdict: RepunchOutcome; detail: string | null; willPunch: boolean; settledLocally: boolean
  channelFrom?: string | null; channelTo?: string | null; existingCodes?: string[]; nextSoCode?: string | null; cutoff?: number | null
}
export interface PreflightResult { results: PreflightRow[]; prescreen: PrescreenStats; settledLocally: number; hitApi: number; refundCopyOnly: true; eligible: string[] }

/** `progress(n)` = codes settled so far (long job: the screen shows n / total). */
export const preflight = async (codes: string[], cooldownDays: number, cutoffs: Cutoffs, progress: (done: number) => void = () => undefined): Promise<PreflightResult> => {
  const { out: pre, stats } = await prescreen(codes, cooldownDays, cutoffs);
  for (const [c, v] of cutoffs) if (v === null && codes.includes(c) && !pre.has(c)) pre.set(c, { verdict: O.SKIPPED_BAD_DATE, detail: T.BAD_DATE });
  const survivors = codes.filter((c) => !pre.has(c));
  const refunds = survivors.length ? await refundMap(survivors) : new Map<string, RefundRow>();
  const saved = pre.size + survivors.filter((c) => refundBlocks(refunds.get(c)?.status)).length;
  const results: PreflightRow[] = [];
  let uc: RepunchUc | null = null;
  for (const code of codes) {
    const p = pre.get(code);
    progress(results.length);
    if (p) { results.push({ code, verdict: p.verdict, detail: p.detail, willPunch: false, settledLocally: true }); continue; }
    try {
      uc ??= repunchUc();
      const info = await inspect(uc, code, cooldownDays, refunds, cutoffs.get(code) ?? null);
      results.push({
        code, verdict: info.verdict ?? O.WILL_PUNCH, detail: info.detail, willPunch: info.verdict === null, settledLocally: info.verdict === O.SKIPPED_REFUNDED,
        channelFrom: info.channelFrom, channelTo: info.channelTo, existingCodes: info.codes, nextSoCode: info.nextSo, cutoff: cutoffs.get(code) ?? null,
      });
    } catch (e) {
      if (e instanceof WafBlocked || e instanceof UcAuthError) {
        results.push({ code, verdict: e instanceof WafBlocked ? O.BLOCKED_WAF : O.FAILED, detail: e.message, willPunch: false, settledLocally: false });
        break;
      }
      results.push({ code, verdict: O.FAILED, detail: (e instanceof Error ? e.message : String(e)).slice(0, 300), willPunch: false, settledLocally: false });
    }
  }
  return { results, prescreen: stats, settledLocally: saved, hitApi: codes.length - saved, refundCopyOnly: true, eligible: results.filter((r) => r.willPunch).map((r) => r.code) };
};

// ── 4. create ───────────────────────────────────────────────────────────────────────────────────────────────────────

const attemptCreate = async (uc: RepunchUc, info: Inspection, reason: string, email: string, cooldownDays: number): Promise<{ outcome: RepunchOutcome; detail: string; newSo: string | null }> => {
  const code = info.code;
  let so = info.nextSo;
  const tried = new Set<string>();
  for (let round = 0; round < E.CREATE_ROUNDS; round++) {
    if (!so) return { outcome: O.SKIPPED_MAX_SUFFIX, detail: T.MAX_SUFFIX(code), newSo: null };
    tried.add(so);
    const payload = buildCreatePayload(info.dto ?? {}, code, so, info.channelTo ?? '', { giftMessage: reason, voucherCode: email });
    let fail: string | null = null;
    for (let heal = 0; heal < E.HEAL_ROUNDS; heal++) {
      const r = await uc.create(payload);
      if (r.ok) return { outcome: O.SUCCESS, detail: T.CREATED(so, info.channelTo ?? ''), newSo: so };
      fail = r.fail;
      if (isDuplicateSaleOrder(fail)) break;
      const bad = unrecognizedField(fail);
      if (bad) { stripFieldDeep(payload, bad); log.info(LOG_SOURCE.APP, `[d2c-repunch] ${code}: stripped unrecognised field ${bad}`); continue; }
      const miss = missingRequiredField(fail);
      const healed = miss ? healMissingField(payload, info.dto ?? {}, miss) : '';
      if (healed) { log.info(LOG_SOURCE.APP, `[d2c-repunch] ${code}: filled ${healed}`); continue; }
      return { outcome: O.FAILED, detail: formatUcErrors(fail), newSo: null };
    }
    if (!isDuplicateSaleOrder(fail)) return { outcome: O.FAILED, detail: formatUcErrors(fail), newSo: null };
    // "Duplicate": verify with get (search may lag), never trust it blindly.
    const existing = await uc.get(so);
    if (existing) {
      const mine = await recentAttempt(code, cooldownDays || 0);
      if (mine?.new_so_code === so) return { outcome: O.SUCCESS, detail: T.RECOVERED(so), newSo: so };
      const ms = parseTimestamp(extractCreatedDate(existing));
      if (cooldownDays && ms !== null) {
        const age = (Date.now() - ms) / DAY;
        if (age < cooldownDays) return { outcome: O.SKIPPED_COOLDOWN, detail: T.TAKEN_RECENT(so, age), newSo: null };
      }
    }
    info.codes = [...new Set([...info.codes, ...tried, so])];
    so = pickSoCode(code, info.sameChannel, info.codes);
    if (so && tried.has(so)) return { outcome: O.SKIPPED_MAX_SUFFIX, detail: T.MAX_SUFFIX(code), newSo: null };
  }
  return { outcome: O.FAILED, detail: T.GAVE_UP, newSo: null };
};

// ── runs ────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Job { runId: string; codes: string[]; reason: string; requestedBy: string; cooldownDays: number; cutoffs: Map<string, number | null> }
const queue: Job[] = [];
const stopFlags = new Set<string>();
const lines: string[] = [];
let working = false;

const say = (msg: string) => {
  lines.push(`${istNow().slice(11)}  ${msg}`);
  if (lines.length > E.LOG_LINES) lines.splice(0, lines.length - E.LOG_LINES);
};

const counter = (o: RepunchOutcome) => (o === O.SUCCESS ? 'succeeded' : o === O.FAILED || o === O.BLOCKED_WAF ? 'failed' : 'skipped');

const logAttempt = async (job: Job, code: string, outcome: RepunchOutcome, detail: string | null, started: string, info?: Partial<Inspection>, newSo?: string | null) => {
  const ev = info?.evidence ?? info?.refund ?? info?.newer ?? null;
  await q(`INSERT INTO \`${TABLES.D2C_REPUNCH_LOG}\` (run_id, display_order_code, original_so_code, attempted_so_code, new_so_code, suffix, channel_from,
      channel_to, reason, requested_by, source, outcome, outcome_detail, evidence, list_date, requested_at, completed_at, origin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'web', ?, ?, ?, ?, ?, ?, ?)`, [
    job.runId, code, info?.originalSo ?? null, info?.nextSo ?? null, newSo ?? null, newSo ? suffixOf(newSo, code) : null, info?.channelFrom ?? null,
    info?.channelTo ?? null, job.reason, job.requestedBy, outcome, detail?.slice(0, 1000) ?? null, ev ? JSON.stringify(ev).slice(0, 1000) : null,
    job.cutoffs.get(code) ? new Date(job.cutoffs.get(code) ?? 0).toISOString().slice(0, 10) : null, started, istNow(), REPUNCH_ROW_ORIGIN.POSTFG,
  ]);
  const col = counter(outcome);
  await q(`UPDATE \`${TABLES.D2C_REPUNCH_RUNS}\` SET done = done + 1, ${col} = ${col} + 1 WHERE run_id = ?`, [job.runId]);
  say(`${code} -> ${outcome}  ${(detail ?? '').slice(0, 90)}`);
};

const setRun = (runId: string, state: string, note?: string) =>
  q(`UPDATE \`${TABLES.D2C_REPUNCH_RUNS}\` SET state = ?, note = COALESCE(?, note)${state === S.RUNNING ? '' : ', finished_at = ?'} WHERE run_id = ?`,
    state === S.RUNNING ? [state, note ?? null, runId] : [state, note ?? null, istNow(), runId]);

const runJob = async (job: Job) => {
  await setRun(job.runId, S.RUNNING);
  say(`run ${job.runId} started: ${job.codes.length} code(s), reason ${job.reason}, cooldown ${job.cooldownDays} d`);
  let uc: RepunchUc;
  try { uc = repunchUc(); } catch (e) { await setRun(job.runId, S.ERROR, e instanceof Error ? e.message : String(e)); return; }
  const { out: pre } = await prescreen(job.codes, job.cooldownDays, job.cutoffs);
  for (const [c, v] of job.cutoffs) if (v === null && !pre.has(c)) pre.set(c, { verdict: O.SKIPPED_BAD_DATE, detail: T.BAD_DATE });
  const survivors = job.codes.filter((c) => !pre.has(c));
  const refunds = survivors.length ? await refundMap(survivors) : new Map<string, RefundRow>();
  for (const code of job.codes) {
    if (stopFlags.has(job.runId)) { await setRun(job.runId, S.STOPPED, T.STOPPED); say(`run ${job.runId} stopped`); return; }
    const started = istNow();
    const p = pre.get(code);
    if (p) { await logAttempt(job, code, p.verdict, p.detail, started); continue; }
    let info: Inspection | undefined;
    try {
      info = await inspect(uc, code, job.cooldownDays, refunds, job.cutoffs.get(code) ?? null);
      if (info.verdict) { await logAttempt(job, code, info.verdict, info.detail, started, info); continue; }
      const r = await attemptCreate(uc, info, job.reason, job.requestedBy, job.cooldownDays);
      await logAttempt(job, code, r.outcome, r.detail, started, info, r.newSo);
    } catch (e) {
      if (e instanceof WafBlocked) {
        await logAttempt(job, code, O.BLOCKED_WAF, e.message, started, info);
        await setRun(job.runId, S.ERROR, `${e.message}: remaining codes not attempted`);
        return;
      }
      if (e instanceof UcAuthError || e instanceof CreateDisabled) { await setRun(job.runId, S.ERROR, e.message); return; }
      await logAttempt(job, code, O.FAILED, (e instanceof Error ? e.message : String(e)).slice(0, 400), started, info);
    }
  }
  await setRun(job.runId, S.DONE);
  say(`run ${job.runId} finished`);
};

const pump = async () => {
  if (working) return;
  working = true;
  try {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try { await runJob(job); } catch (e) {
        log.error(LOG_SOURCE.APP, `[d2c-repunch] run ${job.runId} crashed`, { error: e instanceof Error ? e.message : String(e) });
        await setRun(job.runId, S.ERROR, (e instanceof Error ? e.message : String(e)).slice(0, 400)).catch(() => undefined);
      } finally { stopFlags.delete(job.runId); }
    }
  } finally { working = false; }
};

const newRunId = () => `${istNow().replace(/[-: ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;

export const enqueueRun = async (o: { codes: string[]; reason: string; requestedBy: string; cooldownDays: number; cutoffs: Map<string, number | null>; kind?: string }): Promise<string> => {
  const runId = newRunId();
  await q(`INSERT INTO \`${TABLES.D2C_REPUNCH_RUNS}\` (run_id, requested_by, reason, kind, started_at, state, total, codes, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [runId, o.requestedBy, o.reason, o.kind ?? REPUNCH_RUN_KIND.ENGINE, istNow(), S.QUEUED, o.codes.length, JSON.stringify(o.codes), REPUNCH_ROW_ORIGIN.POSTFG]);
  queue.push({ runId, codes: o.codes, reason: o.reason, requestedBy: o.requestedBy, cooldownDays: o.cooldownDays, cutoffs: o.cutoffs });
  void pump();
  return runId;
};

/** Tests: wait until the worker is idle. */
export const repunchWorkerIdle = async (): Promise<void> => { while (working || queue.length) await new Promise((r) => setTimeout(r, 20)); };

export const stopRun = (runId: string): void => { stopFlags.add(runId); };

/** On start: our runs left queued / running by a restart are closed as interrupted (the in-memory queue is gone). */
export const closeInterruptedRuns = async (): Promise<number> => {
  const r = await AppDataSource.query<{ affectedRows?: number }>(`UPDATE \`${TABLES.D2C_REPUNCH_RUNS}\` SET state = ?, finished_at = ?, note = ? WHERE origin = ? AND state IN (?, ?)`,
    [S.ERROR, istNow(), T.RESTARTED, REPUNCH_ROW_ORIGIN.POSTFG, S.QUEUED, S.RUNNING]);
  return r.affectedRows ?? 0;
};

export const listRuns = (limit: number = E.RUNS_LIST) =>
  q<Obj>(`SELECT run_id, requested_by, reason, kind, started_at, finished_at, state, total, done, succeeded, skipped, failed, note, origin
    FROM \`${TABLES.D2C_REPUNCH_RUNS}\` ORDER BY started_at DESC LIMIT ?`, [limit]);

export const getRun = async (runId: string) => {
  const [run] = await q<Obj>(`SELECT run_id, requested_by, reason, kind, started_at, finished_at, state, total, done, succeeded, skipped, failed, note, origin, codes
    FROM \`${TABLES.D2C_REPUNCH_RUNS}\` WHERE run_id = ?`, [runId]);
  if (!run) return null;
  const attempts = await q<Obj>(`SELECT display_order_code, outcome, outcome_detail, original_so_code, new_so_code, channel_from, channel_to, requested_at, completed_at
    FROM \`${TABLES.D2C_REPUNCH_LOG}\` WHERE run_id = ? ORDER BY id`, [runId]);
  let codes: string[] = [];
  try { codes = JSON.parse(s(run.codes) || '[]') as string[]; } catch { /* old rows */ }
  return { ...run, codes, attempts, workerLog: lines.slice(-60) };
};

export const engineConfig = async (rapidAllowed = false) => {
  const reasons = (await q<{ reason: string }>(`SELECT reason FROM \`${TABLES.D2C_REPUNCH_ORDERS}\` WHERE reason IS NOT NULL GROUP BY reason HAVING COUNT(*) >= 3 ORDER BY COUNT(*) DESC LIMIT 50`)).map((r) => r.reason);
  const ucReady = repunchUcConfigured();
  let wafWait = 0;
  if (ucReady) { try { wafWait = repunchUc().wafWaitSeconds(); } catch { /* not set */ } }
  return {
    reasons, cooldownDays: REPUNCH_COOLDOWN_DAYS, maxSuffix: REPUNCH_MAX_SUFFIX, maxCodes: E.MAX_CODES,
    routes: REPUNCH_CHANNEL_ROUTES.map((r) => ({ target: r.target, sources: [...r.sources] })),
    uniwareLoginSet: ucReady, createEnabled: env.d2cRepunch.createEnabled, wafWaitSeconds: wafWait,
    queueDepth: queue.length + (working ? 1 : 0), ticketMinutes: REPUNCH_TICKET_TTL_SECONDS / 60,
    rapidAllowed, rapidCooldownChoices: [...REPUNCH_RAPID_COOLDOWN_CHOICES],
  };
};
