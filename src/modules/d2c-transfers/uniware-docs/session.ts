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
 */

const LOG = '[d2c-uniware-session]';

interface StoredSession {
  enc: string | null;
  obtainedAt: string | null;
  obtainedBy: string | null;
  expiresHint: string | null;
  lastOkAt: string | null;
  stale: boolean;
  staleSince: string | null;
  staleNotifiedAt: string | null;
}

const EMPTY: StoredSession = { enc: null, obtainedAt: null, obtainedBy: null, expiresHint: null, lastOkAt: null, stale: false, staleSince: null, staleNotifiedAt: null };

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
}

const read = async (): Promise<StoredSession> => {
  const [row] = await AppDataSource.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [D2C_STATE_KEY.UNIWARE_WEB_SESSION]);
  return { ...EMPTY, ...jsonOf<Partial<StoredSession>>(row?.value, {}) };
};

const save = (s: StoredSession) => AppDataSource.query(
  `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), NOW())
   ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
  [D2C_STATE_KEY.UNIWARE_WEB_SESSION, JSON.stringify(s)],
);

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
  const s = await read();
  return {
    connected: !!s.enc, stale: s.stale, obtainedAt: s.obtainedAt, obtainedBy: s.obtainedBy, expiresHint: s.expiresHint, lastOkAt: s.lastOkAt,
    staleSince: s.staleSince, unavailable: unavailableReason(), host: hostOrNull(),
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
  await save({
    enc: seal(header, keyOf(env.d2c.invoiceAttach.sessionKey) as Buffer), obtainedAt: now.toISOString(), obtainedBy: by.name ?? (by.id ? `user ${by.id}` : null),
    expiresHint: new Date(now.getTime() + D2C_INVOICE_DOCS.SESSION_HOURS * 3600_000).toISOString(), lastOkAt: now.toISOString(),
    stale: false, staleSince: null, staleNotifiedAt: null,
  });
  log.info(LOG_SOURCE.APP, `${LOG} Uniware login saved by ${by.name ?? by.id ?? '-'}`);
  return sessionInfo();
};

/** The cookie for one outbound Cookie header, or UniwareSessionStale (none / marked stale / does not open). */
export const requireCookie = async (): Promise<string> => {
  const s = await read();
  const key = keyOf(env.d2c.invoiceAttach.sessionKey);
  if (!s.enc || !key) throw new UniwareSessionStale('no Uniware login saved: press Connect Uniware on D2C Transfers');
  if (s.stale) throw new UniwareSessionStale();
  const cookie = open(s.enc, key);
  if (!cookie) throw new UniwareSessionStale('the saved Uniware login cannot be read (UNIWARE_SESSION_KEY changed?): press Connect Uniware');
  return cookie;
};

/** Marks the login stale (once). Returns true when the stale notice should be mailed now (first time this period). */
export const markStale = async (): Promise<boolean> => {
  const s = await read();
  const now = new Date().toISOString();
  const tell = !s.staleNotifiedAt || (s.staleSince !== null && s.staleNotifiedAt < s.staleSince);
  await save({ ...s, stale: true, staleSince: s.stale ? s.staleSince : now, staleNotifiedAt: tell ? now : s.staleNotifiedAt });
  return tell;
};

export const markOk = async (): Promise<void> => {
  const s = await read();
  await save({ ...s, lastOkAt: new Date().toISOString() });
};

let chain: Promise<unknown> = Promise.resolve();
/** One web-login call at a time in this process (a second mint never races the first). */
export const withCookieSession = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = chain.then(fn, fn);
  chain = run.then(() => undefined, () => undefined);
  return run;
};
