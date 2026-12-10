import { describe, expect, it } from 'vitest';
import { D2C_INVOICE_DOCS } from '../../../constants';
import { keyOf, open, seal } from '../../../utils/secret-box';
import { afterFailure, attachModeOf, backoffMs, dueNow } from '../uniware-docs/attach.service';
import { capabilityOf, uploadLinkOf, UniwareSessionStale } from '../uniware-docs/document';
import { findPdf } from '../uniware-docs/invoice-pdf';
import { cookieHeaderOf } from '../uniware-docs/session';

/*
 * Invoice PDF onto the inward PO (2026-12-09), no network: the secret box, the cookies taken from the browser, what a
 * mint / upload-link answer means, finding the PDF in an answer, back-off and the mode.
 */

const KEY = Buffer.alloc(32, 7);
const HOST = 'pep.unicommerce.com';

describe('secret box', () => {
  it('opens with the same key only; a changed box does not open', () => {
    const box = seal('JSESSIONID=abc; IS_LOGIN=true', KEY);
    expect(box.startsWith('v1.')).toBe(true);
    expect(box).not.toContain('abc');
    expect(open(box, KEY)).toBe('JSESSIONID=abc; IS_LOGIN=true');
    expect(open(box, Buffer.alloc(32, 8))).toBeNull();
    expect(open(`${box.slice(0, -2)}xx`, KEY)).toBeNull();
    expect(open('nonsense', KEY)).toBeNull();
  });
  it('the key: base64 or hex of 32 bytes, else none', () => {
    expect(keyOf(KEY.toString('base64'))?.equals(KEY)).toBe(true);
    expect(keyOf(KEY.toString('hex'))?.equals(KEY)).toBe(true);
    expect(keyOf('short')).toBeNull();
    expect(keyOf('')).toBeNull();
    expect(keyOf(null)).toBeNull();
  });
});

describe('cookies from the browser', () => {
  it('only the exact tenant host, JSESSIONID required', () => {
    const cookies = [
      { name: 'JSESSIONID', value: 's1', domain: HOST },
      { name: 'IS_LOGIN', value: 'true', domain: `.${HOST}` },
      { name: 'other', value: 'x', domain: 'unicommerce.com' },
      { name: 'evil', value: 'y', domain: `x.${HOST}` },
      { name: 'JSESSIONID', value: 'dup', domain: HOST },
      { name: 'bad;name', value: 'z', domain: HOST },
    ];
    expect(cookieHeaderOf(cookies, HOST)).toBe('JSESSIONID=s1; IS_LOGIN=true');
    expect(cookieHeaderOf([{ name: 'IS_LOGIN', value: 'true', domain: HOST }], HOST)).toBeNull();
    expect(cookieHeaderOf('x', HOST)).toBeNull();
  });
});

describe('mint answer', () => {
  it('a capability; not JSON / 401 / USER_NOT_LOGGED_IN = login expired; other refusals name the reason', () => {
    const ok = JSON.stringify({ successful: true, token: 't', checksum: 'c', url: 'https://docs.unicommerce.com/', identifier: 'PO-X' });
    expect(capabilityOf(200, ok, 'PO-X')).toEqual({ identifier: 'PO-X', token: 't', checksum: 'c', docsHost: 'https://docs.unicommerce.com' });
    expect(() => capabilityOf(200, '<html>login</html>', 'PO-X')).toThrow(UniwareSessionStale);
    expect(() => capabilityOf(401, JSON.stringify({ successful: false }), 'PO-X')).toThrow(UniwareSessionStale);
    expect(() => capabilityOf(200, JSON.stringify({ successful: false, errors: [{ message: 'USER_NOT_LOGGED_IN' }] }), 'PO-X')).toThrow(UniwareSessionStale);
    expect(() => capabilityOf(200, JSON.stringify({ successful: false, errors: [{ message: 'bad identifier' }] }), 'PO-X')).toThrow('bad identifier');
    expect(() => capabilityOf(200, JSON.stringify({ successful: true, token: 't' }), 'PO-X')).toThrow('without a capability');
  });
});

