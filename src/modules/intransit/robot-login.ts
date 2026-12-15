import fsp from 'fs/promises';
import path from 'path';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { ERROR_CODES, INTRANSIT_FOLDERS, INTRANSIT_SOURCE, QC_PORTAL_SESSION_FILE, QC_PORTAL_URLS } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { appError } from '../../utils/AppError';
import { log as appLog } from '../../utils/logger';
import { istToday } from './input-store';
import { reopenLoginDay } from './qc/portals/ledger';
import { Requester, RunView, startConnector } from './runs.service';
import { putCache } from './s3/caches';
import { storageOn, writeScope } from './s3/scope';
import { MYNTRA_SESSION_FILE } from './sources/myntra-partner-portal';

/*
 * A robot's login from a person's own browser (user, 2026-11-02: "tell the user to login to Myntra himself"). Myntra's
 * bot check refuses the server's own logins, so the person logs in to the portal in Chrome and the ERP Robot Login
 * extension (ERP_POSTFG_FE/extensions/erp-robot-login) hands its cookies to the In-transit page, which posts them here:
 *   POST /intransit/robots/:source/login   { cookies: chrome.cookies.Cookie[], localStorage?: [{ name, value }] }
 * Only the portal's own cookies are kept (another site's are dropped, never stored). They become the robot's saved
 * login (a Playwright storage state, as the robot writes it itself), stored where this server's robot reads it: app_state
 * with the S3 store on, else the cache folder. A GRN fetch (seconds) is started at once to prove the login.
 * Nykaa (2026-12-14, the B2B robot): its reCAPTCHA stops every server login, so a person connects the shared seller login.
 * Nykaa keeps the login in seller.nykaa.com's localStorage (`user`.token), so no cookie is taken at all (a personal
 * nykaa.com shopping login never reaches the ERP); local + session storage go into the B2B robot's own session file with
 * who connected it. No fetch is started: each report is asked for once a day, and the next build is the check.
 */

interface Portal {
  label: string;
  file: string;
  /** 'none': no cookie is kept, whatever is sent (the login is in the page's storage). */
  cookies: 'required' | 'none';
  /** Cookies of these sites (and their subdomains) are kept. */
  domains: string[];
  /** The portal's own login: without one of these cookies on loginHost the robot lands on the login page. */
  loginHost?: string;
  loginCookies?: string[];
  /** Or a login kept in localStorage: item `key` is JSON with a non-empty string `field`. */
  loginStorage?: { key: string; field: string };
  /** Storage items never kept (the CAPTCHA's own state is not carried over). */
  dropStorage?: RegExp;
  /** The page whose localStorage goes with the cookies. */
  storageOrigin: string;
  /** 'storage-state': Playwright's (Myntra's robot); 'qc-session': the B2B robot's (+ sessionStorage, who connected it). */
  format: 'storage-state' | 'qc-session';
  how: string;
  /** What the check fetch asks for (the quick file); none = stored only. */
  checkOnly?: string[];
}

const PORTALS: Partial<Record<string, Portal>> = {
  [INTRANSIT_SOURCE.MYNTRA]: {
    label: 'Myntra Partner Portal',
    file: MYNTRA_SESSION_FILE,
    cookies: 'required',
    format: 'storage-state',
    domains: ['myntra.com', 'myntrainfo.com'],
    loginHost: 'partnersapi.myntrainfo.com',
    loginCookies: ['session', 'erp.at'],
    storageOrigin: 'https://partners.myntrainfo.com',
    how: 'log in at partners.myntrainfo.com in this browser (team FBM/PPMP/MDirect), then connect again',
    checkOnly: ['grn'],
  },
  nykaa: {
    label: 'Nykaa seller portal',
    file: QC_PORTAL_SESSION_FILE.nykaa,
    cookies: 'none',
    format: 'qc-session',
    domains: [],
    loginStorage: { key: 'user', field: 'token' },
    dropStorage: /^(_grecaptcha|rc::)/,
    storageOrigin: new URL(QC_PORTAL_URLS.nykaa.login).origin,
    how: 'log in at seller.nykaa.com in this Chrome with the shared team login, then press Connect Nykaa again',
  },
};

const MAX_COOKIES = 300;
const MAX_VALUE = 8_192;
const MAX_STORAGE_ITEMS = 200;
const MAX_STORAGE_VALUE = 100_000;

