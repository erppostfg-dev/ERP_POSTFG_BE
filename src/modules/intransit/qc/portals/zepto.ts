import type { Page } from 'playwright';
import { QC_PORTAL_REPORTS, QC_PORTAL_URLS } from '../../../../constants';
import { downloadVia } from './browser';
import { PageRobot, reportFile } from './robot';
import { MONTHS_LONG, monthSteps, parseZeptoRow, pickZeptoRow, ZeptoRow, zeptoIdsOf } from './rows';

/*
 * Zepto (from the lab peek zepto-report.ts, 2026-11-27): Reports > Request Report (an MUI drawer) > Report Type, for GRN
 * From / To by calendar clicks (the boxes take no typing) > Submit; the report is prepared in the list and downloaded
 * from its row when Completed. SOH = "Vendor Inventory_F" (no dates, listed by its code INVENTORY).
 */

const ROWS = `[...document.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => (td.innerText || '').trim()))`;

const readRows = async (page: Page): Promise<ZeptoRow[]> =>
  (await page.evaluate<string[][]>(ROWS).catch(() => [] as string[][])).map((cells, i) => parseZeptoRow(cells, i));

const openReports = async (page: Page): Promise<void> => {
  await page.goto(QC_PORTAL_URLS.zepto.reports, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6_000);
};

const portalNameOf = (report: string): string => QC_PORTAL_REPORTS.find((r) => r.portal === 'zepto' && r.report === report)?.portalName ?? report;

/** Open the calendar of input #id, go to the month, click the day (ISO date). */
const pickDate = async (page: Page, id: string, iso: string): Promise<void> => {
  const [y, m, d] = iso.split('-').map(Number);
  await page.locator(`input#${id}`).click();
  const cal = page.locator('.MuiDateCalendar-root, .MuiPickersLayout-root, [role="dialog"]').filter({ has: page.locator('[role="gridcell"], .MuiPickersDay-root') }).last();
  await cal.waitFor({ timeout: 10_000 });
  for (let i = 0; i < 24; i++) {
    const shown = (await cal.locator('.MuiPickersCalendarHeader-label, [class*="CalendarHeader-label"]').first().innerText()).replace(/\s+/g, ' ').trim();
    const steps = monthSteps(shown, y, m);
    if (steps === 0) break;
    await cal.getByRole('button', { name: steps < 0 ? /previous month/i : /next month/i }).click();
    await page.waitForTimeout(400);
  }
  await cal.locator('button.MuiPickersDay-root:not(.MuiPickersDay-hiddenDaySpacingFiller)', { hasText: new RegExp(`^${d}$`) }).first().click();
  await page.waitForTimeout(600);
  if (!(await page.locator(`input#${id}`).inputValue())) throw new Error(`zepto: the ${id} box stayed empty after picking ${d} ${MONTHS_LONG[m - 1]} ${y}`);
};

interface Hint {
  names: string[];
  seen: string[];
}
const hintOf = (s: string | null | undefined, report: string): Hint => {
  try {
    const h = JSON.parse(s ?? '') as Hint;
    if (Array.isArray(h.names) && Array.isArray(h.seen)) return h;
  } catch {
    // no hint: the type's name only, no row known from before
  }
  return { names: [portalNameOf(report)], seen: [] };
};

export const zepto: PageRobot = {
  queued: true,
  async prepare(page, r) {
    const type = portalNameOf(r.report);
    await openReports(page);
    const names = [type];
    await page.getByText('Request Report', { exact: true }).first().click();
    await page.waitForTimeout(2_000);
    await page.locator('div[role="combobox"]#reportType').click();
    await page.getByRole('option', { name: type, exact: true }).click();
    // the list names some types by a code (INVENTORY for Vendor Inventory_F), shown in the form once picked
    const code = (await page.locator('input[name="reportType"]').inputValue().catch(() => '')).trim();
    if (code && !names.some((n) => n.toLowerCase() === code.toLowerCase())) names.push(code);
    const seen = zeptoIdsOf(await readRows(page), names);
    await page.waitForTimeout(1_000);
    if (r.report === 'grn') {
      if (!r.entry.from || !r.entry.to) throw new Error('zepto: no GRN range to ask for');
      await pickDate(page, 'startDate', r.entry.from);
      await pickDate(page, 'endDate', r.entry.to);
    }
    return JSON.stringify({ names, seen } satisfies Hint);
  },
  async submit(page) {
    await page.getByRole('button', { name: /^\s*Submit\s*$/i }).click();
    await page.waitForTimeout(3_000);
    return null;
  },
  async collect(page, entry, r, job, untilMs) {
    const hint = hintOf(entry.rowHint, r.report);
    const range = r.report === 'grn' && entry.from && entry.to ? { from: entry.from, to: entry.to } : null;
    for (;;) {
      await openReports(page);
      const pick = pickZeptoRow(await readRows(page), { names: hint.names, seen: hint.seen, day: entry.day, range });
      if (pick.state === 'ready') {
        const row = page.locator('tbody tr').nth(pick.row.index);
        const file = await downloadVia(page, () => row.getByText('Download', { exact: true }).first().click(), reportFile(job, fileOf(r.report)));
        return { state: 'ready', file };
      }
      if (pick.state === 'failed') return { state: 'failed', message: `Zepto says the ${portalNameOf(r.report)} report failed - request it there by hand, or upload the file` };
      if (Date.now() + 20_000 > untilMs) return { state: 'pending', note: pick.state === 'pending' ? 'being prepared' : 'not listed yet' };
      await page.waitForTimeout(15_000);
    }
  },
  async look(page, r, job) {
    await openReports(page);
    const rows = await readRows(page);
    const names = [portalNameOf(r.report), ...(r.report === 'soh' ? ['INVENTORY'] : [])];
    const today = rows.filter((x) => x.created === job.asOf && x.cells.some((c) => names.map((n) => n.toLowerCase()).includes(c)));
    return `${rows.length} report rows listed; ${today.length} ${names[0]} row(s) from today (${today.map((x) => x.status).join(', ') || 'none'})`;
  },
};

const fileOf = (report: string): string => QC_PORTAL_REPORTS.find((x) => x.portal === 'zepto' && x.report === report)?.file ?? `Zepto_${report}.csv`;
