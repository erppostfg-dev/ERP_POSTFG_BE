import { describe, expect, it } from 'vitest';
import { UNSYNCED_TABLE_TITLE, whSummaryFrame, type WhSummaryRow } from '../stages/wh-summary';
import { whSummaryMail, whTotal } from '../wh-summary-mail';

const rows: WhSummaryRow[] = [
  { wh: 'MWH - Delhivery GGN', gmv: 1000.4, units: 10, cogs: 300, cogsSplit: 0.75 },
  { wh: 'D2C WH - SR & DL', gmv: 500, units: 5, cogs: 100, cogsSplit: 0.25 },
];

describe('WH summary mail: total line (user 2026-11-03)', () => {
  it('sums every column', () => {
    expect(whTotal(rows)).toEqual({ wh: 'Total', gmv: 1500.4, units: 15, cogs: 400, cogsSplit: 1 });
  });

  it('ends the HTML table and the text with the total', () => {
    const mail = whSummaryMail(rows, '2026-11-03', '42');
    const lastRow = mail.html.slice(mail.html.lastIndexOf('<tr>'));
    expect(lastRow).toContain('>Total</td>');
    expect(lastRow).toContain('>1,500</td>');
    expect(lastRow).toContain('>100.0%</td>');
    const lastLine = mail.text.split('\n').at(-1)!;
    expect(lastLine.startsWith('Total')).toBe(true);
    expect(lastLine).toMatch(/1,500\s+15\s+400\s+100\.0%$/);
  });
});

describe('WH summary: the unsynced (quarantined) stock table under the total stock (2026-12-02)', () => {
  const unsynced: WhSummaryRow[] = [
    { wh: 'MWH - Delhivery GGN', gmv: 200, units: 2, cogs: 50, cogsSplit: 1 },
    { wh: 'D2C WH - SR & DL', gmv: 0, units: 0, cogs: 0, cogsSplit: 0 },
  ];

  it('the mail carries a second table, with its own total, after the first', () => {
    const mail = whSummaryMail(rows, '2026-12-02', '7', unsynced);
    expect(mail.html.match(/<table /g)).toHaveLength(2);
    const second = mail.html.slice(mail.html.indexOf(UNSYNCED_TABLE_TITLE));
    expect(second).toContain('>Total</td>');
    expect(second.slice(second.lastIndexOf('<tr>'))).toContain('>200</td>');
    const text = mail.text.split('\n');
    expect(text.indexOf(`${UNSYNCED_TABLE_TITLE}:`)).toBeGreaterThan(text.findIndex((l) => l.startsWith('Total')));
    expect(text.at(-1)).toMatch(/^Total\s+200\s+2\s+50\s+100\.0%$/);
  });

  it('no unsynced rows: the mail is as before', () => {
    expect(whSummaryMail(rows, '2026-12-02', '7', undefined)).toEqual(whSummaryMail(rows, '2026-12-02', '7'));
    expect(whSummaryMail(rows, '2026-12-02', '7', []).html).not.toContain(UNSYNCED_TABLE_TITLE);
  });

  it('the WH_Summary sheet puts it below after a blank line, a title and the header', () => {
    const f = whSummaryFrame(rows, unsynced);
    const wh = f.get('WHs');
    expect(wh.slice(0, 2)).toEqual(['MWH - Delhivery GGN', 'D2C WH - SR & DL']);
    expect(wh.slice(2, 5)).toEqual(['', UNSYNCED_TABLE_TITLE, 'WHs']);
    expect(f.get('Units')[5]).toBe(2);
    expect(whSummaryFrame(rows).length).toBe(2);
  });
});
