import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { REPUNCH_DEFAULT_SHIPPING_METHOD, REPUNCH_IN_FLIGHT_DAYS, REPUNCH_OUTCOMES } from '../../src/constants/d2c-repunch';
import { fillSharedDate, parsePairs } from '../../src/modules/d2c-repunch/paste';
import { describeRefund, refundBlocks, refundKeyForms, refundLookupForms } from '../../src/modules/d2c-repunch/refunds';
import {
  buildCreatePayload, createFailureBody, deliveredEvidence, extractCreatedDate, formatUcErrors, healMissingField, isDeliveredStatus,
  isDuplicateSaleOrder, isInFlight, isSecurityBlock, missingRequiredField, newerD2cThan, parseCutoff, parseTimestamp, pickSoCode,
  resolveTargetChannel, stripFieldDeep, suffixOf, unrecognizedClass, unrecognizedField,
} from '../../src/modules/d2c-repunch/rules';
import { issueTicket, TicketError, verifyTicket } from '../../src/modules/d2c-repunch/ticket';

/*
 * D2C Repunching rules (2026-12-17): Abhiraj's test_rules.py, test_dates.py and test_ticket.py, case for case. Every case
 * matches something that went wrong in production; if one fails, the port drifted and that bug is back. Pure: no DB.
 */

const day = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString().slice(0, 10));

describe('1. delivered classifier (a bare "DELIVER" match got 15 of 34 real statuses wrong)', () => {
  const NOT = ['UNDELIVERED', 'UNDELIVERABLE', 'NOT_DELIVERED', 'NON_DELIVERY', 'DELIVERY_FAILED', 'FAILED_DELIVERY', 'RTO_DELIVERED', 'RTO DELIVERED',
    'rto-delivered', 'OUT_FOR_DELIVERY', 'DELIVERY_ATTEMPTED', 'DELIVERY_PENDING', 'DELIVERY_SCHEDULED', 'REFUSED_DELIVERY', 'IN_TRANSIT', 'INTRANSIT',
    'RETURN_IN_TRANSIT', 'REVERSE_PICKUP', 'CANCELLED', 'LOST', 'DAMAGED', 'MISROUTED'];
  const YES = ['DELIVERED', 'delivered', 'Delivered', 'FULLY_DELIVERED', 'DELIVERY_COMPLETED', 'DELIVERED_TO_CUSTOMER'];
  it.each(NOT)('%s is not delivered', (s) => expect(isDeliveredStatus(s)).toBe(false));
  it.each(YES)('%s is delivered', (s) => expect(isDeliveredStatus(s)).toBe(true));
  it('nothing is not delivered', () => { expect(isDeliveredStatus(null)).toBe(false); expect(isDeliveredStatus('')).toBe(false); });
  it('evidence names the field (a skip is auditable)', () => {
    expect(deliveredEvidence({ saleOrderItems: [{ shippingPackageDetails: [{ courierStatus: 'DELIVERED' }] }] })).toEqual({ field: 'item[0].package[0].courierStatus', value: 'DELIVERED' });
    expect(deliveredEvidence({ status: 'RTO_DELIVERED' })).toBeNull();
    expect(deliveredEvidence({})).toBeNull();
    expect(deliveredEvidence(null)).toBeNull();
  });
});

describe('2. channel routing never guesses (wrong-brand repunch)', () => {
  it('routes', () => {
    expect(resolveTargetChannel('SHOPIFY')).toBe('MCAFFEINE_D2C');
    expect(resolveTargetChannel('HYP_SHOPIFY')).toBe('HYPHEN_D2C');
    expect(resolveTargetChannel('DND_SHOPIFY')).toBe('DND_D2C');
    expect(resolveTargetChannel('DND_MARKETING')).toBe('DND_D2C');
    expect(resolveTargetChannel('mcaf_shopify.in')).toBe('MCAFFEINE_D2C');
    expect(resolveTargetChannel('MCAFFEINE_D2C')).toBe('MCAFFEINE_D2C');
  });
  it('unknown / empty = null', () => {
    expect(resolveTargetChannel('HYP_SOMETHING_NEW')).toBeNull();
    expect(resolveTargetChannel('')).toBeNull();
    expect(resolveTargetChannel(null)).toBeNull();
  });
});

describe('3. sale order code: display code never changes, only _1 / _2', () => {
  it('picks', () => {
    expect(pickSoCode('123', false, [])).toBe('123');
    expect(pickSoCode('123', false, ['123'])).toBe('123_1');
    expect(pickSoCode('123', true, [])).toBe('123_1');
    expect(pickSoCode('123', true, ['123_1'])).toBe('123_2');
    expect(pickSoCode('123', true, ['123', '123_1', '123_2'])).toBeNull();
  });
  it('suffix', () => {
    expect(suffixOf('123', '123')).toBe(0);
    expect(suffixOf('123_1', '123')).toBe(1);
    expect(suffixOf('123_2', '123')).toBe(2);
  });
});

