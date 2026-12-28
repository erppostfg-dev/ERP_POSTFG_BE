import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { APP_STATE_KEY, FAILURE_ALERTS, FAILURE_JOBS, MAIL_LIST, SOURCE_SYSTEM, USER_STATUS, type FailureJobKey } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { AppState, ChannelApiSync, User } from '../../entities';
import { classifyError, logError } from '../../utils/classify-error';
import { log } from '../../utils/logger';
import { getGmail } from '../email-intake/gmail.client';
import { recipientsFor, sendToList } from '../mail/mail-lists.service';
import { sendSystemNotices } from '../notices/notices.service';
import { alertPrefix, failureMessage, type FailureEvent, type FailureFacts } from './failure-message';

/*
 * Failure alerts (2026-12-28; why + rules: constants/failure-alerts.ts). The jobs are not touched: every CHECK_MS this
 * reads their stored last run (2 small queries + one 1-unit Gmail call), so a new job is one more reader here.
 * Self-healing: what must still be sent is saved BEFORE sending (`owed`), so a restart or a Gmail that is down sends it
 * later; the bell never waits for the email. A failed look is logged and the next one tries again.
 */

/** What a job's last finished run says; null = nothing to judge (never ran, running, switched off). */
export interface JobReading {
  /** Which run this is: the same run is counted once. */
  runId: string;
  at: string;
  ok: boolean;
  error: string | null;
  /** The job counts its failures itself. */
  failures?: number;
  lastOkAt?: string | null;
}

interface Owed { event: FailureEvent; facts: FailureFacts; bell: boolean; mail: boolean; mailAfter: string | null }

export interface FailureState extends FailureFacts {
  runId: string | null;
  /** When people were last told of this row of failures; null = not told. */
  toldAt: string | null;
  owed: Owed | null;
}

type States = Partial<Record<FailureJobKey, FailureState>>;
export type JobReaders = Record<FailureJobKey, () => Promise<JobReading | null>>;

const EMPTY: FailureState = { runId: null, failures: 0, since: null, lastOkAt: null, error: null, toldAt: null, owed: null };
const stateRepo = () => AppDataSource.getRepository(AppState);

/** The next state of a job and what people must hear now. Pure. */
export const nextState = (prev: FailureState, r: JobReading | null, after: number, now: Date): FailureState => {
  if (!r) return prev;
  const facts = (s: FailureState): FailureFacts => ({ failures: s.failures, since: s.since, lastOkAt: s.lastOkAt, error: s.error });
  const owe = (s: FailureState, event: FailureEvent): FailureState => ({ ...s, toldAt: event === 'recovered' ? null : now.toISOString(), owed: { event, facts: facts(s), bell: true, mail: true, mailAfter: null } });
  if (r.ok) {
    if (r.runId === prev.runId) return prev;
    const good: FailureState = { ...EMPTY, runId: r.runId, lastOkAt: r.lastOkAt ?? r.at, owed: prev.owed };
    if (!prev.toldAt) return good;
    // nobody heard of the failure (no one on the list): nothing to take back either
    if (prev.owed && prev.owed.event !== 'recovered' && prev.owed.bell && prev.owed.mail) return { ...good, owed: null };
    return { ...owe({ ...good, since: prev.since }, 'recovered'), since: null };
  }
  const next: FailureState = r.runId === prev.runId ? prev : {
    ...prev, runId: r.runId, failures: r.failures ?? prev.failures + 1, since: prev.since ?? r.at, lastOkAt: r.lastOkAt ?? prev.lastOkAt, error: r.error,
  };
  if (!next.toldAt) return next.failures >= after ? owe(next, 'failing') : next;
  // nobody heard yet (an empty list): whoever is added later gets today's facts
  if (next.owed?.bell && next.owed.mail) return { ...next, owed: { ...next.owed, facts: facts(next) } };
  if (!next.owed && now.getTime() - Date.parse(next.toldAt) >= FAILURE_ALERTS.REMIND_MS) return owe(next, 'still');
  return next;
};

// ---- what each job stored --------------------------------------------------------------------------------------------

const cleanError = (error: unknown): string => classifyError(LOG_SOURCE.APP, error instanceof Error ? error : new Error(String(error))).error.replace(/\s+/g, ' ').slice(0, FAILURE_ALERTS.ERROR_MAX);

/** A robot's last run (Channel Pulls): { startedAt, finishedAt, ok, error }. */
const robotReader = (key: string) => async (): Promise<JobReading | null> => {
  const run = (await stateRepo().findOneBy({ key }))?.value as { startedAt?: string; finishedAt?: string | null; ok?: boolean | null; error?: string | null } | undefined;
  if (!run?.startedAt || !run.finishedAt || typeof run.ok !== 'boolean') return null;
  return { runId: run.startedAt, at: run.finishedAt, ok: run.ok, error: run.ok ? null : cleanError(run.error ?? '') };
};

const amazonReader = async (): Promise<JobReading | null> => {
  const s = await AppDataSource.getRepository(ChannelApiSync).findOneBy({ connector: SOURCE_SYSTEM.AMAZON_SPAPI });
  if (!s?.lastRunAt) return null;
  const at = s.lastRunAt.toISOString();
  const ok = !s.failures;
  return { runId: at, at, ok, error: ok ? null : cleanError(s.lastError ?? ''), failures: s.failures, lastOkAt: s.lastSuccessAt?.toISOString() ?? null };
};

