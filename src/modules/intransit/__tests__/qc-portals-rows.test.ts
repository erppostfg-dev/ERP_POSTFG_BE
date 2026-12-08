import { describe, expect, it } from 'vitest';
import { blockedPage } from '../qc/portals/login';
import {
  blinkitTopSohId, instamartLoggedIn, instamartRowsOf, monthSteps, nykaaTopId, parseBlinkitRow, parseNykaaRow, parseZeptoRow, pickBlinkitRow,
  pickInstamartRow, pickNykaaRow, pickZeptoRow, shortDate, zeptoIdsOf,
} from '../qc/portals/rows';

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

describe('Nykaa Report History rows (ids only grow; every report of the account is listed)', () => {
  const t = (id: number, file: string, type: string, status: string, day = "08-Dec'26") => `${id} ${file} ${type} ${day} 1:10 PM ${status} ${day} 1:10 PM Your report is ready`;
  const rows = [
    t(175420, 'Goods Received Notification_export_2026_12_08_131012', 'GRN', 'In Progress'),
    t(175419, 'Catalogue_inventory_2026_12_08_131001', 'Catalogue', 'Complete'),
    t(175418, 'GRN_SKU_Wise_export_2026_12_08_130900', 'GRN SKU-Wise', 'Complete'),
    t(175355, 'Appointments_export_2026_12_01_164038', 'Appointments', 'Complete', "01-Dec'26"),
    t(175300, 'Catalogue_inventory_2026_12_01_163422', 'Catalogue', 'Complete', "01-Dec'26"),
  ].map((x, i) => parseNykaaRow(x, i)).filter((r) => r !== null);
  it('parses id, kind, day, status', () => {
    expect(rows.map((r) => `${r.id} ${r.kind} ${r.day} ${r.status}`)).toEqual([
      '175420 grn 2026-12-08 pending', '175419 soh 2026-12-08 complete', '175418 other 2026-12-08 complete',
      '175355 other 2026-12-01 complete', '175300 soh 2026-12-01 complete',
    ]);
    expect(parseNykaaRow('No data found', 0)).toBeNull();
  });
  it('ours = newer than the top id before the click; the SKU-wise GRN is not ours', () => {
    const since = nykaaTopId(rows.filter((r) => r.id <= 175355));
    expect(since).toBe(175355);
    const soh = pickNykaaRow(rows, 'soh', since);
    expect(soh.state === 'ready' && soh.row.id).toBe(175419);
    expect(pickNykaaRow(rows, 'grn', since).state).toBe('pending');
    expect(pickNykaaRow(rows, 'soh', 175419).state).toBe('none');
    expect(pickNykaaRow([parseNykaaRow(t(175500, 'Catalogue_inventory_x', 'Catalogue', 'Failed'), 0)!], 'soh', since).state).toBe('failed');
  });
});

describe('Blinkit Report Requests rows', () => {
  const rows = [
    '4185300 SOH Details Excel success 08-12-2026 01:20 pm 4 sec -',
    '4185299 PO Details Excel success 08-12-2026 01:19 pm 2 sec -',
    '4185106 SOH Details Excel success 01-12-2026 04:36 pm 4 sec -',
    'Request ID Report Status Requested At',
  ].map((x, i) => parseBlinkitRow(x, i)).filter((r) => r !== null);
  it('parses id, kind, day, status (the header row is not a row)', () => {
    expect(rows.map((r) => `${r.id} ${r.soh} ${r.day} ${r.status}`)).toEqual(['4185300 true 2026-12-08 success', '4185299 false 2026-12-08 success', '4185106 true 2026-12-01 success']);
  });
  it('ours = an SOH row newer than the top SOH id before the click', () => {
    const since = blinkitTopSohId(rows.filter((r) => r.id < 4185200));
    expect(since).toBe(4185106);
    const p = pickBlinkitRow(rows, since);
    expect(p.state === 'ready' && p.row.id).toBe(4185300);
    expect(pickBlinkitRow(rows, 4185300).state).toBe('none');
    expect(pickBlinkitRow([parseBlinkitRow('4185400 SOH Details Excel processing 08-12-2026 01:30 pm - -', 0)!], since).state).toBe('pending');
    expect(pickBlinkitRow([parseBlinkitRow('4185400 SOH Details Excel failed 08-12-2026 01:30 pm - -', 0)!], since).state).toBe('failed');
  });
});

describe('pages a robot must stop at (never solved or worked around)', () => {
  it('Cloudflare block / check pages', () => {
    expect(blockedPage('Error 1015 You are being rate limited The owner of this website has banned you temporarily')).toMatch(/Cloudflare/);
    expect(blockedPage('Sorry, you have been blocked You are unable to access partnersbiz.com')).toMatch(/Cloudflare/);
    expect(blockedPage('partnersbiz.com Verify you are human by completing the action below.')).toMatch(/Cloudflare/);
  });
  it('a CAPTCHA (text or a visible captcha box)', () => {
    expect(blockedPage('Please enter the captcha to continue')).toBe('a CAPTCHA was shown');
    expect(blockedPage('Login to Nykaa', true)).toBe('a CAPTCHA was shown');
  });
  it('normal pages, and the invisible reCAPTCHA badge text, are not blocks', () => {
    expect(blockedPage('Report Requests SOH Details Excel success')).toBeNull();
    expect(blockedPage('This site is protected by reCAPTCHA and the Google Privacy Policy')).toBeNull();
  });
});