describe('4. failure is judged from the body (duplicate = HTTP 200 + successful:false)', () => {
  const dup = JSON.stringify({ successful: false, errors: [{ code: 40001, message: 'DUPLICATE_SALE_ORDER' }] });
  it('works', () => {
    expect(createFailureBody(200, dup)).toBe(dup);
    expect(isDuplicateSaleOrder(dup)).toBe(true);
    expect(createFailureBody(200, '{"successful":true}')).toBeNull();
    expect(createFailureBody(400, '{}')).toBe('{}');
    expect(createFailureBody(200, '<html>')).toBe('<html>');
  });
});

describe('5. the two meanings of 403', () => {
  it('HTML = firewall, JSON = facility', () => {
    expect(isSecurityBlock('<script>...Error403...</script>')).toBe(true);
    expect(isSecurityBlock('<!DOCTYPE html>')).toBe(true);
    expect(isSecurityBlock('{"successful":false,"errors":[]}')).toBe(false);
    expect(isSecurityBlock('')).toBe(false);
  });
});

describe('6. Uniware error parsing', () => {
  const missing = JSON.stringify({ successful: false, errors: [{ code: 1001, fieldName: null, description: 'saleOrder.saleOrderItems[0].shippingMethodCode can not be empty', message: 'MISSING_REQUIRED_PARAMETERS' }] });
  const unrec = JSON.stringify({ successful: false, errors: [{ code: 1000, message: 'Unrecognized field "referenceId" (Class com.uniware.core.api.model.WsAddressDetail)' }] });
  it('parses', () => {
    expect(missingRequiredField(missing)).toEqual({ container: 'saleOrderItems', index: 0, field: 'shippingMethodCode' });
    expect(missingRequiredField('{"errors":[{"description":"x can not be empty"}]}')).toBeNull();
    expect(unrecognizedField(unrec)).toBe('referenceId');
    expect(unrecognizedField('Unrecognized field "foo" (Class X)')).toBe('foo');
    expect(unrecognizedClass(unrec)).toBe('WsAddressDetail');
    expect(formatUcErrors(missing)).toContain('shippingMethodCode can not be empty');
  });
});

describe('7. create payload', () => {
  const ORDER = {
    code: 'SO1', channel: 'SHOPIFY', cod: true, cashOnDelivery: null, currencyCode: 'INR',
    addresses: [
      { id: 'a1', type: 'BILLING', name: 'B', addressLine1: 'L1', city: 'Mumbai', state: 'MH', pincode: '400001' },
      { id: 'a2', type: 'SHIPPING', name: 'S', addressLine1: 'L2', city: 'Pune', state: 'MH', pincode: '411001' },
    ],
    saleOrderItems: [{ code: 'I1', itemSku: 'SKU1', totalPrice: 100, shippingMethodCode: 'STD', cashOnDeliveryCharges: 39 }],
  };
  it('reason -> giftMessage, email -> voucherCode, COD kept, addresses by id, no facility', () => {
    const so = buildCreatePayload(ORDER, 'DISP1', 'DISP1', 'MCAFFEINE_D2C', { giftMessage: 'Intransit_delay', voucherCode: 'someone@mcaffeine.com' }).saleOrder;
    const items = so.saleOrderItems as Record<string, unknown>[];
    const addresses = so.addresses as Record<string, unknown>[];
    expect(items[0].giftMessage).toBe('Intransit_delay');
    expect(items[0].voucherCode).toBe('someone@mcaffeine.com');
    expect(so.cashOnDelivery).toBe(true);
    expect('id' in addresses[0]).toBe(true);
    expect('referenceId' in addresses[0]).toBe(false);
    expect(so.billingAddress).toEqual({ referenceId: 'a1' });
    expect(so.shippingAddress).toEqual({ referenceId: 'a2' });
    expect(items[0].shippingMethodCode).toBe('STD');
    expect(JSON.stringify({ saleOrder: so }).toLowerCase()).not.toContain('facility');
    expect(so.displayOrderCode).toBe('DISP1');
    expect(so.channel).toBe('MCAFFEINE_D2C');
  });
  it('shipping method falls back to the default; no gift message without a reason', () => {
    const item = (buildCreatePayload({ addresses: [], saleOrderItems: [{ code: 'I' }] }, 'D', 'D', 'MCAFFEINE_D2C').saleOrder.saleOrderItems as Record<string, unknown>[])[0];
    expect(item.shippingMethodCode).toBe(REPUNCH_DEFAULT_SHIPPING_METHOD);
    expect('giftMessage' in item).toBe(false);
  });
  it('heal fixes the WHOLE array in one round, from the source order', () => {
    const missing = JSON.stringify({ successful: false, errors: [{ code: 1001, fieldName: null, description: 'saleOrder.saleOrderItems[0].shippingMethodCode can not be empty', message: 'MISSING_REQUIRED_PARAMETERS' }] });
    const order2 = { ...ORDER, saleOrderItems: [{ code: 'I1', itemSku: 'S1', shippingMethodCode: 'STD' }, { code: 'I2', itemSku: 'S2', shippingMethodCode: 'STD' }] };
    const p3 = buildCreatePayload(order2, 'D', 'D', 'MCAFFEINE_D2C');
    const items = p3.saleOrder.saleOrderItems as Record<string, unknown>[];
    items.forEach((it) => { it.shippingMethodCode = ''; });
    expect(healMissingField(p3, order2, missingRequiredField(missing))).toContain('2 entries');
    expect(items[0].shippingMethodCode).toBe('STD');
    expect(items[1].shippingMethodCode).toBe('STD');
    expect(healMissingField(p3, order2, { container: 'saleOrder', index: -1, field: 'nonesuch' })).toBe('');
  });
  it('strip field is recursive', () => {
    const nested = { a: { referenceId: 1, b: [{ referenceId: 2, c: 3 }] } };
    stripFieldDeep(nested, 'referenceId');
    expect(nested).toEqual({ a: { b: [{ c: 3 }] } });
  });
});

