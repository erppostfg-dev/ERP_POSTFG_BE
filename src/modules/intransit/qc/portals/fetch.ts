import fsp from 'fs/promises';
import path from 'path';
import { env } from '../../../../config/env';
import {
  APP_STATE_KEY, ERROR_CODES, QC_GRN_FILES, QC_NYKAA_LOGIN_TEXT, QC_PERSON_LOGIN_PORTALS, QC_PORTAL_REPORTS, QC_PORTAL_STATUS, QC_PORTALS, QcPortal, QcPortalReport,
  QcPortalReportKind, QcPortalStatus,
} from '../../../../constants';
import { readQcFile, tableCsv } from '../files';
import { mergeIntoHistory, QcWho, saveQcInput, saveRefusedQcInput } from '../store';
import { blockLoginDay, claim, claimLogin, claimRefusal, cleanupLedger, decide, grnRange, istTime, LedgerEntry, ledgerKey, LoginDay, loginRefusal, readDay, readEntry, readLoginDay, updateEntry } from './ledger';
import { personLoginRefusal, readPersonLogin } from './person-login';
import type { PortalCreds, PortalJob, PortalJobReport, PortalJobResult, WorkerAnswer, WorkerAsk } from './types';

/*
 * The "fetching portal files" step of a B2B build for today (2026-12-03, plan R2 section 4), in the MAIN process:
 *   1. the guard (robots only on the live server) - refused: one line, every report "skipped", upload by hand
 *   2. the day's ledger decides per report: request, collect (requested earlier today), done, or failed for the day
 *   3. one short worker job per portal, one after another (each gets the login the last one saved); the job ASKS here
 *      to claim a report's row before it clicks (onAsk)
 *   4. what was not ready: ONE wait of QC_PORTAL_RECHECK_MIN with no worker held (user 2026-12-03), then one collect-only
 *      job per such portal; still not ready = the earlier copy, a later build collects it
 *   5. each downloaded file: the column check; good = the day's copy (+ the GRN history), bad = _refused/
 * Never fails the build.
 */

export interface PortalReportStatus {
  portal: QcPortal;
  report: QcPortalReportKind;
  file: string;
  status: QcPortalStatus;
  /** When it ended (ISO). */
  at: string;
  message?: string;
  requestedAt?: string | null;
  downloadedAt?: string | null;
  rows?: number | null;
}

/** The portal prepares the report in a list (collect later); Purplle's Export hands the file over at once. */
export const QUEUED: Readonly<Record<QcPortal, boolean>> = { zepto: true, purplle: false, instamart: true, nykaa: true, blinkit: true };

/** How long a portal's job looks for its reports: Nykaa is visited once a build, so longer. */
export const lookMsOf = (portal: QcPortal): number => {
  const q = env.intransit.qcRobots;
  return portal === 'nykaa' ? Math.max(q.lookS * 1000, q.nykaaLookMin * 60_000) : q.lookS * 1000;
};

/** One portal job's time limit: its look time + ~6 min for the login and the clicks, at least QC_PORTAL_TIMEOUT_MIN. */
export const portalJobTimeoutMs = (portal: QcPortal): number =>
  Math.max(env.intransit.qcRobots.timeoutMin * 60_000, lookMsOf(portal) * 2 + 6 * 60_000);

export type OnPortalAsk = (q: WorkerAsk) => Promise<Omit<WorkerAnswer, 'type' | 'id'>>;

export interface FetchDeps {
  runId: string;
  asOf: string;
  who: QcWho;
  log: (line: string) => void;
  signal: AbortSignal;
  /** Why robots may not run here (null = they may). */
  refused: () => string | null;
  /** Run one portal job in a worker (its place, the saved logins, the portal lock); resolves with its outcomes. */
  runJob: (portal: QcPortal, makeJob: (cacheDir: string) => PortalJob, onAsk: OnPortalAsk) => Promise<PortalJobResult>;
  /** Jobs waiting for a worker place now. */
  waiting?: () => number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The ledger and the file intake (tests replace them). */
  ledger?: Ledger;
  intake?: (rep: QcPortalReport, file: string, day: string, who: QcWho) => Promise<IntakeResult>;
  /** A folder for the downloaded files. */
  outDir: string;
  /** The portal logins (default: the settings). */
  creds?: typeof credsOf;
  /** Why a person's-login portal (Nykaa) may not be visited now (default: its saved login), or null. */
  personLogin?: (portal: QcPortal) => Promise<string | null>;
}

const savedPersonLogin = async (portal: QcPortal): Promise<string | null> =>
  personLoginRefusal(await readPersonLogin(portal).catch(() => null));

