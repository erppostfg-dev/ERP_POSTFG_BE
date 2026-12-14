import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { AppDataSource } from '../../../../config/data-source';
import { env, PROD_DATABASE } from '../../../../config/env';
import { QC_PORTAL_URLS, TABLES } from '../../../../constants';
import { blockedPage } from './login';
import { startLoginDiag } from './login-diag';
import { bodyText, openPortalBrowser, pageState } from './browser';

/*
 * TEMPORARY (test/nykaa-login-diag, 2026-12-14): the Nykaa login test on the DEV server, so prod is not touched.
 * On prod the click on "Login to Nykaa" stays on /login and no code mail is sent. This does only that step, the way
 * the robot does it (new headless, fresh browser), from an AWS server like prod:
 *   opens seller.nykaa.com/login > types the login e-mail > clicks "Login to Nykaa" > waits 30 s for the code page.
 * It never types a code or requests a report. Reaching the code page means Nykaa mails a code (one of its ~5
 * logins a day). Refused against the prod database, and at most once an hour. The result is kept in app_state.
 */

const KEY = 'diag:nykaa-probe';
const MIN_GAP_MS = 60 * 60_000;

export interface ProbeResult {
  startedAt: string;
  finishedAt: string | null;
  outcome: 'running' | 'code-page' | 'stayed-on-login' | 'blocked' | 'error';
  lines: string[];
  /** JPEG, base64. */
  shot: string | null;
}

const read = async (): Promise<ProbeResult | null> => {
  const [row] = (await AppDataSource.query(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [KEY])) as { value: unknown }[];
  if (!row) return null;
  const v = row.value;
  return (typeof v === 'string' ? JSON.parse(v) : Buffer.isBuffer(v) ? JSON.parse(v.toString('utf8')) : v) as ProbeResult;
};

const write = async (r: ProbeResult): Promise<void> => {
  await AppDataSource.query(
    `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = NOW()`,
    [KEY, JSON.stringify(r)],
  );
};

export const nykaaProbeResult = read;

/** Why the test may not start now, or null. */
export const probeRefusal = async (): Promise<string | null> => {
  if (env.db.name.trim() === PROD_DATABASE) return 'this is the live (prod) database - the test runs on dev only';
  if (!env.intransit.qcRobots.nykaa.user) return 'NYKAA_USER is not set on this server';
  const last = await read();
  if (last?.outcome === 'running' && Date.now() - Date.parse(last.startedAt) < 5 * 60_000) return 'a test is running now';
  if (last && Date.now() - Date.parse(last.startedAt) < MIN_GAP_MS) return `the last test was at ${last.startedAt} - at most one an hour (Nykaa allows ~5 logins a day)`;
  return null;
};

const run = async (r: ProbeResult): Promise<void> => {
  const log = (s: string): void => {
    r.lines.push(s);
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nykaa-probe-'));
  const { browser, page } = await openPortalBrowser(null, { browser: 'new', light: false });
  try {
    log(`browser ${browser.version()} (new headless), server ${os.hostname()}`);
    const diag = startLoginDiag('nykaa', page, log, path.join(dir, 'session.json'));
    await page.goto(QC_PORTAL_URLS.nykaa.login, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3_000);
    const blocked = blockedPage(await bodyText(page));
    if (blocked) {
      r.outcome = 'blocked';
      log(`login page: ${blocked}`);
      await diag.dump(blocked);
      return;
    }
    log(`login page: ${await pageState(page)}`);
    await page.locator('input[name="email"]').fill(env.intransit.qcRobots.nykaa.user);
    await diag.form('input[name="email"]', /Login to Nykaa/i);
    await page.getByRole('button', { name: /Login to Nykaa/i }).click();
    const moved = await page.waitForURL(/\/auth\/verify/, { timeout: 30_000 }).then(() => true, () => false);
    if (moved) {
      r.outcome = 'code-page';
      log('the code page opened: Nykaa accepted the click and mailed a code (not used)');
      diag.stop();
      await page.waitForTimeout(1_500);
    } else {
      r.outcome = 'stayed-on-login';
      log(`after 30 s: ${await pageState(page)}`);
      await diag.dump('still on the login page 30 s after the click');
    }
  } finally {
    r.shot = await page.screenshot({ type: 'jpeg', quality: 55 }).then((b) => b.toString('base64'), () => null);
    await browser.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
};

/** Starts the test in the background; the page shows the result when it is kept. */
export const startNykaaProbe = async (): Promise<void> => {
  const r: ProbeResult = { startedAt: new Date().toISOString(), finishedAt: null, outcome: 'running', lines: [], shot: null };
  await write(r);
  void run(r)
    .catch((err: unknown) => {
      r.outcome = 'error';
      r.lines.push(`stopped: ${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => {
      r.finishedAt = new Date().toISOString();
      void write(r).catch(() => undefined);
    });
};

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);

/** The page the link shows. */
export const probePage = (r: ProbeResult | null, note: string | null): string => {
  const head = `<!doctype html><meta charset="utf-8"><title>Nykaa login test (dev)</title>${r?.outcome === 'running' ? '<meta http-equiv="refresh" content="10">' : ''}`;
  const style = '<style>body{font:14px system-ui,sans-serif;margin:16px;max-width:1100px}pre{white-space:pre-wrap;background:#f4f4f4;padding:10px}img{max-width:100%;border:1px solid #ccc}</style>';
  const body = [
    '<h2>Nykaa login test (dev server only)</h2>',
    note ? `<p><b>${esc(note)}</b></p>` : '',
    r ? `<p>Started ${esc(r.startedAt)} - finished ${esc(r.finishedAt ?? '(running, refreshes every 10 s)')} - <b>result: ${esc(r.outcome)}</b></p>` : '<p>No test yet.</p>',
    r ? `<pre>${esc(r.lines.join('\n'))}</pre>` : '',
    r?.shot ? `<img alt="screenshot" src="data:image/jpeg;base64,${r.shot}">` : '',
  ].join('');
  return head + style + body;
};
