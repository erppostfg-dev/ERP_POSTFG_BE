import { describe, expect, it } from 'vitest';
import { instamartLoggedIn, instamartRowsOf, monthSteps, parseZeptoRow, pickInstamartRow, pickZeptoRow, shortDate, zeptoIdsOf } from '../qc/portals/rows';

// Row texts as the Zepto Reports table shows them (lab, 2026-12-01).
const ID1 = '0c652ea0-8813-7ffa-9a1b-2c3d4e5f6071';
const ID2 = '8a887df0-6993-6642-9a1b-2c3d4e5f6072';
const ID3 = '2f0020ed-660f-0d62-9a1b-2c3d4e5f6073';
const grn = (id: string, created: string, status: string, range = '03 Nov 2026 - 03 Dec 2026') => [created, id, 'GRN', range, status, 'Download'];

describe('Zepto report rows (never matched on the whole row text)', () => {
  it('parses a row', () => {
    const r = parseZeptoRow(grn(ID1, '03 Dec 2026 4:36 pm', 'Completed'), 0);
    expect(r).toMatchObject({ created: '2026-12-03', id: ID1, range: { from: '2026-11-03', to: '2026-12-03' }, status: 'completed' });
  });
  it('picks the new row: not seen before the click, the day, the range asked for, Completed', () => {
    const before = [parseZeptoRow(grn(ID2, '03 Dec 2026 9:10 am', 'Pending'), 0)];
    const seen = zeptoIdsOf(before, ['GRN']);
    const now = [parseZeptoRow(grn(ID1, '03 Dec 2026 4:36 pm', 'Completed'), 0), parseZeptoRow(grn(ID2, '03 Dec 2026 9:10 am', 'Completed'), 1)];
    const pick = pickZeptoRow(now, { names: ['GRN'], seen, day: '2026-12-03', range: { from: '2026-11-03', to: '2026-12-03' } });
    expect(pick.state).toBe('ready');
    expect(pick.state === 'ready' && pick.row.id).toBe(ID1);
  });
  it('an older row going from Pending to Completed is NOT ours', () => {
    const seen = [ID2];
    const now = [parseZeptoRow(grn(ID2, '03 Dec 2026 9:10 am', 'Completed'), 0)];
    expect(pickZeptoRow(now, { names: ['GRN'], seen, day: '2026-12-03' }).state).toBe('none');
  });
  it('the inventory report is listed by its code (INVENTORY) and has no range', () => {
    const row = parseZeptoRow(['03 Dec 2026 4:40 pm', ID3, 'INVENTORY', '-', 'Completed', 'Download'], 0);
    expect(pickZeptoRow([row], { names: ['Vendor Inventory_F', 'INVENTORY'], seen: [], day: '2026-12-03' }).state).toBe('ready');
  });
  it('a different GRN range, an earlier day, still pending, failed', () => {
    const other = parseZeptoRow(grn(ID1, '03 Dec 2026 4:36 pm', 'Completed', '01 Nov 2026 - 01 Dec 2026'), 0);
    expect(pickZeptoRow([other], { names: ['GRN'], seen: [], day: '2026-12-03', range: { from: '2026-11-03', to: '2026-12-03' } }).state).toBe('none');
    const old = parseZeptoRow(grn(ID1, '02 Dec 2026 4:36 pm', 'Completed'), 0);
    expect(pickZeptoRow([old], { names: ['GRN'], seen: [], day: '2026-12-03' }).state).toBe('none');
    expect(pickZeptoRow([parseZeptoRow(grn(ID1, '03 Dec 2026 4:36 pm', 'Pending'), 0)], { names: ['GRN'], seen: [], day: '2026-12-03' }).state).toBe('pending');
    expect(pickZeptoRow([parseZeptoRow(grn(ID1, '03 Dec 2026 4:36 pm', 'Failed'), 0)], { names: ['GRN'], seen: [], day: '2026-12-03' }).state).toBe('failed');
  });
  it('calendar month steps', () => {
    expect(monthSteps('December 2026', 2026, 11)).toBe(-1);
    expect(monthSteps('November 2026', 2026, 12)).toBe(1);
    expect(monthSteps('January 2027', 2026, 12)).toBe(-1);
    expect(monthSteps('December 2026', 2026, 12)).toBe(0);
  });
  it('short dates', () => {
    expect(shortDate('01 Dec 2026')).toBe('2026-12-01');
    expect(shortDate('5 Sept 2026 1:00 pm')).toBe('2026-09-05');
    expect(shortDate('nothing')).toBeNull();
  });
});

describe('Instamart Downloads rows (a date only, no time or id)', () => {
  const rows = [
    { index: 0, text: 'Stock On Hand 03 Dec 2026 All Download', hasDownload: false },
    { index: 1, text: 'Stock On Hand 03 Dec 2026 All Download', hasDownload: true },
    { index: 2, text: 'Goods Received 03 Dec 2026 All Download', hasDownload: true },
    { index: 3, text: 'Stock On Hand 02 Dec 2026 All Download', hasDownload: true },
  ];
  it("today's newest ready Stock On Hand row; yesterday's never", () => {
    expect(pickInstamartRow(rows, '2026-12-03')?.index).toBe(1);
    expect(pickInstamartRow(rows.slice(2), '2026-12-03')).toBeNull();
    expect(instamartRowsOf(rows, '2026-12-03')).toBe(2);
  });
  it('logged in only with the Supply Portal sidebar; /account-select and "Session expired" are logged out', () => {
    expect(instamartLoggedIn('https://partner.instamart.in/im-vendor/home', 'Goods Received Stock On Hand Downloads')).toBe(true);
    expect(instamartLoggedIn('https://partner.instamart.in/account-select', 'Pep Technologies Hyphen mCaffeine')).toBe(false);
    expect(instamartLoggedIn('https://partner.instamart.in/im-vendor/home', 'Stock On Hand Downloads Session expired Log in again')).toBe(false);
    expect(instamartLoggedIn('https://partner.instamart.in/login', '')).toBe(false);
  });
});