export interface Ledger {
  readDay: typeof readDay;
  readEntry: typeof readEntry;
  claim: typeof claim;
  updateEntry: typeof updateEntry;
  cleanup: typeof cleanupLedger;
  readLoginDay: typeof readLoginDay;
  claimLogin: typeof claimLogin;
  blockLoginDay: typeof blockLoginDay;
}

const realLedger: Ledger = { readDay, readEntry, claim, updateEntry, cleanup: cleanupLedger, readLoginDay, claimLogin, blockLoginDay };

export type IntakeResult = { ok: true; rows: number } | { ok: false; problem: string };

/** A downloaded portal file: the column check, then the day's copy (+ the GRN history), or kept aside in _refused/. */
export const intakePortalFile = async (rep: QcPortalReport, file: string, day: string, who: QcWho): Promise<IntakeResult> => {
  const raw = new Uint8Array(await fsp.readFile(file));
  const t = readQcFile(rep.file, raw);
  const problem = t.problems.join('; ') || (t.rows.length < 2 ? 'no rows under the header' : '');
  if (problem) {
    await saveRefusedQcInput(rep.file, day, raw, path.extname(file) || '.csv', who, problem);
    return { ok: false, problem };
  }
  await saveQcInput(rep.file, day, tableCsv(t.rows), who, 'robot');
  if (QC_GRN_FILES.includes(rep.file)) await mergeIntoHistory(rep.file, [{ rows: t.rows, day }], who, 'robot');
  return { ok: true, rows: t.rows.length - 1 };
};

const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

/** The portal logins from the settings, or what is missing. */
export const credsOf = (portal: QcPortal): { creds: PortalCreds } | { missing: string } => {
  const q = env.intransit.qcRobots;
  if (portal === 'zepto') return q.zepto.user && q.zepto.password ? { creds: { user: q.zepto.user, password: q.zepto.password } } : { missing: 'ZEPTO_USER / ZEPTO_PASSWORD' };
  if (portal === 'purplle') return q.purplle.user && q.purplle.pan ? { creds: { user: q.purplle.user, pan: q.purplle.pan } } : { missing: 'PURPLLE_USER / PURPLLE_PAN' };
  // Nykaa: a person's login (Connect Nykaa), no login of its own (2026-12-14)
  if (portal === 'nykaa') return { creds: { user: q.nykaa.user } };
  if (portal === 'blinkit') return q.blinkit.user ? { creds: { user: q.blinkit.user } } : { missing: 'BLINKIT_USER' };
  return q.instamart.user ? { creds: { user: q.instamart.user } } : { missing: 'INSTAMART_USER' };
};

const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split('\n')[0];