describe('8. timestamps', () => {
  it('parses', () => {
    expect(parseTimestamp(1700000000000)).toBe(1700000000000);
    expect(parseTimestamp(1700000000)).toBe(1700000000000);
    // A DATETIME read back from our DB arrives as a Date (driver timezone 'Z'): same ms as its text form.
    expect(parseTimestamp(new Date(Date.UTC(2026, 10, 1, 10, 0)))).toBe(parseTimestamp('2026-11-01 10:00:00'));
    expect(parseTimestamp(new Date('nope'))).toBeNull();
    expect(parseTimestamp(1e16)).toBeNull();
    expect(parseTimestamp('2026-12-02T19:01:45Z')).not.toBeNull();
    expect(parseTimestamp('2026-12-02 19:01:45')).not.toBeNull();
    expect(parseTimestamp('2026-12-02T19:01:45+05:30')).toBe(Date.UTC(2026, 11, 2, 13, 31, 45));
    expect(parseTimestamp('not a date')).toBeNull();
    expect(parseTimestamp(null)).toBeNull();
    expect(extractCreatedDate({ created: 'X', orderDate: 'Y' })).toBe('X');
  });
});

describe('8b. newer D2C order since the list date (a 4-day-old list sails past the 3-day cooldown)', () => {
  const ms = parseCutoff('2026-11-15');
  it('list dates', () => {
    expect(ms).not.toBeNull();
    for (const s of ['15-11-2026', '15/11/2026', '2026/11/15', '2026-11-15 18:42:01', '2026-11-15T09:00:00']) expect(parseCutoff(s)).toBe(ms);
    expect(ms! < parseTimestamp('2026-11-15T00:30:00Z')!).toBe(true); // start of day: a repunch that morning counts as newer
    for (const s of ['', null, 'last tuesday', '15-13-2026', '32-11-2026', '11-2026']) expect(parseCutoff(s)).toBeNull();
  });
  const ELS = [
    { code: 'X1', channel: 'SHOPIFY', created: '2026-11-20T10:00:00Z' },
    { code: 'X2', channel: 'MCAFFEINE_D2C', created: '2026-11-10T10:00:00Z' },
  ];
  it('only a LATER D2C order blocks; the newest is reported', () => {
    expect(newerD2cThan(ELS, ms)).toBeNull();
    expect(newerD2cThan([ELS[1]], ms)).toBeNull();
    const hit = newerD2cThan([...ELS, { code: 'X3', channel: 'HYPHEN_D2C', created: '2026-11-18T10:00:00Z' }], ms);
    expect(hit?.code).toBe('X3');
    expect(hit?.channel).toBe('HYPHEN_D2C');
    expect(newerD2cThan([
      { code: 'A', channel: 'MCAFFEINE_D2C', created: '2026-11-16T10:00:00Z' },
      { code: 'B', channel: 'MCAFFEINE_D2C', created: '2026-11-22T10:00:00Z' },
    ], ms)?.code).toBe('B');
    expect(newerD2cThan(ELS, null)).toBeNull();
    expect(newerD2cThan([], ms)).toBeNull();
    expect(newerD2cThan([{ code: 'Z', channel: 'MCAFFEINE_D2C' }], ms)).toBeNull();
    expect(REPUNCH_OUTCOMES).toContain('SKIPPED_NEWER_EXISTS');
    expect(REPUNCH_OUTCOMES).toContain('SKIPPED_BAD_DATE');
  });
});

