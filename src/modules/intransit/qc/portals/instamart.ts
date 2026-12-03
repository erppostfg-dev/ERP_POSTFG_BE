import type { Page } from 'playwright';
import { QC_PORTAL_URLS } from '../../../../constants';
import { downloadVia } from './browser';
import { PageRobot, reportFile } from './robot';
import { InstamartRow, instamartRowsOf, pickInstamartRow } from './rows';

/*
 * Instamart Supply Portal stock on hand (from the lab peeks instamart-bulk.ts / instamart-fetch-soh.ts, 2026-12-01):
 * Stock On Hand > Bulk Download queues a report in Downloads (~1 min); it is downloaded from the newest ready
 * "Stock On Hand" row of the day there. Instamart GRN comes by mail (R1).
 */

const ROWS = `[...document.querySelectorAll('tbody tr')].map((tr) => ({
  text: (tr.innerText || '').replace(/\\s+/g, ' ').trim(),
  hasDownload: [...tr.querySelectorAll('*')].some((e) => e.children.length === 0 && /^\\s*Download\\s*$/i.test(e.textContent || '')),
}))`;

const readRows = async (page: Page): Promise<InstamartRow[]> =>
  (await page.evaluate<{ text: string; hasDownload: boolean }[]>(ROWS).catch(() => [] as { text: string; hasDownload: boolean }[])).map((r, index) => ({ ...r, index }));

const openDownloads = async (page: Page): Promise<void> => {
  await page.goto(QC_PORTAL_URLS.instamart.downloads, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(9_000);
};

export const instamart: PageRobot = {
  queued: true,
  async prepare(page) {
    await page.getByText(/^\s*Stock On Hand\s*$/i).first().click({ timeout: 8_000 });
    await page.waitForTimeout(9_000);
    if (!(await page.getByText(/^\s*Bulk Download\s*$/i).count())) throw new Error('instamart: no Bulk Download button on Stock On Hand');
    return '';
  },
  async submit(page, _r, job) {
    // usually queued in Downloads; a file handed over at once is taken too
    const file = await downloadVia(page, () => page.getByText(/^\s*Bulk Download\s*$/i).first().click(), reportFile(job, 'Instamart_SOH.csv'), 20_000).catch(() => null);
    await page.keyboard.press('Escape').catch(() => undefined);
    return file;
  },
  async collect(page, entry, _r, job, untilMs) {
    for (;;) {
      await openDownloads(page);
      const rows = await readRows(page);
      const row = pickInstamartRow(rows, entry.day);
      if (row) {
        const tr = page.locator('tbody tr').nth(row.index);
        const file = await downloadVia(page, () => tr.getByText(/^\s*Download\s*$/i).first().click(), reportFile(job, 'Instamart_SOH.csv'));
        return { state: 'ready', file };
      }
      if (Date.now() + 25_000 > untilMs) return { state: 'pending', note: `${instamartRowsOf(rows, entry.day)} Stock On Hand row(s) of the day, none ready` };
      await page.waitForTimeout(15_000);
    }
  },
  async look(page, _r, job) {
    await openDownloads(page);
    const rows = await readRows(page);
    const ready = pickInstamartRow(rows, job.asOf);
    return `${rows.length} download rows; ${instamartRowsOf(rows, job.asOf)} Stock On Hand row(s) from today${ready ? ', one ready' : ''}`;
  },
};
