import { describe, expect, it } from 'vitest';
import { D2C_DEFAULT_SETTINGS, d2cOpenSaleRefTag, d2cPriorityRefTag } from '../../../constants';
import { parseUploadDay } from '../reference';
import { D2cMasters, RawRow, validateRows } from '../validate';

/*
 * The bulk upload's own rules (user, 2026-12-10; validateRows(rows, m, { upload: true })): one order per To + From +
 * Date + Priority + Remark, each Separate SKU its own order, a PO Number on all rows of an order or none, a blank
 * Channel searched in every channel, day-first dates, the upload's column names. The form / Open Sale path is unchanged.
 */

const masters = (over: Partial<D2cMasters> = {}): D2cMasters => ({
  settings: { ...D2C_DEFAULT_SETTINGS },
  today: '2026-12-10',
  facilities: [
    { id: 1, code: 'MUM_WAREHOUSE2', name: 'Mumbai main', isActive: true, allowTransfer: true, aliases: [] },
    { id: 2, code: 'mCaff_Kolkata3', name: 'Kolkata 3', isActive: true, allowTransfer: true, aliases: [] },
    { id: 3, code: 'mCaff_Mumbai2', name: 'Mumbai 2', isActive: true, allowTransfer: true, aliases: [] },
  ],
  locations: [
    { id: '10', channel: 'McaffeineB2C', code: 'Kolkata3', facilityId: 2, prefix: 'mCaff_Kolkata3', isActive: true, channelCategory: 'D2C' },
    { id: '13', channel: 'HYP_Website', code: 'Kolkata', facilityId: 2, prefix: 'HYP_Kol', isActive: true, channelCategory: 'D2C' },
    { id: '20', channel: 'McaffeineB2C', code: 'Mumbai2', facilityId: 3, prefix: 'mCaff_Mumbai2', isActive: true, channelCategory: 'D2C' },
    { id: '21', channel: 'HYP_Website', code: 'Mumbai2', facilityId: 3, prefix: 'HYP_Mum2', isActive: true, channelCategory: 'D2C' },
  ],
  routes: [
    { id: 1, senderId: 1, locationId: '10', isActive: true, uniwareChannelCode: 'U', customerCode: 'C', vendorCode: 'V' },
    { id: 2, senderId: 1, locationId: '13', isActive: true, uniwareChannelCode: 'U', customerCode: 'C', vendorCode: 'V' },
    { id: 3, senderId: 1, locationId: '20', isActive: true, uniwareChannelCode: 'U', customerCode: 'C', vendorCode: 'V' },
    // HYP_Website / Mumbai2 has no route from MUM_WAREHOUSE2
  ],
  skus: new Map(['A', 'B', 'C', 'D'].map((k) => [`sku_${k.toLowerCase()}`, { code: `SKU_${k}`, name: k, mrp: 100, isActive: true, productType: null, brand: null }])),
  open: new Map(),
  ...over,
});

const row = (over: Partial<RawRow> = {}, n = 2): RawRow => ({
  row: n, channel: '', location: 'Kolkata3', poDate: '10-12-2026', sender: 'MUM_WAREHOUSE2', priority: 'P1', group: '', type: '',
  expiry: '', skuCode: 'SKU_A', skuName: '', qty: '10', remarks: '', separate: '', ...over,
});

const run = (rows: RawRow[], m = masters()) => validateRows(rows, m, { upload: true });
const errorsOf = (rows: RawRow[], m = masters()) => run(rows, m).rows.flatMap((r) => r.errors.map((e) => e.message));
const warningsOf = (rows: RawRow[], m = masters()) => run(rows, m).rows.flatMap((r) => r.warnings.map((e) => e.message));

