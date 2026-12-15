import fs from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QC_NYKAA_LOGIN_TEXT } from '../../../constants';
import { loginPortal, LoginNeeded } from '../qc/portals/login';

// The robot's Nykaa visit with a person's login (2026-12-14), on a fake page: never the login form, never a code.

const { waitForPortalOtp } = vi.hoisted(() => ({ waitForPortalOtp: vi.fn(async () => '123456') }));
vi.mock('../../email-intake/otp-mail', () => ({ waitForPortalOtp }));
vi.mock('../../email-intake/gmail.client', () => ({ getGmail: () => ({}) }));

interface FakeOpts { landOn: string; text?: string; captchaFrame?: boolean; gotoThrows?: boolean }

const fakePage = (o: FakeOpts) => {
  const gotos: string[] = [];
  let url = 'about:blank';
  const frame = { isVisible: async () => true, evaluate: async () => 1, boundingBox: async () => ({ x: 550, y: 0, width: 400, height: 580 }) };
  const page = {
    gotos,
    goto: async (u: string) => {
      gotos.push(u);
      if (o.gotoThrows) throw new Error('page.goto: Timeout 30000ms exceeded.');
      url = o.landOn;
    },
    waitForTimeout: async () => undefined,
    url: () => url,
    title: async () => 'Nykaa',
    viewportSize: () => ({ width: 1500, height: 900 }),
    evaluate: async () => ({ origin: 'https://seller.nykaa.com', items: {} }),
    locator: (sel: string) => ({
      innerText: async () => o.text ?? 'Report History',
      count: async () => 0,
      all: async () => (o.captchaFrame && sel.includes('recaptcha') ? [frame] : []),
    }),
  };
  const context = { storageState: async () => ({ cookies: [], origins: [{ origin: 'https://seller.nykaa.com', localStorage: [{ name: 'user', value: '{"token":"new"}' }] }] }), pages: () => [page] };
  return { page, context };
};

let dir: string;
let file: string;
const writeSession = (extra: Record<string, unknown> = {}, token = 'tok'): void =>
  fs.writeFileSync(file, JSON.stringify({
    cookies: [], origins: [{ origin: 'https://seller.nykaa.com', localStorage: [{ name: 'user', value: JSON.stringify({ token }) }] }],
    savedAt: '2026-12-15T03:00:00.000Z', connectedAt: '2026-12-15T03:00:00.000Z', connectedBy: 'Asha', ...extra,
  }));
const gate = () => ({ mayLogin: vi.fn(async () => null), block: vi.fn(async () => undefined) });
const run = (o: FakeOpts, g = gate()) => {
  const { page, context } = fakePage(o);
  const lines: string[] = [];
  const p = loginPortal('nykaa', page as never, context as never, { user: 'u' }, file, (l) => lines.push(l), g);
  return { p, page, lines, g };
};

describe('Nykaa robot with a person\'s login', () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nykaa-login-'));
    file = path.join(dir, 'nykaa-session.json');
    waitForPortalOtp.mockClear();
  });

  it('works: opens Report History only, keeps who connected it, notes it worked', async () => {
    writeSession();
    const { p, page, lines, g } = run({ landOn: 'https://seller.nykaa.com/download-history' });
    expect(await p).toEqual({ codeUsedAt: null });
    expect(page.gotos).toEqual(['https://seller.nykaa.com/download-history']);
    expect(lines.join('\n')).toMatch(/logged in \(saved login connected at 08:30 by Asha\)/);
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(s).toMatchObject({ connectedAt: '2026-12-15T03:00:00.000Z', connectedBy: 'Asha' });
    expect(s.workedAt).toBeTruthy();
    expect(g.mayLogin).not.toHaveBeenCalled();
    expect(waitForPortalOtp).not.toHaveBeenCalled();
  });

  it('lands on the login page: stopped working - marked, token dropped, never the form or a code', async () => {
    writeSession();
    const { p, page, g } = run({ landOn: 'https://seller.nykaa.com/login' });
    await expect(p).rejects.toThrow(QC_NYKAA_LOGIN_TEXT.STOPPED);
    expect(page.gotos).toEqual(['https://seller.nykaa.com/download-history']);
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(s.deadAt).toBeTruthy();
    expect(s.origins).toEqual([]);
    expect(s.connectedBy).toBe('Asha');
    expect(g.mayLogin).not.toHaveBeenCalled();
    expect(waitForPortalOtp).not.toHaveBeenCalled();
  });

  it('no saved login: not connected, nothing opened', async () => {
    const { p, page } = run({ landOn: 'x' });
    await expect(p).rejects.toThrow(QC_NYKAA_LOGIN_TEXT.MISSING);
    expect(page.gotos).toEqual([]);
  });

  it('a stopped login (no reconnect since): nothing opened', async () => {
    writeSession({ deadAt: '2026-12-15T05:00:00.000Z' });
    const { p, page } = run({ landOn: 'x' });
    await expect(p).rejects.toThrow(QC_NYKAA_LOGIN_TEXT.STOPPED);
    expect(page.gotos).toEqual([]);
  });

  it('a picture check is shown: blocked for the day, no retry', async () => {
    writeSession();
    const { p, g } = run({ landOn: 'https://seller.nykaa.com/download-history', captchaFrame: true });
    await expect(p).rejects.toThrow(/CAPTCHA \(picture check\) was shown - not tried again today/);
    expect(g.block).toHaveBeenCalledWith('a CAPTCHA (picture check) was shown');
  });

  it('a timeout is not "stopped working": the login is kept for the next build', async () => {
    writeSession();
    const { p } = run({ landOn: 'x', gotoThrows: true });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoginNeeded);
    expect((err as Error).message).toMatch(/Timeout 30000ms/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).deadAt).toBeUndefined();
  });

  it('a timeout behind a picture check on another portal says CAPTCHA, not Timeout', async () => {
    const { page, context } = fakePage({ landOn: 'https://brands.zepto.co.in/login', captchaFrame: true, gotoThrows: true });
    const g = gate();
    const err = await loginPortal('zepto', page as never, context as never, { user: 'u', password: 'p' }, path.join(dir, 'zepto.json'), () => undefined, g).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/CAPTCHA \(picture check\)/);
    expect(g.block).toHaveBeenCalled();
  });
});