/** The mailbox opens with our login (1 quota unit). Only where this server reads the mailbox. */
const gmailReader = async (): Promise<JobReading | null> => {
  if (!env.pubsub.enabled) return null;
  const at = new Date().toISOString();
  try {
    await getGmail().users.getProfile({ userId: 'me' }, { timeout: FAILURE_ALERTS.GMAIL_TIMEOUT_MS });
    return { runId: at, at, ok: true, error: null };
  } catch (err) {
    return { runId: at, at, ok: false, error: cleanError(err) };
  }
};

const READERS: JobReaders = {
  'flipkart-robot': robotReader(APP_STATE_KEY.FLIPKART_ROBOT),
  'myntra-robot': robotReader(APP_STATE_KEY.MYNTRA_STR_ROBOT),
  amazon: amazonReader,
  'gmail-intake': gmailReader,
};

// ---- telling people --------------------------------------------------------------------------------------------------

/** Sends what is owed; returns what is still owed. Nobody on the list (or it is off) = kept for when there is. */
const deliver = async (key: FailureJobKey, owed: Owed, now: Date): Promise<Owed | null> => {
  const job = FAILURE_JOBS.find((j) => j.key === key);
  if (!job) return null;
  const to = await recipientsFor(MAIL_LIST.POST_FG_FAILURES);
  const emails = [...new Set([...to.to, ...to.cc, ...to.bcc].map((e) => e.toLowerCase()))];
  if (!emails.length) return owed;
  const url = job.link ? `${env.auth.redirectUrl.replace(/\/+$/, '')}${job.link}` : null;
  const msg = failureMessage(job, owed.event, owed.facts, { url, prefix: alertPrefix(env.db.name === env.pepimsSync.targetDb) });
  const left: Owed = { ...owed };
  if (left.bell) {
    try {
      const people = await AppDataSource.getRepository(User).find({ select: { id: true }, where: { email: In(emails), status: USER_STATUS.ACTIVE } });
      await sendSystemNotices(people.map((p) => p.id), msg.bell, job.link);
      left.bell = false;
    } catch (err) {
      logError(LOG_SOURCE.APP, `[failure-alerts] ${key}: bell not sent (the next look tries again)`, err);
    }
  }
  if (left.mail && (!left.mailAfter || Date.parse(left.mailAfter) <= now.getTime())) {
    try {
      await sendToList(MAIL_LIST.POST_FG_FAILURES, { subject: msg.subject, text: msg.text, html: msg.html });
      left.mail = false;
    } catch (err) {
      left.mailAfter = new Date(now.getTime() + FAILURE_ALERTS.MAIL_RETRY_MS).toISOString();
      logError(LOG_SOURCE.MAIL, `[failure-alerts] ${key}: email not sent (tried again in 30 min)`, err);
    }
  }
  if (!left.bell && !left.mail) log.info(LOG_SOURCE.APP, `[failure-alerts] ${key}: ${owed.event}, told ${emails.length} address(es)`);
  return left.bell || left.mail ? left : null;
};

const save = (states: States, now: Date) => stateRepo().save({ key: FAILURE_ALERTS.STATE_KEY, value: { ...states }, updatedAt: now });

/** One look at every job. A job that cannot be read is logged and skipped; the others go on. */
export const checkFailures = async (now = new Date(), readers: JobReaders = READERS): Promise<States> => {
  const states: States = { ...((await stateRepo().findOneBy({ key: FAILURE_ALERTS.STATE_KEY }))?.value as States | undefined) };
  let saved = JSON.stringify(states);
  const saveIfChanged = async (): Promise<void> => {
    const text = JSON.stringify(states);
    if (text === saved) return;
    await save(states, now);
    saved = text;
  };
  for (const job of FAILURE_JOBS) {
    try {
      const prev = states[job.key] ?? EMPTY;
      const next = nextState(prev, await readers[job.key](), job.after, now);
      // a working job that keeps working: nothing worth a write (its run id changes every look)
      if (!next.failures && !next.owed && !prev.failures && prev.lastOkAt && now.getTime() - Date.parse(prev.lastOkAt) < FAILURE_ALERTS.MAIL_RETRY_MS) continue;
      states[job.key] = next;
      await saveIfChanged();
      if (next.owed) {
        states[job.key] = { ...next, owed: await deliver(job.key, next.owed, now) };
        await saveIfChanged();
      }
    } catch (err) {
      logError(LOG_SOURCE.APP, `[failure-alerts] ${job.key}: not checked (the next look tries again)`, err);
    }
  }
  return states;
};

/** server.ts: a look every CHECK_MS, never two at once. Not on a laptop. */
export const startFailureAlerts = (): { stop: () => void } => {
  let busy = false;
  const tick = (): void => {
    if (busy) return;
    busy = true;
    void checkFailures()
      .catch((err: unknown) => logError(LOG_SOURCE.APP, '[failure-alerts] look failed (the next one tries again)', err))
      .finally(() => { busy = false; });
  };
  const timer = setInterval(tick, FAILURE_ALERTS.CHECK_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
};
