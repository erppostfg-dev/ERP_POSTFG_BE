import path from 'path';
import type { Page, Request, Response } from 'playwright';
import type { Log } from './browser';

/*
 * TEMPORARY (test/nykaa-login-diag, 2026-12-14): the Nykaa login on the live server stays on /login after "Login to
 * Nykaa" and no code mail is sent; the build log does not say why. This records, for a login that stops, what the
 * page sent and what the site answered, the login form's state, how the browser looks to a bot check, and a
 * screenshot. Typed values are never logged: e-mail addresses and 4+ digit numbers are masked.
 */

const MAX_LINES = 25;
const BODY_CHARS = 300;

export const maskText = (s: string): string =>
  s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>').replace(/\b\d{4,}\b/g, '<n>').replace(/\s+/g, ' ').trim();

const shortUrl = (u: string): string => {
  try {
    const x = new URL(u);
    return `${x.host}${x.pathname}`;
  } catch {
    return u.slice(0, 120);
  }
};

const WATCHED = new Set(['xhr', 'fetch', 'document']);

export interface LoginDiag {
  /** Call before the login button: the form's state (no values). */
  form(emailSelector: string, buttonName: RegExp): Promise<void>;
  /** Writes everything recorded to the log and saves a screenshot next to the saved login. */
  dump(why: string): Promise<void>;
  stop(): void;
}

export const startLoginDiag = (portal: string, page: Page, log: Log, sessionFile: string): LoginDiag => {
  const lines: string[] = [];
  const add = (s: string): void => {
    lines.push(s);
    if (lines.length > MAX_LINES * 2) lines.splice(0, lines.length - MAX_LINES * 2);
  };
  const t0 = Date.now();
  const at = (): string => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
  const onResponse = (res: Response): void => {
    const req = res.request();
    if (!WATCHED.has(req.resourceType())) return;
    void (async () => {
      let body = '';
      if (req.resourceType() !== 'document' && req.method() !== 'GET') {
        body = maskText(((await res.text().catch(() => '')) || '').slice(0, BODY_CHARS));
      }
      add(`${at()} ${req.method()} ${shortUrl(req.url())} -> ${res.status()}${body ? ` body: ${body}` : ''}`);
    })();
  };
  const onFailed = (req: Request): void => {
    if (!WATCHED.has(req.resourceType())) return;
    add(`${at()} ${req.method()} ${shortUrl(req.url())} FAILED ${req.failure()?.errorText ?? ''}`);
  };
  const onConsole = (m: { type(): string; text(): string }): void => {
    if (m.type() === 'error' || m.type() === 'warning') add(`${at()} console.${m.type()}: ${maskText(m.text()).slice(0, 200)}`);
  };
  page.on('response', onResponse);
  page.on('requestfailed', onFailed);
  page.on('console', onConsole);
  const stop = (): void => {
    page.off('response', onResponse);
    page.off('requestfailed', onFailed);
    page.off('console', onConsole);
  };
  return {
    async form(emailSelector, buttonName) {
      const box = page.locator(emailSelector).first();
      const btn = page.getByRole('button', { name: buttonName }).first();
      const len = await box.inputValue({ timeout: 2_000 }).then((v) => v.length).catch(() => -1);
      const boxes = await page.locator(emailSelector).count().catch(() => -1);
      const enabled = await btn.isEnabled({ timeout: 2_000 }).catch(() => null);
      const bot = await page
        .evaluate('({ webdriver: navigator.webdriver, ua: navigator.userAgent, langs: navigator.languages.join(","), plugins: navigator.plugins.length, tz: Intl.DateTimeFormat().resolvedOptions().timeZone })')
        .catch(() => null);
      log(`${portal} diag: email boxes ${boxes}, typed length ${len}, login button enabled ${enabled}; browser ${JSON.stringify(bot)}`);
    },
    async dump(why) {
      await page.waitForTimeout(1_500);
      stop();
      log(`${portal} diag: login stopped (${maskText(why)}); network/console since the page opened (last ${MAX_LINES}):`);
      for (const l of lines.slice(-MAX_LINES)) log(`${portal} diag:   ${l}`);
      if (!lines.length) log(`${portal} diag:   (nothing - the click sent no request)`);
      const shot = path.join(path.dirname(sessionFile), `${portal}-login-stopped.png`);
      await page
        .screenshot({ path: shot, fullPage: true })
        .then(() => log(`${portal} diag: screenshot ${shot}`))
        .catch((err: unknown) => log(`${portal} diag: no screenshot (${err instanceof Error ? err.message : String(err)})`));
    },
    stop,
  };
};
