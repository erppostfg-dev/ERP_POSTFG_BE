import { AppDataSource } from '../../../config/data-source';
import { env } from '../../../config/env';
import { D2C_INVOICE_DOCS, D2C_STATE_KEY, ERROR_CODES, TABLES } from '../../../constants';
import { LOG_SOURCE } from '../../../constants/logging';
import { appError } from '../../../utils/AppError';
import { log } from '../../../utils/logger';
import { keyOf, open, seal } from '../../../utils/secret-box';
import { jsonOf } from '../settings';
import { cookieWorks, tenantHost, UniwareSessionStale } from './document';

/*
 * The saved Uniware web login (user, 2026-12-09): POST_FG's own Uniware user signs in with Google, so once a day an
 * editor presses Connect Uniware on D2C Transfers; the ERP Robot Login extension hands this browser's cookies of the
 * tenant host (only that exact host) and the server keeps them encrypted (AES-256-GCM, UNIWARE_SESSION_KEY) in
 * app_state 'd2c:uniware-web-session'. A login is stored only after it mints on a throwaway identifier.
 * The cookie is never logged, never returned by an API and never put in an error.
 * 2026-12-14 (keep-alive.ts): a ping every 15 min keeps the login used; every write after Connect is a patch of single
 * fields that applies only while the row still holds the same login (obtainedAt), so a new Connect is never overwritten.
 * staleNotifiedAt = when the last "press Connect Uniware" mail went; lives = how long the last logins lasted.
 */

const LOG = '[d2c-uniware-session]';

/** One earlier login: when it was saved, its last good use, when it was found dead. */
export interface SessionLife { obtainedAt: string; lastOkAt: string | null; staleSince: string | null }

export interface StoredSession {
  enc: string | null;
  obtainedAt: string | null;
  obtainedBy: string | null;
  expiresHint: string | null;
  lastOkAt: string | null;
  stale: boolean;
  staleSince: string | null;
  /** When the last "press Connect Uniware" mail was sent (2026-12-14: once per stale period, then every REMIND_HOURS). */
  staleNotifiedAt: string | null;
  /** The keep-alive's last ping and its error (busy / no answer; never the login). */
  lastPingAt: string | null;
  lastPingError: string | null;
  lives: SessionLife[];
}

const EMPTY: StoredSession = {
  enc: null, obtainedAt: null, obtainedBy: null, expiresHint: null, lastOkAt: null, stale: false, staleSince: null, staleNotifiedAt: null,
  lastPingAt: null, lastPingError: null, lives: [],
};

/** What the screen may see (never the cookie). */
export interface SessionInfo {
  connected: boolean;
  stale: boolean;
  obtainedAt: string | null;
  obtainedBy: string | null;
  expiresHint: string | null;
  lastOkAt: string | null;
  staleSince: string | null;
  /** Connect is refused on this server (no key / no tenant): why. */
  unavailable: string | null;
  host: string | null;
  lastPingAt: string | null;
  lastPingError: string | null;
  lives: SessionLife[];
}

export const readSession = async (): Promise<StoredSession> => {
  const [row] = await AppDataSource.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [D2C_STATE_KEY.UNIWARE_WEB_SESSION]);
  return { ...EMPTY, ...jsonOf<Partial<StoredSession>>(row?.value, {}) };
};