describe('8c. in-flight guard (off by decision)', () => {
  it('statuses', () => {
    expect(isInFlight('In Transit')).toBe(true);
    expect(isInFlight('Pending')).toBe(true);
    expect(isInFlight('in transit')).toBe(true);
    for (const s of ['Delivered', 'RTO', 'Exception', null]) expect(isInFlight(s)).toBe(false);
    expect(REPUNCH_OUTCOMES).toContain('SKIPPED_IN_FLIGHT');
    expect(REPUNCH_IN_FLIGHT_DAYS).toBe(0);
  });
});

describe('9. refund guard (key forms differ by brand; Fien matches both)', () => {
  it('key forms', () => {
    expect(refundKeyForms('MCaff7856648')).toEqual(new Set(['MCaff7856648', '7856648']));
    expect(refundKeyForms('HYP41475960')).toEqual(new Set(['HYP41475960', '41475960']));
    expect(refundKeyForms('Fien4467710')).toEqual(new Set(['Fien4467710', '4467710']));
    expect(refundKeyForms('10253902')).toEqual(new Set(['10253902']));
    expect(refundKeyForms('')).toEqual(new Set());
    expect(refundKeyForms(null)).toEqual(new Set());
    expect(refundKeyForms('MCaff')).toEqual(new Set(['MCaff']));
  });
  it('lookup forms', () => {
    const fwd = refundLookupForms('7856648');
    expect(fwd).toEqual(expect.arrayContaining(['7856648', 'MCaff7856648', 'Fien7856648']));
    expect(refundLookupForms('HYP41475960')).not.toContain('HYPHYP41475960');
  });
  it('which statuses block', () => {
    expect(refundBlocks('Completed')).toBe(true);
    expect(refundBlocks('completed')).toBe(true);
    expect(refundBlocks('Initiated')).toBe(true);
    for (const s of ['Failed', 'Rejected', null, '']) expect(refundBlocks(s)).toBe(false);
  });
  it('describe', () => {
    const d = describeRefund({ status: 'Completed', amount: 628.0, refund_type: 'Full', refunded_at: '06-08-2026 11:04', is_chargeback: 'TRUE' });
    expect(d).toContain('refund completed');
    expect(d).toContain('628');
    expect(d).toContain('CHARGEBACK');
    expect(describeRefund(null)).toBe('');
  });
});

describe('dates and pasted input: read correctly or refused, never guessed', () => {
  it.each([
    ['15-11-2026', '2026-11-15'], ['2026-11-15', '2026-11-15'], ['15/11/2026', '2026-11-15'], ['15-11-2026 18:30', '2026-11-15'],
    ['2026-11-15 18:30:00', '2026-11-15'], ['05-11-2026', '2026-11-05'], ['11-05-2026', '2026-05-11'],
  ])('%s -> %s (day first)', (t, want) => expect(day(parseCutoff(t))).toBe(want));
  it.each(['', '   ', 'not a date', '15-13-2026', '32-01-2026', '2026', '0'])('"%s" is refused', (t) => expect(parseCutoff(t)).toBeNull());

  const pairs = (t: string) => { const p = parsePairs(t); return { codes: p.codes.length, dated: [...p.cutoffs.values()].filter((v) => v !== null).length, errs: p.errors.length > 0 }; };
  it('lists', () => {
    expect(pairs('HYP111\t15-11-2026\nHYP222\t16-11-2026')).toEqual({ codes: 2, dated: 2, errs: false });
    expect(pairs('HYP111,15-11-2026\nHYP222,16-11-2026')).toEqual({ codes: 2, dated: 2, errs: false });
    expect(pairs('HYP111   15-11-2026')).toEqual({ codes: 1, dated: 1, errs: false });
    expect(pairs('\n  HYP111  15-11-2026  \n\n\n')).toEqual({ codes: 1, dated: 1, errs: false });
    expect(pairs('HYP111\nHYP222\nHYP333')).toEqual({ codes: 3, dated: 0, errs: true });
    expect(pairs('HYP111 15-11-2026\nHYP222\nHYP333 16-11-2026')).toEqual({ codes: 3, dated: 2, errs: true });
    expect(pairs('HYP111 banana')).toEqual({ codes: 1, dated: 0, errs: true });
    expect(pairs('HYP111 15-11-2026\nHYP111 16-11-2026')).toEqual({ codes: 1, dated: 1, errs: false });
  });
  it('a bare paste is kept, with a message saying what to do', () => {
    const p = parsePairs('10312310\n10313313\n10305585');
    expect(p.codes).toHaveLength(3);
    expect(p.errors[0]).toContain('no date');
  });
  it('the shared date fills only lines with no date; an unreadable date stays an error', () => {
    const p = parsePairs('HYP111 15-11-2026\nHYP222\nHYP333\nHYP444 banana');
    fillSharedDate(p, parseCutoff('01-12-2026'));
    expect(day(p.cutoffs.get('HYP111')!)).toBe('2026-11-15');
    expect(day(p.cutoffs.get('HYP222')!)).toBe('2026-12-01');
    expect(day(p.cutoffs.get('HYP333')!)).toBe('2026-12-01');
    expect(p.cutoffs.get('HYP444')).toBeNull();
    expect(p.badDates.has('HYP444')).toBe(true);
  });
});