export const fetchPortals = async (deps: FetchDeps): Promise<PortalReportStatus[]> => {
  const q = env.intransit.qcRobots;
  const now = deps.now ?? Date.now;
  const ledger = deps.ledger ?? realLedger;
  const intake = deps.intake ?? intakePortalFile;
  const { asOf, log } = deps;
  const out = new Map<string, PortalReportStatus>();
  const keyOf = (p: QcPortal, r: QcPortalReportKind): string => `${p}:${r}`;
  const set = (rep: QcPortalReport, status: QcPortalStatus, extra: Partial<PortalReportStatus> = {}): void => {
    out.set(keyOf(rep.portal, rep.report), { portal: rep.portal, report: rep.report, file: rep.file, status, at: new Date(now()).toISOString(), ...extra });
  };
  const result = (): PortalReportStatus[] => QC_PORTAL_REPORTS.map((r) => out.get(keyOf(r.portal, r.report))).filter((x): x is PortalReportStatus => !!x);

  const refused = deps.refused();
  if (refused) {
    log(`Portal robots skipped: ${refused} - upload the portal files by hand`);
    for (const rep of QC_PORTAL_REPORTS) set(rep, QC_PORTAL_STATUS.SKIPPED, { message: `robots off: ${refused}` });
    return result();
  }
  if (q.lookOnly) log('Portal robots: LOOK ONLY (QC_ROBOTS_LOOK_ONLY) - they log in and look, nothing is requested');
  await ledger.cleanup(now()).catch((err: unknown) => log(`(old portal ledger rows not cleaned: ${firstLine(err)})`));
  const today = new Map((await ledger.readDay(asOf)).map((e) => [keyOf(e.portal, e.report), e]));

  /** The main process's side of a job's questions. */
  const onAsk = (portal: QcPortal): OnPortalAsk => async (ask) => {
    if (ask.op === 'login') {
      // a person's-login portal never logs in from the server (Nykaa's reCAPTCHA, 2026-12-14)
      if (QC_PERSON_LOGIN_PORTALS.includes(portal)) return { ok: false, reason: `${portal} never logs in from the server` };
      // counted in look-only too: the robot still logs in for real
      const got = await ledger.claimLogin(portal, asOf, null, now());
      return got.ok ? { ok: true } : { ok: false, reason: got.reason };
    }
    if (ask.op === 'block') {
      await ledger.blockLoginDay(portal, asOf, ask.why, now());
      return { ok: true };
    }
    if (ask.op === 'update') {
      if (!ask.key.startsWith(`${APP_STATE_KEY.QC_REQUESTS}:${portal}:`) || !ask.key.endsWith(`:${asOf}`)) return { ok: false, reason: 'not this job\'s portal or day' };
      await ledger.updateEntry(ask.key, ask.patch);
      return { ok: true };
    }
    const e = ask.entry;
    if (e.portal !== portal || e.day !== asOf || q.lookOnly) return { ok: false, reason: 'not this job\'s portal or day' };
    const late = claimRefusal(asOf, now());
    if (late) return { ok: false, reason: late };
    const row: LedgerEntry = { ...e, runId: deps.runId, day: asOf, claimedAt: new Date(now()).toISOString(), clickedAt: null, downloadedAt: null };
    const got = await ledger.claim(row);
    return got.ok ? { ok: true } : { ok: false, entry: got.entry, reason: got.entry ? undefined : 'already claimed' };
  };

  /** A job's outcomes: files taken in, ledger rows finished; returns the reports still being prepared. */
  const settle = async (res: PortalJobResult): Promise<QcPortalReportKind[]> => {
    const waiting: QcPortalReportKind[] = [];
    for (const o of res.outcomes) {
      const rep = QC_PORTAL_REPORTS.find((r) => r.portal === res.portal && r.report === o.report);
      if (!rep) continue;
      const key = ledgerKey(rep.portal, rep.report, asOf);
      const requestedAt = o.clickedAt ?? today.get(keyOf(rep.portal, rep.report))?.clickedAt ?? null;
      if (o.status === QC_PORTAL_STATUS.FETCHED && o.file) {
        const got = await intake(rep, o.file, asOf, deps.who).catch((err: unknown) => ({ ok: false as const, problem: firstLine(err) }));
        if (got.ok) {
          const downloadedAt = new Date(now()).toISOString();
          await ledger.updateEntry(key, { downloadedAt, file: rep.file, rows: got.rows, status: QC_PORTAL_STATUS.FETCHED, message: null }).catch(() => undefined);
          set(rep, QC_PORTAL_STATUS.FETCHED, { requestedAt, downloadedAt, rows: got.rows });
          log(`${rep.file}: fetched by robot (${got.rows} rows)`);
        } else {
          set(rep, QC_PORTAL_STATUS.FAILED, { requestedAt, message: `the portal's file was refused (${got.problem}) - kept aside; upload a good file by hand` });
          log(`${rep.file}: the portal's file was REFUSED - ${got.problem}`);
        }
        continue;
      }
      if (o.status === QC_PORTAL_STATUS.WAITING) waiting.push(o.report);
      if (o.status === QC_PORTAL_STATUS.FAILED && requestedAt) await ledger.updateEntry(key, { status: o.status, message: o.message ?? null }).catch(() => undefined);
      set(rep, o.status, { requestedAt, message: o.message });
    }
    return waiting;
  };

  const started = now();
  const overBudget = (): boolean => now() - started > q.budgetMin * 60_000;
  const runOne = async (portal: QcPortal, reports: PortalJobReport[], creds: PortalCreds, mode: PortalJob['mode']): Promise<QcPortalReportKind[]> => {
    if (overBudget()) {
      for (const r of reports) set(QC_PORTAL_REPORTS.find((x) => x.portal === portal && x.report === r.report) as QcPortalReport, QC_PORTAL_STATUS.SKIPPED, { message: 'the time for portal robots in this build ran out - the next build tries' });
      return [];
    }
    const behind = deps.waiting?.() ?? 0;
    if (behind) log(`${behind} other job(s) are waiting behind the portal robots`);
    const makeJob = (cacheDir: string): PortalJob => ({
      kind: 'qc-portal', portal, mode, lookOnly: q.lookOnly, reports, creds, cacheDir, outDir: path.join(deps.outDir, `${portal}-${mode}`), asOf,
      lookMs: lookMsOf(portal), browser: q.browser, light: q.light,
    });
    try {
      return await settle(await deps.runJob(portal, makeJob, onAsk(portal)));
    } catch (err) {
      deps.signal.throwIfAborted();
      // the portal's lock is held (withLock: INTRANSIT_BUSY) = another build is on this portal now
      const busy = (err as { code?: string }).code === ERROR_CODES.INTRANSIT_BUSY;
      for (const r of reports) {
        const rep = QC_PORTAL_REPORTS.find((x) => x.portal === portal && x.report === r.report) as QcPortalReport;
        set(rep, busy ? QC_PORTAL_STATUS.SKIPPED : QC_PORTAL_STATUS.FAILED, { message: busy ? 'another build is fetching from this portal now' : firstLine(err) });
      }
      log(`${portal}: the robot job failed - ${firstLine(err)}`);
      return [];
    }
  };

  // pass 1: per portal, what to request / collect
  const later = new Map<QcPortal, { reports: QcPortalReportKind[]; creds: PortalCreds }>();
  for (const portal of QC_PORTALS) {
    const reps = QC_PORTAL_REPORTS.filter((r) => r.portal === portal);
    if (q.portals.length && !q.portals.includes(portal)) {
      for (const rep of reps) set(rep, QC_PORTAL_STATUS.SKIPPED, { message: 'this portal is not in QC_ROBOTS_PORTALS - upload the file by hand' });
      continue;
    }
    const c = (deps.creds ?? credsOf)(portal);
    if ('missing' in c) {
      for (const rep of reps) set(rep, QC_PORTAL_STATUS.SKIPPED, { message: `no login set (${c.missing})` });
      continue;
    }
    // a CAPTCHA / Cloudflare page earlier today: not opened again before tomorrow (never worked around); a person's-login
    // portal with no working login (missing, or it stopped): not opened either - no browser, no visit
    const day: LoginDay | null = await ledger.readLoginDay(portal, asOf).catch(() => null);
    const why = day?.blocked
      ? (loginRefusal(day, null) as string)
      : QC_PERSON_LOGIN_PORTALS.includes(portal) ? await (deps.personLogin ?? savedPersonLogin)(portal).catch(() => QC_NYKAA_LOGIN_TEXT.MISSING) : null;
    if (why) {
      for (const rep of reps) {
        const e = today.get(keyOf(portal, rep.report));
        if (e?.downloadedAt) set(rep, QC_PORTAL_STATUS.ALREADY, { requestedAt: e.clickedAt, downloadedAt: e.downloadedAt, rows: e.rows, message: `downloaded at ${istTime(e.downloadedAt)}` });
        else set(rep, QC_PORTAL_STATUS.LOGIN_NEEDED, { requestedAt: e?.clickedAt, message: why });
      }
      log(`${portal}: not opened - ${why}`);
      continue;
    }
    const jobs: PortalJobReport[] = [];
    for (const rep of reps) {
      const e = today.get(keyOf(portal, rep.report)) ?? null;
      const d = decide(e, now(), q.giveupMin, QUEUED[portal]);
      if (d.action === 'done') set(rep, QC_PORTAL_STATUS.ALREADY, { requestedAt: e?.clickedAt, downloadedAt: e?.downloadedAt, rows: e?.rows, message: `downloaded at ${istTime(e?.downloadedAt)}` });
      else if (d.action === 'failed') set(rep, QC_PORTAL_STATUS.FAILED, { requestedAt: e?.clickedAt, message: d.message });
      else if (d.action === 'collect' && e) jobs.push({ report: rep.report, action: 'collect', entry: e });
      else {
        const late = q.lookOnly ? null : claimRefusal(asOf, now());
        if (late) set(rep, QC_PORTAL_STATUS.SKIPPED, { message: late });
        else {
          const range = rep.report === 'grn' ? grnRange(asOf, q.grnRequestDays) : { from: null, to: null };
          jobs.push({ report: rep.report, action: 'request', entry: { portal, report: rep.report, day: asOf, runId: deps.runId, claimedAt: '', ...range } });
        }
      }
    }
    if (!jobs.length) continue;
    deps.signal.throwIfAborted();
    const waiting = await runOne(portal, jobs, c.creds, 'full');
    if (waiting.length) later.set(portal, { reports: waiting, creds: c.creds });
  }

  // pass 2: one wait with no worker held, then collect what was not ready (user 2026-12-03)
  if (later.size && !q.lookOnly) {
    const names = [...later.entries()].map(([p, v]) => `${p} ${v.reports.join('+')}`).join(', ');
    log(`waiting ${q.recheckMin} min for ${names} - the server is free meanwhile`);
    await (deps.sleep ?? abortableSleep)(q.recheckMin * 60_000, deps.signal);
    for (const [portal, v] of later) {
      const reports: PortalJobReport[] = [];
      for (const report of v.reports) {
        const e = await ledger.readEntry(ledgerKey(portal, report, asOf));
        if (e?.clickedAt && !e.downloadedAt) reports.push({ report, action: 'collect', entry: e });
      }
      if (reports.length) await runOne(portal, reports, v.creds, 'collect');
    }
    for (const [portal, v] of later) {
      for (const report of v.reports) {
        const s = out.get(keyOf(portal, report));
        if (s?.status === QC_PORTAL_STATUS.WAITING) s.message = `${s.message ? `${s.message}; ` : ''}the earlier copy is used - the next build collects it`;
      }
    }
  }
  return result();
};