describe('upload grouping: orders and Separate', () => {
  it('normal rows of one To + From + Date + Priority + Remark are one order; each Separate SKU its own order', () => {
    const out = run([row(), row({ skuCode: 'SKU_B', separate: 'No' }, 3), row({ skuCode: 'SKU_C', separate: 'Yes' }, 4), row({ skuCode: 'SKU_D', separate: '1' }, 5)]);
    expect(out.errorCount).toBe(0);
    expect(out.transfers.map((t) => [t.rows, t.separate, t.group])).toEqual([
      [[2, 3], false, null],
      [[4], true, 'Separate · SKU_C'],
      [[5], true, 'Separate · SKU_D'],
    ]);
    expect(out.canImport).toBe(true);
  });

  it('a different Priority, Remark or Date makes another order (no error); remarks compare without case / extra spaces', () => {
    const out = run([
      row(),
      row({ skuCode: 'SKU_B', priority: 'P0' }, 3),
      row({ skuCode: 'SKU_C', remarks: 'Urgent' }, 4),
      row({ skuCode: 'SKU_D', remarks: '  urgent ' }, 5),
      row({ skuCode: 'SKU_B', poDate: '11-12-2026' }, 6),
    ]);
    expect(out.errorCount).toBe(0);
    expect(out.transfers.map((t) => t.rows)).toEqual([[2], [3], [4, 5], [6]]);
    expect(out.transfers[2].remarks).toBe('Urgent');
  });

  it('normal orders come first, then Separate ones (serials follow)', () => {
    const out = run([row({ skuCode: 'SKU_C', separate: 'yes' }), row({}, 3)]);
    expect(out.transfers.map((t) => t.separate)).toEqual([false, true]);
  });

  it('the same SKU repeated as Separate in one set is one order, quantities added', () => {
    const out = run([row({ separate: '1' }), row({ separate: 'Y', qty: '5' }, 3)]);
    expect(out.transfers).toHaveLength(1);
    expect(out.transfers[0].lines[0].qty).toBe(15);
    expect(warningsOf([row({ separate: '1' }), row({ separate: 'Y', qty: '5' }, 3)])).toContain('SKU SKU_A is already on row 2 of this transfer: quantities added');
  });

  it('warns when a SKU is both Separate and in the normal order of the same set', () => {
    expect(warningsOf([row(), row({ separate: 'Yes' }, 3)])).toContain('SKU SKU_A is also in the normal order of this set (row 2): it will be on two sale orders');
  });

  it('Separate values: Yes / Y / 1 / True or No / N / 0 / False / blank; anything else, Group + Separate and a "Separate" group are errors', () => {
    expect(errorsOf([row({ separate: 'maybe' })])).toContain('Separate maybe must be Yes, 1, No, 0 or blank');
    expect(errorsOf([row({ separate: 'TRUE' }), row({ skuCode: 'SKU_B', separate: 'false' }, 3)])).toEqual([]);
    expect(errorsOf([row({ separate: 'Yes', group: 'G1' })])).toContain('Separate cannot be used with Group: leave one of them empty');
    expect(errorsOf([row({ group: 'Separate x' })])[0]).toMatch(/^Group cannot start with "Separate"/);
  });
});

describe('upload grouping: PO Number', () => {
  it('filled on some rows of an order and blank on others is an error on the blank rows', () => {
    expect(errorsOf([row({ poNumber: 'MY-1' }), row({ skuCode: 'SKU_B' }, 3)])).toEqual(['fill PO Number on every row of this order, or on none (row 2 has MY-1)']);
  });

  it('filled on every row: one order with that number', () => {
    const out = run([row({ poNumber: 'MY-1' }), row({ skuCode: 'SKU_B', poNumber: 'my-1' }, 3)]);
    expect(out.errorCount).toBe(0);
    expect(out.transfers).toHaveLength(1);
    expect(out.transfers[0].poNumber).toBe('MY-1');
  });

  it('one number on Separate and normal rows, or on 2 Separate SKUs, is an error', () => {
    expect(errorsOf([row({ poNumber: 'MY-1' }), row({ skuCode: 'SKU_B', poNumber: 'MY-1', separate: '1' }, 3)]))
      .toContain('PO Number MY-1 is on Separate and normal rows (row 2): one PO number is one order');
    expect(errorsOf([row({ poNumber: 'MY-1', separate: '1' }), row({ skuCode: 'SKU_B', poNumber: 'MY-1', separate: '1' }, 3)]))
      .toContain('PO Number MY-1 is on Separate rows of different SKUs (row 2): each Separate SKU needs its own PO number (or leave it blank)');
  });

  it('a differing priority under one given number is still an error (upload labels)', () => {
    expect(errorsOf([row({ poNumber: 'MY-1' }), row({ skuCode: 'SKU_B', poNumber: 'MY-1', priority: 'P0' }, 3)])).toContain('PO Number MY-1: Priority differs from row 2');
  });
});

