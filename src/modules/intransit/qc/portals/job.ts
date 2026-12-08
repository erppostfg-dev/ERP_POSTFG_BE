import fs from 'fs/promises';
import path from 'path';
import type { Page } from 'playwright';
import { QC_PORTAL_NEEDS_NEW_HEADLESS, QC_PORTAL_SESSION_FILE, QC_PORTAL_STATUS, QcPortal } from '../../../../constants';
import { skipHeavyContent } from '../../sources/robot-files';
import type { AskParent } from '../../worker-ask';
import { blinkit } from './blinkit';
import { Log, openPortalBrowser, pageState, savePortalSession } from './browser';
import { guardInputs, guardReason } from './guard';
import { instamart } from './instamart';
import { LedgerEntry, ledgerKey } from './ledger';
import { LoginGate, LoginNeeded, loginPortal } from './login';
import { nykaa } from './nykaa';
import { purplle } from './purplle';
import type { PageRobot } from './robot';
import type { PortalJob, PortalJobOutcome, PortalJobReport, PortalJobResult } from './types';
import { zepto } from './zepto';

/*
 * One portal's robot job in the worker (2026-12-03, plan R2 sections 3-5). Never touches the database:
 *   1. the guard again, from this process's own settings - refused = nothing opened
 *   2. log in (saved login, else ONE mailed code)
 *   3. for each report to request: fill the form, ASK the main process to claim the day's ledger row, click only on its
 *      "ok" within 30 s, then tell it the click time
 *   4. look for the reports (requested now or earlier today) for at most job.lookMs; download what is ready
 * QC_ROBOTS_LOOK_ONLY: steps 3-4 only look at the lists.
 */

export const ROBOTS: Record<QcPortal, PageRobot> = { zepto, purplle, instamart, nykaa, blinkit };

/** The main process must answer a claim within this, else the robot does not click. */
export const CLAIM_ANSWER_MS = 30_000;
/** Clicks after the login: a "Session expired" overlay must not hold a job for a minute per click. */
const AFTER_LOGIN_TIMEOUT_MS = 20_000;

const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split('\n')[0];

export interface PortalJobDeps {
  open: typeof openPortalBrowser;
  login: typeof loginPortal;
  robots: Record<QcPortal, PageRobot>;
  /** Why robots may not run in this process, or null. */
  guard: () => string | null;
}

const realDeps: PortalJobDeps = { open: openPortalBrowser, login: loginPortal, robots: ROBOTS, guard: () => guardReason(guardInputs()) };

type Step = { r: PortalJobReport; entry: LedgerEntry; done?: PortalJobOutcome; clickedAt?: string };

/**
 * The login's questions to the main process (2026-12-08): may a code be asked for (the day's cap, a block) - no answer
 * in time = no login; and "blocked today" (CAPTCHA / Cloudflare).
 */
export const loginGate = (ask: AskParent): LoginGate => ({
  async mayLogin() {
    const a = await ask({ op: 'login' }, CLAIM_ANSWER_MS);
    if (!a) return 'the server did not answer in time';
    return a.ok ? null : a.reason ?? 'not allowed now';
  },
  async block(why) {
    await ask({ op: 'block', why }, 5_000);
  },
});

/** Step 3 for one report: claim, then click. Leaves `done` set when the report is finished here. */
const requestOne = async (page: Page, robot: PageRobot, s: Step, job: PortalJob, log: Log, ask: AskParent): Promise<void> => {
  const { r } = s;
  const rowHint = await robot.prepare(page, r, job);
  const answer = await ask({ op: 'claim', entry: { ...s.entry, rowHint } }, CLAIM_ANSWER_MS);
  if (!answer) {
    s.done = { report: r.report, status: QC_PORTAL_STATUS.FAILED, message: 'the server did not confirm the request in time - not requested' };
    return;
  }
  if (!answer.ok) {
    if (answer.entry) {
      log(`${job.portal} ${r.report}: already requested today (build ${answer.entry.runId}) - only collecting`);
      s.entry = answer.entry;
      if (!answer.entry.clickedAt) s.done = { report: r.report, status: QC_PORTAL_STATUS.FAILED, message: 'requested by another build that may not have sent it - see that build' };
      else if (answer.entry.downloadedAt) s.done = { report: r.report, status: QC_PORTAL_STATUS.ALREADY };
      return;
    }
    s.done = { report: r.report, status: QC_PORTAL_STATUS.SKIPPED, message: answer.reason ?? 'not requested' };
    return;
  }
  const clickedAt = new Date().toISOString();
  const file = await robot.submit(page, r, job);
  s.clickedAt = clickedAt;
  s.entry = { ...s.entry, rowHint, clickedAt };
  void ask({ op: 'update', key: ledgerKey(job.portal, r.report, job.asOf), patch: { clickedAt, rowHint } }, 5_000);
  log(`${job.portal} ${r.report}: requested`);
  if (file) s.done = { report: r.report, status: QC_PORTAL_STATUS.FETCHED, file, clickedAt };
  else if (!robot.queued) s.done = { report: r.report, status: QC_PORTAL_STATUS.FAILED, message: 'exported but no file came - upload the file by hand today', clickedAt };
};

