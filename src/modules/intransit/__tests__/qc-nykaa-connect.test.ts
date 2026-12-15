import { beforeEach, describe, expect, it, vi } from 'vitest';
import { saveRobotLogin } from '../robot-login';

// Connect Nykaa (2026-12-14): the posted login becomes the B2B robot's session file; no cookie, no fetch.

const { putCache, startConnector, reopenLoginDay } = vi.hoisted(() => ({
  putCache: vi.fn(async () => undefined),
  startConnector: vi.fn(async () => ({ id: '7' })),
  reopenLoginDay: vi.fn(async () => 'lifted' as const),
}));
vi.mock('../s3/caches', () => ({ putCache }));
vi.mock('../s3/scope', () => ({ storageOn: () => true, writeScope: () => 'prod' }));
vi.mock('../runs.service', () => ({ startConnector }));
vi.mock('../qc/portals/ledger', () => ({ reopenLoginDay }));
vi.mock('../../../config/data-source', () => ({ AppDataSource: { isInitialized: true } }));

const TOKEN = 'tok-SECRET-123';
const who = { id: 5, name: 'Asha' };
const user = { name: 'user', value: JSON.stringify({ token: TOKEN, refresh_token: 'r' }) };

describe('Connect Nykaa', () => {
  beforeEach(() => vi.clearAllMocks());

  it('stores local + session storage with who connected it; no cookie kept; no fetch; blockNote passed on', async () => {
    const res = await saveRobotLogin('nykaa', {
      cookies: [{ name: 'shop_session', value: 'personal', domain: 'www.nykaa.com' }],
      localStorage: [user, { name: '_grecaptcha', value: 'x' }],
      sessionStorage: [{ name: 'tab', value: '1' }, { name: 'rc::a', value: 'y' }],
    }, who as never);
    expect(res).toMatchObject({ portal: 'Nykaa seller portal', cookies: 0, check: null, checkError: null, blockNote: 'lifted' });
    expect(startConnector).not.toHaveBeenCalled();
    const [file, text] = putCache.mock.calls[0] as unknown as [string, string];
    expect(file).toBe('nykaa-session.json');
    const s = JSON.parse(text);
    expect(s.cookies).toEqual([]);
    expect(s.origins).toEqual([{ origin: 'https://seller.nykaa.com', localStorage: [user] }]);
    expect(s.sessionStorage).toEqual({ 'https://seller.nykaa.com': { tab: '1' } });
    expect(s).toMatchObject({ connectedBy: 'Asha' });
    expect(s.connectedAt).toBe(s.savedAt);
  });

  it.each([
    ['no user item', []],
    ['empty token', [{ name: 'user', value: JSON.stringify({ token: '' }) }]],
    ['not JSON', [{ name: 'user', value: 'oops' }]],
  ])('not logged in (%s): refused, nothing stored', async (_c, localStorage) => {
    await expect(saveRobotLogin('nykaa', { cookies: [], localStorage }, who as never)).rejects.toMatchObject({ statusCode: 422 });
    expect(putCache).not.toHaveBeenCalled();
  });

  it('Myntra is unchanged: a login cookie is required and the check fetch starts', async () => {
    const res = await saveRobotLogin('myntra', {
      cookies: [{ name: 'session', value: 'v', domain: 'partnersapi.myntrainfo.com' }],
    }, who as never);
    expect(res.cookies).toBe(1);
    expect(startConnector).toHaveBeenCalledOnce();
    expect(res.blockNote).toBeNull();
  });
});
