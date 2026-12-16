import { beforeEach, describe, expect, it, vi } from 'vitest';

/** app_state in memory for the keep-alive run: SELECT value, INSERT IGNORE, UPDATE ... JSON_SET ... WHERE obtainedAt. */
const store = new Map<string, Record<string, unknown>>();
const updates: { fields: string[]; args: unknown[] }[] = [];
const query = vi.fn((sql: string, args: unknown[]) => {
  const q = sql.trim();
  if (q.startsWith('SELECT value')) return Promise.resolve(store.has(args[0] as string) ? [{ value: store.get(args[0] as string) }] : []);
  if (q.startsWith('INSERT IGNORE')) {
    if (!store.has(args[0] as string)) store.set(args[0] as string, JSON.parse(args[1] as string) as Record<string, unknown>);
    return Promise.resolve([]);
  }
  if (q.startsWith('UPDATE')) {
    const fields = [...q.matchAll(/'\$\.(\w+)', CAST/g)].map((m) => m[1]);
    updates.push({ fields, args });
    const row = store.get(args[fields.length] as string);
    if (row && ((row.obtainedAt as string | null | undefined) ?? 'null') === args[fields.length + 1]) fields.forEach((f, n) => { row[f] = JSON.parse(args[n] as string); });
    return Promise.resolve([]);
  }
  return Promise.reject(new Error(`unexpected query ${sql}`));
});
vi.mock('../../../config/data-source', () => ({ AppDataSource: { query: (s: string, a: unknown[]) => query(s, a) } }));
let attachLive = true;
const notify = vi.fn(() => Promise.resolve());
vi.mock('../uniware-docs/attach.service', async (orig) => ({
  ...(await orig<typeof import('../uniware-docs/attach.service')>()),
  currentAttachMode: () => (attachLive ? { live: true, reason: null } : { live: false, reason: 'flag off' }),
  notifyStaleIfDue: () => notify(),
}));

import { env } from '../../../config/env';
import { D2C_INVOICE_DOCS, D2C_STATE_KEY } from '../../../constants';
import { keyOf, open, seal } from '../../../utils/secret-box';
import { afterFailure, attachModeOf, backoffMs, dueNow } from '../uniware-docs/attach.service';
import { capabilityOf, mintStatusOf, uploadLinkOf, UniwareDocsThrottled, UniwareSessionStale } from '../uniware-docs/document';
import { findPdf } from '../uniware-docs/invoice-pdf';
import { pingDue, runKeepAliveOnce } from '../uniware-docs/keep-alive';
import { cookieHeaderOf, markOk, markStale, staleMailDue } from '../uniware-docs/session';

