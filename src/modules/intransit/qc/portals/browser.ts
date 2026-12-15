import fs from 'fs/promises';
import type { Browser, BrowserContext, Page } from 'playwright';
import { LIGHT_ARGS } from '../../sources/robot-files';
import { onWorkerStop } from '../../worker-stop';

/*
 * The B2B portal robots' browser (from the lab, 2026-12-03), set up like the Seller Hub robot: automation flags hidden,
 * a normal Chrome user agent, one context and one page. The saved login (cookies, localStorage, IndexedDB and
 * sessionStorage, + savedAt) is read from and written to the job's cache folder; runs.service stores it back.
 */

export type Log = (line: string) => void;

const STEP_TIMEOUT_MS = 60_000;

export interface SavedSession {
  savedAt?: string;
  sessionStorage?: Record<string, Record<string, string>>;
  /** A person's login (Connect Nykaa, 2026-12-14): who connected it and when, when it last worked, when it stopped. */
  connectedAt?: string;
  connectedBy?: string;
  workedAt?: string;
  deadAt?: string;
}

const readSaved = async (file: string): Promise<SavedSession> => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as SavedSession;
  } catch {
    return {};
  }
};

/** When the saved login was written (ms), or null when there is none. */
export const sessionSavedAt = async (file: string): Promise<number | null> => {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  if (!text) return null;
  try {
    const at = Date.parse((JSON.parse(text) as SavedSession).savedAt ?? '');
    return Number.isFinite(at) ? at : 0;
  } catch {
    return null;
  }
};

export const openPortalBrowser = async (
  sessionFile: string | null, o: { browser: 'new' | 'shell'; light: boolean },
): Promise<{ browser: Browser; context: BrowserContext; page: Page }> => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    headless: true,
    // 'new': Chrome's new headless (the full browser, hidden), which looks like a normal browser to bot checks
    ...(o.browser === 'new' ? { channel: 'chromium' } : {}),
    ignoreDefaultArgs: ['--enable-automation'],
    // --disable-dev-shm-usage: Docker's 64 MB /dev/shm is too small for Chromium
    args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage', '--disable-gpu', ...(o.light ? LIGHT_ARGS : [])],
  });
  // Stop on the page: the browser closes before the worker exits
  browser.on('disconnected', onWorkerStop(() => browser.close()));
  const platform = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  const major = browser.version().split('.')[0];
  const text = sessionFile ? await fs.readFile(sessionFile, 'utf8').catch(() => null) : null;
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: { width: 1500, height: 900 },
    userAgent: `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    storageState: text && sessionFile ? sessionFile : undefined,
  });
  context.setDefaultTimeout(STEP_TIMEOUT_MS);
  // sessionStorage is not in Playwright's storage state: put back what was kept, before any page script, same site only
  const kept = text ? (JSON.parse(text) as SavedSession).sessionStorage : undefined;
  if (kept && Object.keys(kept).length) {
    await context.addInitScript((byOrigin: Record<string, Record<string, string>>) => {
      // runs in the page (string-free so the server's tsconfig needs no DOM types)
      const g = globalThis as unknown as { location: { origin: string }; sessionStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void } };
      const items = byOrigin[g.location.origin];
      if (!items) return;
      for (const [k, v] of Object.entries(items)) if (g.sessionStorage.getItem(k) === null) g.sessionStorage.setItem(k, v);
    }, kept);
  }
  const page = await context.newPage();
  return { browser, context, page };
};

const SESSION_STORAGE = `({ origin: location.origin, items: Object.fromEntries(Object.entries(sessionStorage)) })`;

/** Saves the login: cookies, localStorage, IndexedDB, the open pages' sessionStorage, and when. A person's login keeps who connected it, and it worked now. */
export const savePortalSession = async (context: BrowserContext, file: string): Promise<void> => {
  const before = await readSaved(file);
  const now = new Date().toISOString();
  const person = before.connectedAt ? { connectedAt: before.connectedAt, connectedBy: before.connectedBy, workedAt: now } : {};
  const state = await context.storageState({ indexedDB: true });
  const keptStorage: Record<string, Record<string, string>> = {};
  for (const page of context.pages()) {
    const got = await page.evaluate<{ origin: string; items: Record<string, string> }>(SESSION_STORAGE).catch(() => null);
    if (got && got.origin.startsWith('http') && Object.keys(got.items).length) keptStorage[got.origin] = { ...keptStorage[got.origin], ...got.items };
  }
  await fs.writeFile(file, JSON.stringify({ ...state, sessionStorage: keptStorage, savedAt: now, ...person }), 'utf8');
};

/** A person's login that no longer works: the token is dropped, who connected it and when it stopped are kept. */
export const markLoginDead = async (file: string, nowIso = new Date().toISOString()): Promise<void> => {
  const before = await readSaved(file);
  const dead: SavedSession & { cookies: []; origins: [] } = {
    cookies: [], origins: [], connectedAt: before.connectedAt, connectedBy: before.connectedBy, ...(before.workedAt ? { workedAt: before.workedAt } : {}), deadAt: nowIso,
  };
  await fs.writeFile(file, JSON.stringify(dead), 'utf8');
};

/** Where the browser was and what it showed (nobody sees a headless window). Never includes typed values. */
export const pageState = async (page: Page): Promise<string> => {
  const title = await page.title().catch(() => '');
  const text = ((await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '')) || '').replace(/\s+/g, ' ').trim();
  return `${page.url()} "${title}" - ${text.slice(0, 300) || '(no text)'}`;
};

export const bodyText = async (page: Page): Promise<string> =>
  ((await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '')) || '').replace(/\s+/g, ' ').trim();

/**
 * Clicks and saves the file it hands over (a download on the page, or in a tab it opens - Zepto's Download opens one)
 * as `<outBase><ext>`; tabs it opened are closed. Throws when no file comes within `timeoutMs`.
 */
export const downloadVia = async (page: Page, click: () => Promise<void>, outBase: string, timeoutMs = 60_000): Promise<string> => {
  const context = page.context();
  const popup = context.waitForEvent('page', { timeout: timeoutMs }).catch(() => null);
  const onPage = page.waitForEvent('download', { timeout: timeoutMs }).catch(() => null);
  await click();
  const inTab = popup.then((p) => (p ? p.waitForEvent('download', { timeout: timeoutMs }).catch(() => null) : null));
  const file = (await Promise.race([onPage, inTab])) ?? (await onPage) ?? (await inTab);
  for (const p of context.pages()) if (p !== page) await p.close().catch(() => undefined);
  if (!file) throw new Error(`no file came within ${Math.round(timeoutMs / 1000)} s`);
  const ext = (/\.[A-Za-z0-9]{2,5}$/.exec(file.suggestedFilename())?.[0] ?? '.csv').toLowerCase();
  const out = `${outBase}${ext}`;
  await file.saveAs(out);
  return out;
};