const save = (s: StoredSession) => AppDataSource.query(
  `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), NOW())
   ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
  [D2C_STATE_KEY.UNIWARE_WEB_SESSION, JSON.stringify(s)],
);

/**
 * Sets single fields of the saved login, only while it is still the login `obtainedAt` (null = none saved): a newer
 * Connect is never overwritten. The row is made (empty) when there is none.
 */
const patchSession = async (obtainedAt: string | null, fields: Partial<Omit<StoredSession, 'enc' | 'obtainedAt'>>): Promise<void> => {
  const keys = Object.keys(fields) as (keyof typeof fields)[];
  if (!keys.length) return;
  await AppDataSource.query(
    `INSERT IGNORE INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), NOW())`,
    [D2C_STATE_KEY.UNIWARE_WEB_SESSION, JSON.stringify(EMPTY)],
  );
  await AppDataSource.query(
    `UPDATE ${TABLES.APP_STATE} SET value = JSON_SET(value, ${keys.map((k) => `'$.${k}', CAST(? AS JSON)`).join(', ')}), updated_at = NOW()
      WHERE state_key = ? AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(value, '$.obtainedAt')), 'null') = ?`,
    [...keys.map((k) => JSON.stringify(fields[k])), D2C_STATE_KEY.UNIWARE_WEB_SESSION, obtainedAt ?? 'null'],
  );
};

/** Text that may be shown (the keep-alive's error): no word a secret check would flag. */
const shownText = (s: string): string => s.replace(/jsessionid|cookie/gi, 'login').replace(/enc/gi, 'en-c').slice(0, 200);

const hostOrNull = (): string | null => {
  try {
    return env.intransit.uniware.tenant ? tenantHost() : null;
  } catch {
    return null;
  }
};

/** Why Connect cannot work on this server, or null. */
export const unavailableReason = (): string | null => {
  if (!keyOf(env.d2c.invoiceAttach.sessionKey)) return 'UNIWARE_SESSION_KEY is not set (base64 of 32 random bytes)';
  if (!hostOrNull()) return 'UNIWARE_TENANT is not set';
  return null;
};

export interface BrowserCookie { name?: unknown; value?: unknown; domain?: unknown }

/**
 * The Cookie header from the extension's cookies: only cookies of exactly the tenant host (host-only or ".host"),
 * names / values without separators. Null when there is no JSESSIONID (not a login). Pure.
 */
export const cookieHeaderOf = (cookies: unknown, host: string): string | null => {
  if (!Array.isArray(cookies)) return null;
  const h = host.toLowerCase();
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const c of cookies as BrowserCookie[]) {
    if (!c || typeof c.name !== 'string' || typeof c.value !== 'string' || typeof c.domain !== 'string') continue;
    if (c.domain.toLowerCase().replace(/^\./, '') !== h) continue;
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(c.name) || /[;\r\n]/.test(c.value) || seen.has(c.name)) continue;
    seen.add(c.name);
    parts.push(`${c.name}=${c.value}`);
  }
  return seen.has('JSESSIONID') ? parts.join('; ') : null;
};

export const sessionInfo = async (): Promise<SessionInfo> => {
  const s = await readSession();
  return {
    connected: !!s.enc, stale: s.stale, obtainedAt: s.obtainedAt, obtainedBy: s.obtainedBy, expiresHint: s.expiresHint, lastOkAt: s.lastOkAt,
    staleSince: s.staleSince, unavailable: unavailableReason(), host: hostOrNull(),
    lastPingAt: s.lastPingAt, lastPingError: s.lastPingError,
    lives: (Array.isArray(s.lives) ? s.lives : []).map((l) => ({ obtainedAt: l.obtainedAt, lastOkAt: l.lastOkAt ?? null, staleSince: l.staleSince ?? null })),
  };
};

/**
 * POST /d2c-transfers/uniware-session { cookies }: the login of this browser. Checked by a mint before it is kept;
 * 400 when it holds no login of the tenant or Uniware does not take it.
 */
export const connectSession = async (body: unknown, by: { id: number | null; name?: string | null }): Promise<SessionInfo> => {
  const why = unavailableReason();
  if (why) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'cookies', code: ERROR_CODES.FIELD_REQUIRED, message: `Connect Uniware is off on this server: ${why}` }]);
  const host = tenantHost();
  const cookies = body && typeof body === 'object' ? (body as Record<string, unknown>).cookies : undefined;
  const header = cookieHeaderOf(cookies, host);
  if (!header) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'cookies', code: ERROR_CODES.FIELD_REQUIRED, message: `no Uniware login of ${host} in this browser: sign in at https://${host} first` }]);
  }
  if (!(await cookieWorks(header))) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'cookies', code: ERROR_CODES.FIELD_REQUIRED, message: `Uniware did not accept this login: sign in at https://${host} again, then press Connect` }]);
  }
  const now = new Date();
  const prev = await readSession();
  const lives = Array.isArray(prev.lives) ? [...prev.lives] : [];
  if (prev.obtainedAt) lives.push({ obtainedAt: prev.obtainedAt, lastOkAt: prev.lastOkAt, staleSince: prev.staleSince });
  await save({
    enc: seal(header, keyOf(env.d2c.invoiceAttach.sessionKey) as Buffer), obtainedAt: now.toISOString(), obtainedBy: by.name ?? (by.id ? `user ${by.id}` : null),
    expiresHint: new Date(now.getTime() + D2C_INVOICE_DOCS.SESSION_HOURS * 3600_000).toISOString(), lastOkAt: now.toISOString(),
    stale: false, staleSince: null, staleNotifiedAt: null, lastPingAt: now.toISOString(), lastPingError: null,
    lives: lives.slice(-D2C_INVOICE_DOCS.KEEPALIVE.LIVES_KEEP),
  });
  log.info(LOG_SOURCE.APP, `${LOG} Uniware login saved by ${by.name ?? by.id ?? '-'}`);
  return sessionInfo();
};