/*
 * Invoice PDF onto the inward PO (2026-12-09), no network: the secret box, the cookies taken from the browser, what a
 * mint / upload-link answer means, finding the PDF in an answer, back-off and the mode; the keep-alive (2026-12-14):
 * mint status, when the stale mail is due, when a ping is due, one run with a fake mint.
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

describe('mint status (2026-12-14)', () => {
  it('429 / 5xx = busy, a redirect = stale, anything else is read from the body', () => {
    for (const st of [429, 500, 502, 503]) expect(mintStatusOf(st)).toBe('busy');
    for (const st of [301, 302]) expect(mintStatusOf(st)).toBe('stale');
    for (const st of [200, 401, 400]) expect(mintStatusOf(st)).toBeNull();
    // the body rules are unchanged: 401 is still a dead login
    expect(() => capabilityOf(401, JSON.stringify({ successful: false }), 'PO-X')).toThrow(UniwareSessionStale);
  });
});

describe('stale mail due', () => {
  const now = Date.parse('2026-12-14T10:00:00Z');
  const dead = { enc: 'v1.x', stale: true, staleSince: '2026-12-14T08:00:00.000Z', staleNotifiedAt: null as string | null };
  it('only for a dead login with PDFs waiting; first time, then after REMIND_HOURS; a new stale period mails again', () => {
    expect(staleMailDue({ ...dead, stale: false }, 5, now)).toBe(false);
    expect(staleMailDue(dead, 0, now)).toBe(false);
    expect(staleMailDue(dead, 3, now)).toBe(true);
    expect(staleMailDue({ ...dead, staleNotifiedAt: '2026-12-14T09:00:00.000Z' }, 3, now)).toBe(false);
    const older = { ...dead, staleSince: '2026-12-13T08:00:00.000Z' };
    expect(staleMailDue({ ...older, staleNotifiedAt: new Date(now - 23 * 3600_000).toISOString() }, 3, now)).toBe(false);
    expect(staleMailDue({ ...older, staleNotifiedAt: new Date(now - 24 * 3600_000).toISOString() }, 3, now)).toBe(true);
    // mailed in the last stale period, re-Connected, dead again
    expect(staleMailDue({ ...dead, staleNotifiedAt: '2026-12-14T07:00:00.000Z' }, 3, now)).toBe(true);
    // never connected (no login saved) counts as dead
    expect(staleMailDue({ enc: null, stale: false, staleSince: null, staleNotifiedAt: null }, 1, now)).toBe(true);
  });
});

describe('ping due', () => {
  const now = Date.parse('2026-12-14T10:00:00Z');
  it('a saved login not known stale, not used well within 10 min', () => {
    expect(pingDue({ enc: null, stale: false, lastOkAt: null }, now)).toBe(false);
    expect(pingDue({ enc: 'v1.x', stale: true, lastOkAt: null }, now)).toBe(false);
    expect(pingDue({ enc: 'v1.x', stale: false, lastOkAt: null }, now)).toBe(true);
    expect(pingDue({ enc: 'v1.x', stale: false, lastOkAt: new Date(now - 9 * 60_000).toISOString() }, now)).toBe(false);
    expect(pingDue({ enc: 'v1.x', stale: false, lastOkAt: new Date(now - 10 * 60_000).toISOString() }, now)).toBe(true);
  });
});

describe('keep-alive run (fake mint, app_state in memory)', () => {
  const OBTAINED = '2026-12-14T01:00:00.000Z';
  const session = () => store.get(D2C_STATE_KEY.UNIWARE_WEB_SESSION) as Record<string, unknown>;
  const wait = vi.fn(() => Promise.resolve());
  const keyBefore = env.d2c.invoiceAttach.sessionKey;
  beforeEach(() => {
    store.clear();
    updates.length = 0;
    query.mockClear();
    notify.mockClear();
    wait.mockClear();
    attachLive = true;
    env.d2c.invoiceAttach.sessionKey = KEY.toString('base64');
    store.set(D2C_STATE_KEY.UNIWARE_WEB_SESSION, {
      enc: seal('JSESSIONID=abc', KEY), obtainedAt: OBTAINED, lastOkAt: '2026-12-14T02:00:00.000Z', stale: false, staleSince: null, staleNotifiedAt: null,
    });
    return () => {
      env.d2c.invoiceAttach.sessionKey = keyBefore;
    };
  });

  it('stale once, then OK: confirmed alive, not stale; the ping is a mint on the health-check id', async () => {
    const mint = vi.fn().mockRejectedValueOnce(new UniwareSessionStale()).mockResolvedValueOnce({});
    const r = await runKeepAliveOnce({ mint, wait });
    expect(r).toMatchObject({ pinged: true, outcome: 'ok' });
    expect(wait).toHaveBeenCalledWith(D2C_INVOICE_DOCS.KEEPALIVE.CONFIRM_DELAY_MS);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(mint).toHaveBeenCalledWith('JSESSIONID=abc', D2C_INVOICE_DOCS.HEALTHCHECK_ID);
    expect(session()).toMatchObject({ stale: false, lastPingError: null });
    expect(session().lastPingAt).toBeTruthy();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('stale twice: that login is marked stale (the UPDATE only applies to its obtainedAt)', async () => {
    const mint = vi.fn().mockRejectedValue(new UniwareSessionStale());
    const r = await runKeepAliveOnce({ mint, wait });
    expect(r.outcome).toBe('stale');
    expect(session()).toMatchObject({ stale: true, lastPingError: 'login expired' });
    const staleUpdate = updates.find((u) => u.fields.includes('stale'));
    expect(staleUpdate?.args.at(-1)).toBe(OBTAINED);
  });

  it('a newer Connect is never overwritten by the older login being marked stale / OK', async () => {
    session().obtainedAt = '2026-12-14T09:00:00.000Z';
    await markStale(OBTAINED);
    await markOk(OBTAINED, true);
    expect(session()).toMatchObject({ stale: false, lastOkAt: '2026-12-14T02:00:00.000Z' });
    expect(session().lastPingAt).toBeUndefined();
  });

  it('503 at the document login: busy, only lastPingError, never stale', async () => {
    const mint = vi.fn().mockRejectedValue(new UniwareDocsThrottled('Uniware answered 503 at document login'));
    const r = await runKeepAliveOnce({ mint, wait });
    expect(r.outcome).toBe('error');
    expect(wait).not.toHaveBeenCalled();
    expect(session()).toMatchObject({ stale: false, lastPingError: 'Uniware answered 503 at document login' });
  });

  it('used well within 10 min: no ping, only the mail check', async () => {
    session().lastOkAt = new Date().toISOString();
    const mint = vi.fn();
    expect((await runKeepAliveOnce({ mint, wait })).pinged).toBe(false);
    expect(mint).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('not live: no query, no mint, no mail check', async () => {
    attachLive = false;
    const mint = vi.fn();
    expect(await runKeepAliveOnce({ mint, wait })).toMatchObject({ skipped: 'flag off', pinged: false });
    expect(query).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
