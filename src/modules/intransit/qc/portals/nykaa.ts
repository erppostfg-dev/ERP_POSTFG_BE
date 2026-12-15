import type { Page } from 'playwright';
import { QC_PORTAL_URLS } from '../../../../constants';
import { bodyText, downloadVia } from './browser';
import { PageRobot, reportFile } from './robot';
import { NykaaRow, nykaaTopId, parseNykaaRow, pickNykaaRow } from './rows';

/*
 * Nykaa seller portal, SOH + GRN in ONE login (from the lab peek nykaa-daily.ts, 2026-12-01; plan R3):
 *   SOH: Planning > Catalogue & Inventory > Download Report > "Inventory Details" > Download Report
 *   GRN: GRN listing > Download > "Download Reports" dialog (its own default dates) > Download (the GRN Report)
 * Both only START a report: the file is downloaded from Report History (/download-history) when Complete. The robot
 * reuses a person's login (Connect Nykaa, 2026-12-14) and is visited once a build, so its job looks longer (QC_NYKAA_LOOK_MIN).
 */

const ROWS = `[...document.querySelectorAll('tbody tr')].map((tr) => tr.innerText || '')`;

const readRows = async (page: Page): Promise<NykaaRow[]> =>
  (await page.evaluate<string[]>(ROWS).catch(() => [] as string[])).map((t, i) => parseNykaaRow(t, i)).filter((r): r is NykaaRow => !!r);

const openHistory = async (page: Page): Promise<void> => {
  await page.goto(QC_PORTAL_URLS.nykaa.history, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(7_000);
};

interface Hint {
  since: number;
  from?: string;
  to?: string;
}
const hintOf = (s: string | null | undefined): Hint => {
  try {
    const h = JSON.parse(s ?? '') as Hint;
    if (typeof h.since === 'number') return h;
  } catch {
    // no hint: any row of the kind from today
  }
  return { since: 0 };
};

const kindOf = (report: string): 'soh' | 'grn' => (report === 'grn' ? 'grn' : 'soh');
const fileOf = (report: string): string => (report === 'grn' ? 'Nykaa_GRN.csv' : 'Nykaa_SOH.csv');

/** The inventory "Download Reports" dialog (opened by prepare, sent by submit). */
const inventoryDialog = (page: Page) => page.locator('div').filter({ hasText: /^Download Reports/ }).filter({ hasText: 'Inventory Details' }).last();
/** The GRN listing's dialog (has the date boxes and the SKU-wise choice). */
const grnDialog = (page: Page) => page.locator('div').filter({ has: page.locator('input[name="startDate"]') }).filter({ hasText: 'GRN SKU-Wise' }).last();

const openInventory = async (page: Page): Promise<void> => {
  await page.goto(QC_PORTAL_URLS.nykaa.inventory, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(8_000);
  if (!/catalogue/i.test(page.url())) {
    // by the menu, as a person would (lab: the menu button top left > Planning > Catalogue & Inventory)
    await page.mouse.click(32, 32);
    await page.waitForTimeout(2_000);
    await page.getByText(/^\s*Planning\s*$/).first().click().catch(() => undefined);
    await page.waitForTimeout(1_500);
    await page.getByText(/catalogu?e?\s*(&|and)?\s*inventory/i).first().click();
    await page.waitForTimeout(8_000);
  }
};

export const nykaa: PageRobot = {
  queued: true,
  async prepare(page, r) {
    await openHistory(page);
    const since = nykaaTopId(await readRows(page));
    if (r.report === 'grn') {
      await page.goto(QC_PORTAL_URLS.nykaa.grn, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(7_000);
      await page.getByText(/^\s*Download\s*$/).first().click();
      await page.waitForTimeout(2_500);
      const dlg = grnDialog(page);
      await dlg.waitFor({ timeout: 15_000 });
      const from = await dlg.locator('input[name="startDate"]').inputValue();
      const to = await dlg.locator('input[name="endDate"]').inputValue();
      return JSON.stringify({ since, from, to } satisfies Hint);
    }
    await openInventory(page);
    await page.getByRole('button', { name: /^\s*Download Report\s*$/i }).first().click();
    const inv = inventoryDialog(page);
    await inv.waitFor({ timeout: 15_000 });
    // the label text click does not pick it (lab): check the radio itself
    const radio = (await inv.getByLabel('Inventory Details').count()) ? inv.getByLabel('Inventory Details') : inv.locator('input[type="radio"]').nth(1);
    await radio.check({ force: true }).catch(async () => radio.click({ force: true }));
    await page.waitForTimeout(800);
    if (!(await inv.getByRole('button', { name: /^\s*Download Report\s*$/i }).isEnabled())) throw new Error('nykaa: Download Report stays off after choosing Inventory Details');
    return JSON.stringify({ since } satisfies Hint);
  },
  async submit(page, r) {
    if (r.report === 'grn') {
      await grnDialog(page).getByRole('button', { name: /^\s*Download\s*$/i }).first().click();
      await page.getByText(/Download in progress/i).first().waitFor({ timeout: 30_000 }).catch(() => undefined);
    } else {
      await inventoryDialog(page).getByRole('button', { name: /^\s*Download Report\s*$/i }).click();
      await page.waitForTimeout(4_000);
    }
    return null;
  },
  async collect(page, entry, r, job, untilMs) {
    const { since } = hintOf(entry.rowHint);
    const kind = kindOf(r.report);
    for (;;) {
      await openHistory(page);
      const rows = await readRows(page);
      const pick = pickNykaaRow(rows, kind, since);
      if (pick.state === 'ready') {
        const icon = page.locator('tbody tr').nth(pick.row.index).locator('td').nth(5).locator('a, button, [role="button"], svg, img').first();
        const file = await downloadVia(page, () => icon.click(), reportFile(job, fileOf(r.report)));
        return { state: 'ready', file };
      }
      if (pick.state === 'failed') return { state: 'failed', message: `Nykaa says the ${kind === 'grn' ? 'GRN' : 'inventory'} report failed - download it there by hand, or upload the file` };
      if (Date.now() + 30_000 > untilMs) return { state: 'pending', note: pick.state === 'pending' ? 'being prepared' : 'not listed yet' };
      await page.waitForTimeout(20_000);
    }
  },
  async look(page, r, job) {
    await openHistory(page);
    const rows = await readRows(page);
    const kind = kindOf(r.report);
    const today = rows.filter((x) => x.kind === kind && x.day === job.asOf);
    const shown = rows.length ? '' : ` (page: ${(await bodyText(page)).slice(0, 120)})`;
    return `${rows.length} report rows listed; ${today.length} ${kind} row(s) from today (${today.map((x) => x.status).join(', ') || 'none'})${shown}`;
  },
};
