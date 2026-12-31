import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../../config/env';
import { UniwareApi } from '../../intransit/sources/uniware';
import { poUniwareClient, setPoUniwareClient, type UniwarePoster } from '../uniware-client';

/*
 * Uniware ended our session before the token's expiry (2026-12-31): both clients log in again once and send the request
 * once more, instead of failing every call until a restart.
 */
const LOGIN = { tenant: 'test', username: 'u', password: 'p' };
let valid: string;
let logins: number;
let posts: string[];
/** true = Uniware refuses every token, new ones too. */
let refuseAll: boolean;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const fakeFetch = async (url: string | URL, init?: RequestInit) => {
  if (String(url).includes('/oauth/token')) {
    logins++;
    valid = `t${logins}`;
    return json(200, { access_token: valid, expires_in: 43_000 });
  }
  const token = String((init!.headers as Record<string, string>).Authorization).replace('bearer ', '');
  posts.push(token);
  return refuseAll || token !== valid ? json(401, { error: 'invalid_token' }) : json(200, { successful: true, ok: 1 });
};

const clients: [string, () => UniwarePoster][] = [
  ['in-transit / D2C client', () => new UniwareApi(LOGIN)],
  ['PO sync / create client', () => { setPoUniwareClient(null); return poUniwareClient(); }],
];

describe.each(clients)('%s', (_name, make) => {
  const before = { ...env.intransit.uniware };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    logins = 0; posts = []; refuseAll = false;
    Object.assign(env.intransit.uniware, LOGIN);
    vi.stubGlobal('fetch', fakeFetch);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Object.assign(env.intransit.uniware, before);
    setPoUniwareClient(null);
  });
  const later = () => vi.setSystemTime(Date.now() + 10 * 60_000);

  it('a session ended early: one new login, the request sent once more', async () => {
    const api = make();
    await api.post('/x', {});
    later();
    valid = 'gone';
    expect(await api.post('/x', {})).toMatchObject({ ok: 1 });
    expect({ logins, posts }).toEqual({ logins: 2, posts: ['t1', 't1', 't2'] });
  });

  it('parallel calls share that one new login', async () => {
    const api = make();
    await api.post('/x', {});
    later();
    valid = 'gone';
    await Promise.all([1, 2, 3, 4].map(() => api.post('/x', {})));
    expect(logins).toBe(2);
  });

  it('new tokens refused too: the error is thrown, no login on every call', async () => {
    const api = make();
    await api.post('/x', {});
    later();
    refuseAll = true;
    for (let i = 0; i < 5; i++) await expect(api.post('/x', {})).rejects.toThrow(/^401 from/);
    expect(logins).toBe(2);
  });
});