describe('upload: blank Channel searches every transfer channel', () => {
  it('a To name in one channel is used', () => {
    const t = run([row()]).transfers[0];
    expect(t).toMatchObject({ channel: 'McaffeineB2C', location: 'Kolkata3', prefix: 'mCaff_Kolkata3', valid: true });
    expect(run([row({ location: 'Kolkata' })]).transfers[0]).toMatchObject({ channel: 'HYP_Website', location: 'Kolkata' });
  });

  it('a name in 2 channels is narrowed by the routes from the sender', () => {
    expect(run([row({ location: 'Mumbai2' })]).transfers[0]).toMatchObject({ channel: 'McaffeineB2C', locationId: '20' });
  });

  it('still in 2 channels -> fill Channel; the Channel column settles it', () => {
    // mCaff_Kolkata3 is the receiving facility of McaffeineB2C/Kolkata3 and HYP_Website/Kolkata, both routed
    expect(errorsOf([row({ location: 'mCaff_Kolkata3' })])).toEqual(['To mCaff_Kolkata3 is a location of more than one channel (McaffeineB2C/Kolkata3, HYP_Website/Kolkata): fill Channel']);
    expect(run([row({ location: 'mCaff_Kolkata3', channel: 'HYP_Website' })]).transfers[0]).toMatchObject({ channel: 'HYP_Website', location: 'Kolkata' });
  });

  it('unknown To', () => {
    expect(errorsOf([row({ location: 'Nowhere' })])).toEqual(['To Nowhere is not a transfer location of any transfer channel (location name or receiving facility code): add it in Masters']);
  });
});

describe('upload: dates and labels', () => {
  it('day first: 10/12/2026, 10-Dec-26, 10Dec2026 = 10 December; far dates warn', () => {
    for (const d of ['10/12/2026', '10-Dec-26', '10-dec-2026', '10Dec2026', '2026-12-10', '10-12-2026']) expect(run([row({ poDate: d })]).transfers[0].poDate).toBe('2026-12-10');
    expect(warningsOf([row({ poDate: '12/10/2026' })])[0]).toMatch(/^Date 12\/10\/2026 \(2026-10-12\) is more than 30 days from today/);
    expect(errorsOf([row({ poDate: '31/02/2026' })])[0]).toMatch(/^Date 31\/02\/2026 is not a date \(day first/);
  });

  it('messages use the upload columns', () => {
    expect(errorsOf([row({ sender: '', location: '', poDate: '', skuCode: '' })])).toEqual(expect.arrayContaining(['From is required', 'To is required', 'Date is required', 'SKU is required']));
  });

  it('the form / Open Sale path is unchanged: Channel required, old date formats only', () => {
    const plain = validateRows([row({ poDate: '10/12/2026' })], masters()).rows[0].errors.map((e) => e.message);
    expect(plain).toEqual(expect.arrayContaining(['Channel is required', 'PO Date 10/12/2026 is not a date (YYYY-MM-DD or DD-MM-YYYY)']));
  });
});

describe('reference tag and upload dates (helpers)', () => {
  it('priority tag: letters / digits only, 2 characters, NA when none', () => {
    expect(d2cPriorityRefTag('P1')).toBe('P1');
    expect(d2cPriorityRefTag('Super urgent!')).toBe('Su');
    expect(d2cPriorityRefTag('#1 rush')).toBe('1r');
    expect(d2cPriorityRefTag('!!')).toBe('NA');
    expect(d2cPriorityRefTag(null)).toBe('NA');
  });

  it('the Open Sale (remark) tag is unchanged', () => {
    expect(d2cOpenSaleRefTag('OpenSaleSuperUrgent')).toBe('Op');
    expect(d2cOpenSaleRefTag(' a b|c')).toBe('ab');
    expect(d2cOpenSaleRefTag('|')).toBe('NA');
  });

  it('parseUploadDay', () => {
    expect(parseUploadDay('5/1/2027')).toBe('2027-01-05');
    expect(parseUploadDay('05-Jan-27')).toBe('2027-01-05');
    expect(parseUploadDay('5 January 2027')).toBe('2027-01-05');
    expect(parseUploadDay('30-Feb-2027')).toBeNull();
    expect(parseUploadDay('Jan-05-2027')).toBeNull();
    expect(parseUploadDay('')).toBeNull();
  });
});