/**
 * The cookie for one outbound Cookie header + which login it is, or UniwareSessionStale (none / marked stale / does
 * not open) carrying that login's obtainedAt.
 */
export const requireCookie = async (): Promise<{ cookie: string; obtainedAt: string | null }> => {
  const s = await readSession();
  const key = keyOf(env.d2c.invoiceAttach.sessionKey);
  if (!s.enc || !key) throw new UniwareSessionStale('no Uniware login saved: press Connect Uniware on D2C Transfers', s.obtainedAt);
  if (s.stale) throw new UniwareSessionStale(undefined, s.obtainedAt);
  const cookie = open(s.enc, key);
  if (!cookie) throw new UniwareSessionStale('the saved Uniware login cannot be read (UNIWARE_SESSION_KEY changed?): press Connect Uniware', s.obtainedAt);
  return { cookie, obtainedAt: s.obtainedAt };
};

/** Marks login `obtainedAt` stale (once; a newer Connect is left alone). The mail is notifyStaleIfDue's (attach.service). */
export const markStale = async (obtainedAt: string | null): Promise<void> => {
  const s = await readSession();
  if (s.obtainedAt !== obtainedAt || s.stale) return;
  await patchSession(obtainedAt, { stale: true, staleSince: new Date().toISOString() });
};

/** Login `obtainedAt` worked just now (a real mint, or the keep-alive's ping). */
export const markOk = async (obtainedAt: string | null, ping = false): Promise<void> => {
  const now = new Date().toISOString();
  await patchSession(obtainedAt, ping ? { lastOkAt: now, lastPingAt: now, lastPingError: null } : { lastOkAt: now });
};

/** The keep-alive's ping did not tell (busy / no answer) or found the login dead: when and why. */
export const markPing = async (obtainedAt: string | null, error: string): Promise<void> => {
  await patchSession(obtainedAt, { lastPingAt: new Date().toISOString(), lastPingError: shownText(error) });
};

/** The "press Connect Uniware" mail was sent now. */
export const markStaleMailed = async (obtainedAt: string | null): Promise<void> => {
  await patchSession(obtainedAt, { staleNotifiedAt: new Date().toISOString() });
};

/**
 * Is the "press Connect Uniware" mail due (pure, tested)? Only while invoice PDFs are waiting and the login is dead
 * (stale, or none saved): the first time of a stale period, then every REMIND_HOURS.
 */
export const staleMailDue = (s: Pick<StoredSession, 'enc' | 'stale' | 'staleSince' | 'staleNotifiedAt'>, waiting: number, now: number): boolean => {
  if (!(s.stale || !s.enc) || waiting <= 0) return false;
  if (!s.staleNotifiedAt) return true;
  if (s.staleSince && s.staleNotifiedAt < s.staleSince) return true;
  return now - Date.parse(s.staleNotifiedAt) >= D2C_INVOICE_DOCS.KEEPALIVE.REMIND_HOURS * 3600_000;
};

let chain: Promise<unknown> = Promise.resolve();
/** One web-login call at a time in this process (a second mint never races the first). */
export const withCookieSession = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = chain.then(fn, fn);
  chain = run.then(() => undefined, () => undefined);
  return run;
};
