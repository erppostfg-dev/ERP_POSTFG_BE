import type { Page } from 'playwright';
import { QC_PORTAL_URLS } from '../../../../constants';
import { bodyText, downloadVia } from './browser';
import { PageRobot, reportFile } from './robot';

/*
 * Purplle GRN (from the lab peek purplle-grn.ts, 2026-11-27): the Invoice view (/vda?tab=for_verification) > "PO" level
 * > Export to Excel > "Select Date Range" (two date boxes) > Apply & Export: the click hands over the xlsx (header on
 * line 5). No report list, so the Export is pressed at most once a day (the ledger); no file = upload by hand.
 */

const EXPORT_WAIT_MS = 180_000;

const openPoLevel = async (page: Page): Promise<void> => {
  await page.goto(QC_PORTAL_URLS.purplle.grn, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(10_000);
  await page.locator('button').filter({ hasText: /^\s*PO\s*$/ }).first().click();
  await page.waitForTimeout(8_000);
};

const dialog = (page: Page) => page.locator('[role="dialog"], [class*="modal" i]').filter({ hasText: 'Select Date Range' }).last();

export const purplle: PageRobot = {
  queued: false,
  async prepare(page, r) {
    if (!r.entry.from || !r.entry.to) throw new Error('purplle: no GRN range to ask for');
    await openPoLevel(page);
    await page.locator('button').filter({ hasText: /^\s*Export to Excel\s*$/i }).first().click();
    const box = dialog(page);
    await box.waitFor({ timeout: 15_000 });
    const inputs = box.locator('input');
    await inputs.nth(0).fill(r.entry.from);
    await inputs.nth(1).fill(r.entry.to);
    const shown = `${await inputs.nth(0).inputValue()} - ${await inputs.nth(1).inputValue()}`;
    return (/Total Count:\s*\d+/.exec(await bodyText(page))?.[0] ?? '') + ` range ${shown}`;
  },
  async submit(page, r, job) {
    const button = dialog(page).locator('button').filter({ hasText: /Apply\s*&\s*Export/i }).first();
    return downloadVia(page, () => button.click(), reportFile(job, r.entry.report === 'grn' ? 'Purplle_GRN.csv' : 'Purplle.csv'), EXPORT_WAIT_MS).catch(() => null);
  },
  async collect() {
    return { state: 'failed', message: 'Purplle hands its file over at the Export click only - upload it by hand today' };
  },
  async look(page) {
    await openPoLevel(page);
    const count = /Total Count:\s*\d+/.exec(await bodyText(page))?.[0] ?? 'no count shown';
    const exportButton = await page.locator('button').filter({ hasText: /^\s*Export to Excel\s*$/i }).count();
    return `PO level open (${count}); Export to Excel ${exportButton ? 'there' : 'NOT found'}`;
  },
};