describe('upload link answer', () => {
  it('link / already there (1003) / refused with the reason', () => {
    expect(uploadLinkOf({ preSignedUploadUrl: 'https://s3/x' })).toEqual({ url: 'https://s3/x' });
    expect(uploadLinkOf({ errors: [{ code: 1003 }] })).toEqual({ exists: true });
    expect(uploadLinkOf({ errors: [{ message: 'DOCUMENT_ALREADY_EXIST' }] })).toEqual({ exists: true });
    expect(uploadLinkOf({ errors: [{ code: 5, message: 'PO closed' }] })).toEqual({ refused: '5 PO closed' });
    expect(uploadLinkOf(null)).toEqual({ refused: 'no reason given' });
  });
});

describe('finding the PDF', () => {
  const pdf = Buffer.from('%PDF-1.4 test');
  it('a base64 field (plain or data: URL), anywhere in the answer', () => {
    expect(findPdf({ invoice: { file: pdf.toString('base64') } })).toEqual({ kind: 'bytes', bytes: pdf });
    expect(findPdf({ list: [{ x: `data:application/pdf;base64,${pdf.toString('base64')}` }] })).toEqual({ kind: 'bytes', bytes: pdf });
  });
  it('else a https link named like a PDF / url', () => {
    expect(findPdf({ invoicePdfUrl: 'https://cdn/x' })).toEqual({ kind: 'link', url: 'https://cdn/x' });
    expect(findPdf({ a: 'https://cdn/inv.pdf?sig=1' })).toEqual({ kind: 'link', url: 'https://cdn/inv.pdf?sig=1' });
    expect(findPdf({ home: 'https://cdn/page' })).toBeNull();
    expect(findPdf({ successful: true })).toBeNull();
  });
});

describe('back-off and giving up', () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  it('1, 2, 4 ... runs, capped at 6 h', () => {
    expect(backoffMs(1)).toBe(30 * 60_000);
    expect(backoffMs(2)).toBe(60 * 60_000);
    expect(backoffMs(9)).toBe(D2C_INVOICE_DOCS.BACKOFF_MAX_MS);
  });
  it('the 10th failure gives up and mails once', () => {
    let t = afterFailure(undefined, 'x', now);
    expect(t.notify).toBe(false);
    expect(dueNow(t.next, now)).toBe(false);
    expect(dueNow(t.next, now + backoffMs(1))).toBe(true);
    for (let i = 1; i < D2C_INVOICE_DOCS.MAX_TRIES - 1; i++) t = afterFailure(t.next, 'x', now);
    expect(t.next.tries).toBe(D2C_INVOICE_DOCS.MAX_TRIES - 1);
    const last = afterFailure(t.next, 'x', now);
    expect(last.notify).toBe(true);
    expect(dueNow(last.next, now + 10 * 86400_000)).toBe(false);
    expect(afterFailure(last.next, 'x', now).notify).toBe(false);
  });
});

describe('attach mode', () => {
  const live = { live: true, reason: null };
  const f = { pdfReady: true, since: '2026-12-10T00:00:00+05:30', facilities: ['mCaff_Mumbai2'], unavailable: null };
  it('needs the probe-confirmed PDF call, Connect possible, SINCE and facilities on top of the shared guard', () => {
    expect(attachModeOf(live, f)).toEqual(live);
    expect(attachModeOf({ live: false, reason: 'flag off' }, f).reason).toBe('flag off');
    expect(attachModeOf(live, { ...f, pdfReady: false }).reason).toContain('not confirmed by the probe');
    expect(attachModeOf(live, { ...f, unavailable: 'UNIWARE_SESSION_KEY is not set' }).reason).toBe('UNIWARE_SESSION_KEY is not set');
    expect(attachModeOf(live, { ...f, since: null }).live).toBe(false);
    expect(attachModeOf(live, { ...f, facilities: [] }).live).toBe(false);
  });
});