describe('ticket: binds who, what, why and when', () => {
  const ME = 'abhiraj@mcaffeine.com';
  const CODES = ['HYP111', 'HYP222', 'HYP333'];
  const REASON = 'Intransit_delay';
  const at = (d: string) => new Map(CODES.map((c) => [c, parseCutoff(d)]));
  const CUT = at('15-11-2026');
  const good = issueTicket(CODES, REASON, CUT, ME);
  const refused = (fn: () => unknown) => expect(fn).toThrow(TicketError);
  const ok = (fn: () => unknown) => expect(fn()).toBe(true);

  it('the same punch, in any paste order', () => {
    ok(() => verifyTicket(good, CODES, REASON, CUT, ME));
    ok(() => verifyTicket(good, [...CODES].reverse(), REASON, CUT, ME));
  });
  it('forgery and tampering', () => {
    refused(() => verifyTicket(null, CODES, REASON, CUT, ME));
    refused(() => verifyTicket('', CODES, REASON, CUT, ME));
    refused(() => verifyTicket('abc.def', CODES, REASON, CUT, ME));
    refused(() => verifyTicket(`${good.slice(0, good.lastIndexOf('.'))}.TAMPERED`, CODES, REASON, CUT, ME));
    refused(() => verifyTicket(`x${good}`, CODES, REASON, CUT, ME));
    const raw = good.slice(0, good.lastIndexOf('.'));
    const body = { ...(JSON.parse(Buffer.from(raw, 'base64url').toString()) as object), exp: Math.floor(Date.now() / 1000) + 99999 };
    const forged = Buffer.from(JSON.stringify(body)).toString('base64url');
    const sig = crypto.createHmac('sha256', 'not-the-real-secret').update(forged).digest('base64url');
    refused(() => verifyTicket(`${forged}.${sig}`, CODES, REASON, CUT, ME));
  });
  it('scope: never more than approved', () => {
    refused(() => verifyTicket(good, [...CODES, 'ZZ_EXTRA'], REASON, CUT, ME));
    refused(() => verifyTicket(good, [...CODES.slice(0, -1), 'ZZ_OTHER'], REASON, CUT, ME));
    refused(() => verifyTicket(good, CODES.slice(0, 1), REASON, CUT, ME));
    refused(() => verifyTicket(good, CODES, 'Lost_in_transit', CUT, ME));
  });
  it('the date guard cannot be sidestepped by reusing a ticket', () => {
    refused(() => verifyTicket(good, CODES, REASON, at('01-12-2026'), ME));
    refused(() => verifyTicket(good, CODES, REASON, at('01-10-2026'), ME));
    refused(() => verifyTicket(good, CODES, REASON, new Map(CODES.map((c) => [c, null])), ME));
  });
  it('identity', () => {
    refused(() => verifyTicket(good, CODES, REASON, CUT, 'someone.else@mcaffeine.com'));
    ok(() => verifyTicket(good, CODES, REASON, CUT, 'AbhiRaj@McAffeine.com'));
  });
  it('expiry: 30 minutes', () => {
    const stale = issueTicket(CODES, REASON, CUT, ME, Date.now(), -1);
    refused(() => verifyTicket(stale, CODES, REASON, CUT, ME));
    ok(() => verifyTicket(good, CODES, REASON, CUT, ME, Date.now() + 29 * 60_000));
    refused(() => verifyTicket(good, CODES, REASON, CUT, ME, Date.now() + 31 * 60_000));
  });
});