export const runPortalJob = async (job: PortalJob, log: Log, ask: AskParent, deps: PortalJobDeps = realDeps): Promise<PortalJobResult> => {
  const all = (status: PortalJobOutcome['status'], message: string): PortalJobResult => ({ portal: job.portal, outcomes: job.reports.map((r) => ({ report: r.report, status, message })) });
  const refused = deps.guard();
  if (refused) {
    log(`${job.portal}: portal robots may not run here (${refused}) - nothing opened`);
    return all(QC_PORTAL_STATUS.SKIPPED, `robots off: ${refused}`);
  }
  const robot = deps.robots[job.portal];
  const sessionFile = path.join(job.cacheDir, QC_PORTAL_SESSION_FILE[job.portal]);
  await fs.mkdir(job.outDir, { recursive: true });
  await fs.mkdir(job.cacheDir, { recursive: true });
  const browserKind = QC_PORTAL_NEEDS_NEW_HEADLESS.includes(job.portal) ? 'new' : job.browser;
  const { browser, context, page } = await deps.open(sessionFile, { browser: browserKind, light: job.light });
  const steps: Step[] = job.reports.map((r) => ({ r, entry: r.entry }));
  let codeUsedAt: string | undefined;
  try {
    try {
      codeUsedAt = (await deps.login(job.portal, page, context, job.creds, sessionFile, log, loginGate(ask))).codeUsedAt ?? undefined;
    } catch (err) {
      if (err instanceof LoginNeeded) return all(QC_PORTAL_STATUS.LOGIN_NEEDED, firstLine(err));
      throw err;
    }
    page.setDefaultTimeout(AFTER_LOGIN_TIMEOUT_MS);
    if (job.light) await skipHeavyContent(context);

    if (job.lookOnly) {
      for (const s of steps) {
        const seen = await robot.look(page, s.r, job).catch((err: unknown) => `could not look: ${firstLine(err)}`);
        log(`${job.portal} ${s.r.report} (look only): ${seen}`);
        s.done = { report: s.r.report, status: QC_PORTAL_STATUS.SKIPPED, message: `look only - ${seen}` };
      }
    } else {
      for (const s of steps) {
        if (s.r.action !== 'request') continue;
        if (job.mode !== 'full') {
          s.done = { report: s.r.report, status: QC_PORTAL_STATUS.SKIPPED, message: 'a collect-only job never requests' };
          continue;
        }
        await requestOne(page, robot, s, job, log, ask).catch(async (err: unknown) => {
          log(`${job.portal} ${s.r.report}: request failed - ${firstLine(err)}; page: ${await pageState(page)}`);
          s.done = { report: s.r.report, status: QC_PORTAL_STATUS.FAILED, message: firstLine(err), clickedAt: s.clickedAt };
        });
      }
      const until = Date.now() + job.lookMs;
      for (const s of steps) {
        if (s.done) continue;
        if (!robot.queued) {
          s.done = { report: s.r.report, status: QC_PORTAL_STATUS.FAILED, message: 'no file today - upload it by hand' };
          continue;
        }
        const got = await robot.collect(page, s.entry, s.r, job, until).catch((err: unknown) => ({ state: 'failed' as const, message: firstLine(err) }));
        if (got.state === 'ready') s.done = { report: s.r.report, status: QC_PORTAL_STATUS.FETCHED, file: got.file, clickedAt: s.clickedAt };
        else if (got.state === 'pending') s.done = { report: s.r.report, status: QC_PORTAL_STATUS.WAITING, message: got.note, clickedAt: s.clickedAt };
        else s.done = { report: s.r.report, status: QC_PORTAL_STATUS.FAILED, message: got.message, clickedAt: s.clickedAt };
        log(`${job.portal} ${s.r.report}: ${s.done.status}${s.done.message ? ` (${s.done.message})` : ''}`);
      }
    }
    await savePortalSession(context, sessionFile).catch(() => undefined);
  } finally {
    await browser.close().catch(() => undefined);
  }
  const rssMb = Math.round(process.memoryUsage().rss / 1_048_576);
  log(`${job.portal}: done (worker memory ${rssMb} MB)`);
  return {
    portal: job.portal,
    rssMb,
    outcomes: steps.map((s) => ({ ...(s.done ?? { report: s.r.report, status: QC_PORTAL_STATUS.FAILED, message: 'not finished' }), ...(codeUsedAt ? { codeUsedAt } : {}) })),
  };
};
