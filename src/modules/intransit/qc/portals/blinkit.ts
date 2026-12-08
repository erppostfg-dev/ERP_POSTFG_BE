import type { Page } from 'playwright';
import { QC_PORTAL_URLS } from '../../../../constants';
import { bodyText, downloadVia } from './browser';
import { blockedPage } from './login';
import { PageRobot, reportFile } from './robot';
import { BlinkitRow, blinkitTopSohId, parseBlinkitRow, pickBlinkitRow } from './rows';

/*
 * Blinkit PartnersBiz stock on hand (from the lab peek blinkit-soh.ts, 2026-11-25): Stock on Hand > "Download SOH Data"
 * only ADDS a "SOH Details Excel" row to Report Requests (ready in seconds); the file (SOH_csv-<id>.csv) comes from that
 * row's cloud icon. Blinkit GRN comes by mail (R1). Its Cloudflare check rate-limited the lab after ~6 visits in a day:
 * a block page stops the robot (login.ts marks the day), never worked around.
 */

const ROWS = `[...document.querySelectorAll('tr')].map((tr) => tr.innerText || '')`;

const readRows = async (page: Page): Promise<BlinkitRow[]> =>
  (await page.evaluate<string[]>(ROWS).catch(() => [] as string[])).map((t, i) => parseBlinkitRow(t, i)).filter((r): r is BlinkitRow => !!r);

/** Opens a page; a Cloudflare page stops the robot. */
const open = async (page: Page, url: string, waitMs: number): Promise<void> => {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(waitMs);
  const blocked = blockedPage(await bodyText(page));
  if (blocked) throw new Error(`blinkit: ${blocked} - upload the SOH file by hand today`);
};

const sinceOf = (s: string | null | undefined): number => {
  try {
    const h = JSON.parse(s ?? '') as { since?: unknown };
    if (typeof h.since === 'number') return h.since;
  } catch {
    // no hint: any SOH row
  }
  return 0;
};

export const blinkit: PageRobot = {
  queued: true,
  async prepare(page) {
    await open(page, QC_PORTAL_URLS.blinkit.requests, 5_000);
    const since = blinkitTopSohId(await readRows(page));
    await open(page, QC_PORTAL_URLS.blinkit.soh, 6_000);
    if (!(await page.getByText(/^\s*Download SOH Data\s*$/i).count())) throw new Error('blinkit: no "Download SOH Data" button on Stock on Hand');
    return JSON.stringify({ since });
  },
  async submit(page) {
    await page.getByText(/^\s*Download SOH Data\s*$/i).first().click();
    await page.waitForTimeout(3_000);
    return null;
  },
  async collect(page, entry, _r, job, untilMs) {
    const since = sinceOf(entry.rowHint);
    for (;;) {
      await open(page, QC_PORTAL_URLS.blinkit.requests, 5_000);
      const pick = pickBlinkitRow(await readRows(page), since);
      if (pick.state === 'ready') {
        const icon = page.locator('tr').nth(pick.row.index).locator('td').last().locator('[aria-label="cloud-download"], a, button, [role="button"], svg').first();
        const file = await downloadVia(page, () => icon.click(), reportFile(job, 'Blinkit_SOH.csv'));
        return { state: 'ready', file };
      }
      if (pick.state === 'failed') return { state: 'failed', message: 'Blinkit says the SOH request failed - download it there by hand, or upload the file' };
      if (Date.now() + 20_000 > untilMs) return { state: 'pending', note: pick.state === 'pending' ? 'being prepared' : 'not listed yet' };
      await page.waitForTimeout(10_000);
    }
  },
  async look(page, _r, job) {
    await open(page, QC_PORTAL_URLS.blinkit.requests, 5_000);
    const rows = await readRows(page);
    const today = rows.filter((x) => x.soh && x.day === job.asOf);
    return `${rows.length} request rows; ${today.length} SOH row(s) from today (${today.map((x) => x.status).join(', ') || 'none'})`;
  },
};