export interface StorageState {
  cookies: { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None' }[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
  /** The page's sessionStorage (qc-session portals only). */
  sessionStorage?: { name: string; value: string }[];
}

type StoredItem = { name: string; value: string };

// chrome.cookies sameSite: no_restriction | lax | strict | unspecified (the browser's default, Lax)
const SAME_SITE: Record<string, 'Strict' | 'Lax' | 'None'> = { strict: 'Strict', lax: 'Lax', no_restriction: 'None', none: 'None' };

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** Posted storage items, capped, without the dropped ones. */
const itemsOf = (raw: unknown, drop?: RegExp): StoredItem[] =>
  (Array.isArray(raw) ? (raw as Record<string, unknown>[]).slice(0, MAX_STORAGE_ITEMS) : [])
    .map((i) => ({ name: str(i?.name), value: str(i?.value) }))
    .filter((i): i is StoredItem => !!i.name && i.value !== null && i.value.length <= MAX_STORAGE_VALUE && !(drop && drop.test(i.name)));

/** True when storage item `key` is JSON with a non-empty string `field`. */
const storageLoggedIn = (items: StoredItem[], rule: { key: string; field: string }): boolean => {
  const v = items.find((i) => i.name === rule.key)?.value;
  if (!v) return false;
  try {
    const f = (JSON.parse(v) as Record<string, unknown>)[rule.field];
    return typeof f === 'string' && f.trim() !== '';
  } catch {
    return false;
  }
};
const hostOf = (domain: string): string => domain.replace(/^\./, '').toLowerCase();

/** The posted cookies (and localStorage) as the robot's saved login; throws when they hold no portal login. */
export const storageStateOf = (portal: Portal, body: { cookies?: unknown; localStorage?: unknown; sessionStorage?: unknown }, now = Date.now()): StorageState => {
  if (!Array.isArray(body.cookies) || body.cookies.length > MAX_COOKIES) {
    throw appError(ERROR_CODES.INTRANSIT_LOGIN_INVALID, `cookies must be a list of at most ${MAX_COOKIES}`);
  }
  const cookies: StorageState['cookies'] = [];
  for (const raw of portal.cookies === 'none' ? [] : (body.cookies as Record<string, unknown>[])) {
    const [name, value, domain] = [str(raw?.name), str(raw?.value), str(raw?.domain)];
    if (!name || value === null || !domain || value.length > MAX_VALUE) throw appError(ERROR_CODES.INTRANSIT_LOGIN_INVALID, 'a cookie without a name, value or domain');
    const host = hostOf(domain);
    if (!portal.domains.some((d) => host === d || host.endsWith(`.${d}`))) continue; // another site's: never stored
    const expires = typeof raw.expirationDate === 'number' && raw.expirationDate > 0 ? Math.floor(raw.expirationDate) : -1;
    if (expires !== -1 && expires * 1000 <= now) continue;
    const sameSite = SAME_SITE[String(raw.sameSite ?? '').toLowerCase()] ?? 'Lax';
    cookies.push({
      name, value, domain, path: str(raw.path) || '/', expires, httpOnly: raw.httpOnly === true, secure: raw.secure === true || sameSite === 'None', sameSite,
    });
  }
  const localStorage = itemsOf(body.localStorage, portal.dropStorage);
  const loggedIn = portal.loginStorage
    ? storageLoggedIn(localStorage, portal.loginStorage)
    : cookies.some((c) => hostOf(c.domain) === portal.loginHost && (portal.loginCookies ?? []).includes(c.name));
  if (!loggedIn) throw appError(ERROR_CODES.INTRANSIT_LOGIN_MISSING, portal.label, portal.how);
  const state: StorageState = { cookies, origins: localStorage.length ? [{ origin: portal.storageOrigin, localStorage }] : [] };
  if (portal.format === 'qc-session') state.sessionStorage = itemsOf(body.sessionStorage, portal.dropStorage);
  return state;
};

/** The B2B robot's session file (browser.ts SavedSession) for a person's login. */
const qcSessionText = (portal: Portal, state: StorageState, who: Requester, nowIso: string): string =>
  JSON.stringify({
    cookies: [],
    origins: state.origins,
    sessionStorage: state.sessionStorage?.length ? { [portal.storageOrigin]: Object.fromEntries(state.sessionStorage.map((i) => [i.name, i.value])) } : {},
    savedAt: nowIso,
    connectedAt: nowIso,
    connectedBy: who.name ?? `user ${who.id}`,
  });

export interface SavedLogin {
  portal: string;
  cookies: number;
  /** The fetch started to prove the login (null when it could not start: checkError says why). */
  check: RunView | null;
  checkError: string | null;
  /** Nykaa: today's CAPTCHA stop lifted once by this login ('lifted'), or it came again after one lift ('still-blocked'). */
  blockNote: 'lifted' | 'still-blocked' | null;
}

/**
 * Store a robot's login sent from a person's browser, then start a quick fetch with it. check false (Myntra STRs'
 * Connect & run, 2026-11-27): stored only; the caller's own run proves it.
 */
export const saveRobotLogin = async (
  source: string, body: { cookies?: unknown; localStorage?: unknown; sessionStorage?: unknown }, who: Requester, check = true,
): Promise<SavedLogin> => {
  const portal = PORTALS[source];
  if (!portal) throw appError(ERROR_CODES.INTRANSIT_SOURCE_UNKNOWN, source, Object.keys(PORTALS).join(', '));
  const state = storageStateOf(portal, body);
  const now = new Date();
  const text = portal.format === 'qc-session' ? qcSessionText(portal, state, who, now.toISOString()) : JSON.stringify(state, null, 2);
  if (storageOn()) {
    await putCache(portal.file, text, writeScope());
  } else {
    const dir = path.join(path.resolve(env.intransit.dir), INTRANSIT_FOLDERS.CACHE);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, portal.file), text, 'utf8');
  }
  // counts only: a saved login is as good as the password
  const items = (state.origins[0]?.localStorage.length ?? 0) + (state.sessionStorage?.length ?? 0);
  appLog.info(LOG_SOURCE.APP, `[intransit] ${portal.label} login saved from ${who.name ?? `user ${who.id}`}'s browser (${portal.cookies === 'none' ? `${items} stored items` : `${state.cookies.length} cookies`})`);
  const saved: SavedLogin = { portal: portal.label, cookies: state.cookies.length, check: null, checkError: null, blockNote: null };
  if (portal.format === 'qc-session') {
    // a fresh login lifts today's CAPTCHA stop once (user 2026-12-14); no fetch: the next build is the check
    const blockNote = AppDataSource.isInitialized ? await reopenLoginDay('nykaa', istToday(), now.getTime()).catch(() => null) : null;
    return { ...saved, blockNote };
  }
  if (!check || !portal.checkOnly) return saved;
  try {
    return { ...saved, check: await startConnector(source, who, { only: portal.checkOnly }) };
  } catch (err) {
    return { ...saved, checkError: err instanceof Error ? err.message : String(err) };
  }
};
