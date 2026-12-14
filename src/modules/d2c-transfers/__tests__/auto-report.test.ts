import { describe, expect, it } from 'vitest';
import { autoWhy, daysOf, pdfWhy } from '../auto-report';

/* The automation report's reasons (2026-12-10): why an inward PO has no PDF yet, why a same-city package has no auto PO. */

const live = { live: true, reason: null };
const dry = { live: false, reason: 'not the prod database (x)' };
const SINCE = '2026-12-10T00:00:00Z';

describe('days', () => {
  it('30 by default, 1..90, else 400', () => {
    expect(daysOf(undefined)).toBe(30);
    expect(daysOf('7')).toBe(7);
    expect(() => daysOf('0')).toThrow();
    expect(() => daysOf('91')).toThrow();
    expect(() => daysOf('x')).toThrow();
  });
});

describe('why no PDF', () => {
  const base = { invoiceNo: 'KW/SI/1', packageStatus: 'DISPATCHED', requestedAt: '2026-12-11T00:00:00.000Z', receiving: 'mCaff_Mumbai2', mode: live, since: SINCE, facilities: ['mCaff_Mumbai2'] };
  it('in order: cancelled, no invoice no., before switch-on, warehouse off, gave up, backing off, dry run, waiting', () => {
    expect(pdfWhy({ ...base, packageStatus: 'CANCELLED' })).toContain('package cancelled');
    expect(pdfWhy({ ...base, invoiceNo: null })).toBe('no invoice number from Uniware yet');
    expect(pdfWhy({ ...base, requestedAt: null, byHand: true })).toContain('made by hand in Uniware: not put on automatically (press Put PDF now)');
    expect(pdfWhy({ ...base, requestedAt: '2026-12-01T00:00:00.000Z' })).toContain('before invoice PDFs were switched on');
    expect(pdfWhy({ ...base, receiving: 'mCaff_Gurgaon3' })).toContain('not switched on');
    expect(pdfWhy({ ...base, tryInfo: { tries: 10, nextAt: null, error: 'PO closed' } })).toContain('gave up after 10 tries: PO closed');
    expect(pdfWhy({ ...base, tryInfo: { tries: 2, nextAt: 'x', error: 'HTTP 500' } })).toContain('failed 2 time(s): HTTP 500');
    expect(pdfWhy({ ...base, mode: dry })).toBe('not uploading on this server (not the prod database (x))');
    expect(pdfWhy(base)).toContain('waiting for the next run');
  });
});

describe('why no automatic inward PO', () => {
  const base = {
    packageStatus: 'PICKING', inwardPoState: null, inwardPoError: null, held: null, soRequestedAt: '2026-12-11T00:00:00.000Z', seenAt: '2026-12-11T01:00:00.000Z',
    receiving: 'mCaff_Mumbai2', mode: live, since: SINCE, facilities: ['mCaff_Mumbai2'],
  };
  it('no picklist = waiting; refused / re-pick / before switch-on / dry run / warehouse off = missed; else waiting for the sync', () => {
    expect(autoWhy({ ...base, packageStatus: 'CREATED' })).toEqual({ status: 'waiting', why: 'no picklist yet in Uniware' });
    expect(autoWhy({ ...base, inwardPoState: 'failed', inwardPoError: 'vendor inactive' }).why).toContain('Uniware refused it: vendor inactive');
    expect(autoWhy({ ...base, held: 'PKG1' }).why).toContain('earlier package PKG1');
    expect(autoWhy({ ...base, soRequestedAt: '2026-12-01T00:00:00.000Z' }).why).toContain('before the automatic inward PO was switched on');
    expect(autoWhy({ ...base, mode: dry })).toEqual({ status: 'missed', why: 'not creating on this server (not the prod database (x)): press Create inward PO' });
    expect(autoWhy({ ...base, receiving: 'mCaff_Gurgaon3' }).status).toBe('missed');
    expect(autoWhy(base)).toEqual({ status: 'waiting', why: 'waiting for the next sync' });
  });
});

describe('blocked by setup (2026-12-14)', () => {
  const base = {
    packageStatus: 'PICKING', inwardPoState: null, inwardPoError: null, held: null, soRequestedAt: '2026-12-11T00:00:00.000Z', seenAt: '2026-12-11T01:00:00.000Z',
    receiving: 'mCaff_Mumbai2', mode: { live: true, reason: null }, since: '2026-12-10T00:00:00+05:30', facilities: ['mCaff_Mumbai2'], sender: 'KOL_WAREHOUSE',
  };
  it('vendor code missing = blocked, after the picklist / refused / re-pick checks', () => {
    expect(autoWhy({ ...base, vendorMissing: true })).toEqual({
      status: 'blocked', why: 'vendor code missing on route KOL_WAREHOUSE -> mCaff_Mumbai2: fill it in Masters > Transfer routes (then it is made at the next sync)',
    });
    expect(autoWhy({ ...base, vendorMissing: true, packageStatus: 'CREATED' }).status).toBe('waiting');
    expect(autoWhy({ ...base, vendorMissing: true, inwardPoState: 'failed', inwardPoError: 'INVALID_VENDOR_CODE' }).why).toContain('Uniware refused it');
    expect(autoWhy({ ...base, vendorMissing: true, held: 'PKG1' }).why).toContain('earlier package PKG1');
    expect(autoWhy({ ...base, vendorMissing: false })).toEqual({ status: 'waiting', why: 'waiting for the next sync' });
  });
});
