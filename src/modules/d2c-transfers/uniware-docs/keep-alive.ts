import { D2C_INVOICE_DOCS, ERROR_CODES } from '../../../constants';
import { LOG_SOURCE } from '../../../constants/logging';
import { AppError } from '../../../utils/AppError';
import { logError } from '../../../utils/classify-error';
import { log } from '../../../utils/logger';
import { sleep } from '../../intransit/sources/http';
import { withLock } from '../../intransit/s3/lock';
import { currentAttachMode, notifyStaleIfDue, waitingPdfCount } from './attach.service';
import { mintWithCookie, UniwareSessionStale } from './document';
import { markOk, markPing, markStale, readSession, requireCookie, SessionInfo, sessionInfo, StoredSession, withCookieSession } from './session';

/*
 * Keep-alive of the saved Uniware web login (user, 2026-12-14): where invoice PDFs are live, a mint on HEALTHCHECK_ID
 * (a read; no PO uses it) every KEEPALIVE.MINUTES keeps the login used and finds a dead one early. Skipped when a real
 * mint worked within SKIP_IF_OK_WITHIN_MS. A stale answer is confirmed by a second ping after CONFIRM_DELAY_MS before
 * the login is marked stale; busy / no answer is only noted (lastPingError), never stale. Each run ends with the stale
 * mail check (attach.service notifyStaleIfDue: only while invoice PDFs are waiting, once, then once a day).
 * Under the attach lock (never together with an attach run); a busy lock = skipped.
 */

const LOG = '[d2c-uniware-keepalive]';
const K = D2C_INVOICE_DOCS.KEEPALIVE;

/** Is a ping due (pure, tested)? A saved login not known stale, with no good use within SKIP_IF_OK_WITHIN_MS. */
export const pingDue = (s: Pick<StoredSession, 'enc' | 'stale' | 'lastOkAt'>, now: number): boolean =>
  !!s.enc && !s.stale && (!s.lastOkAt || now - Date.parse(s.lastOkAt) >= K.SKIP_IF_OK_WITHIN_MS);

type Mint = (cookie: string, identifier: string) => Promise<unknown>;
type PingResult = { kind: 'ok'; obtainedAt: string | null } | { kind: 'stale'; obtainedAt: string | null } | { kind: 'error'; obtainedAt: string | null; message: string };

export interface KeepAliveRun { skipped: string | null; pinged: boolean; outcome: 'ok' | 'stale' | 'error' | null }

/** One keep-alive run (inside the lock; tests inject mint / wait). */
export const runKeepAliveOnce = async ({ mint = mintWithCookie, wait = sleep }: { mint?: Mint; wait?: (ms: number) => Promise<void> } = {}): Promise<KeepAliveRun> => {
  const mode = currentAttachMode();
  if (!mode.live) return { skipped: mode.reason ?? 'dry run', pinged: false, outcome: null };
  const s = await readSession();
  const run: KeepAliveRun = { skipped: null, pinged: false, outcome: null };
  if (pingDue(s, Date.now())) {
    run.pinged = true;
    const ping = async (): Promise<PingResult> => {
      try {
        const obtainedAt = await withCookieSession(async () => {
          const login = await requireCookie();
          try {
            await mint(login.cookie, D2C_INVOICE_DOCS.HEALTHCHECK_ID);
          } catch (err) {
            if (err instanceof UniwareSessionStale) err.obtainedAt = login.obtainedAt;
            throw err;
          }
          return login.obtainedAt;
        });
        return { kind: 'ok', obtainedAt };
      } catch (err) {
        if (err instanceof UniwareSessionStale) return { kind: 'stale', obtainedAt: err.obtainedAt === undefined ? s.obtainedAt : err.obtainedAt };
        return { kind: 'error', obtainedAt: s.obtainedAt, message: err instanceof Error ? err.message : String(err) };
      }
    };
    let r = await ping();
    // a stale answer is confirmed once (outside the one-call-at-a-time chain)
    if (r.kind === 'stale') {
      await wait(K.CONFIRM_DELAY_MS);
      r = await ping();
    }
    run.outcome = r.kind;
    if (r.kind === 'ok') await markOk(r.obtainedAt, true);
    else if (r.kind === 'stale') {
      await markStale(r.obtainedAt);
      await markPing(r.obtainedAt, 'login expired');
    } else await markPing(r.obtainedAt, r.message);
  }
  await notifyStaleIfDue();
  return run;
};

/** A run in one server at a time, under the attach lock; busy = skipped (null). Off where the attach is not live. */
export const runUniwareKeepAlive = async (): Promise<KeepAliveRun | null> => {
  const mode = currentAttachMode();
  if (!mode.live) return { skipped: mode.reason ?? 'dry run', pinged: false, outcome: null };
  try {
    return await withLock(D2C_INVOICE_DOCS.LOCK, () => runKeepAliveOnce(), 0);
  } catch (err) {
    if (err instanceof AppError && err.code === ERROR_CODES.INTRANSIT_BUSY) return null;
    throw err;
  }
};

let timer: NodeJS.Timeout | undefined;

/** The timer (server.ts): first after FIRST_DELAY_MS, then every MINUTES. Does nothing where the attach is not live. */
export const startUniwareKeepAlive = (): { stop: () => void } => {
  let stopped = false;
  const tick = async () => {
    try {
      await runUniwareKeepAlive();
    } catch (err) {
      logError(LOG_SOURCE.APP, `${LOG} run failed (tried again next time)`, err);
    }
    if (!stopped) timer = setTimeout(() => void tick(), K.MINUTES * 60_000);
  };
  timer = setTimeout(() => void tick(), K.FIRST_DELAY_MS);
  const m = currentAttachMode();
  log.info(LOG_SOURCE.APP, `${LOG} timer on (every ${K.MINUTES} min, ${m.live ? 'live' : `off: ${m.reason ?? ''}`})`);
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
};

export interface SessionView extends SessionInfo {
  /** Invoice PDFs are put on by this server. */
  attachLive: boolean;
  /** Someone must press Connect Uniware (attach live and the login dead / none). */
  needsConnect: boolean;
  /** Invoice PDFs waiting (only counted when needsConnect). */
  waitingPdfs: number;
}

/** GET / POST /d2c-transfers/uniware-session: the login info (never the cookie) + whether PDFs wait for a Connect. */
export const uniwareSessionView = async (): Promise<SessionView> => {
  const info = await sessionInfo();
  const attachLive = currentAttachMode().live;
  const needsConnect = attachLive && (!info.connected || info.stale);
  return { ...info, attachLive, needsConnect, waitingPdfs: needsConnect ? await waitingPdfCount() : 0 };
};
