import { describe, expect, it } from 'vitest';
import { QC_NYKAA_LOGIN_TEXT } from '../../../constants';
import { blockedPage, frameShown } from '../qc/portals/login';
import { hasNykaaToken, personLoginOf, personLoginRefusal, personLoginView } from '../qc/portals/person-login';

// A person's login for the Nykaa robot (Connect Nykaa, 2026-12-14) and the CAPTCHA picture-check frame.

const TOKEN = 'tok-SECRET-123';
const session = (o: { token?: string | null; connectedAt?: string; workedAt?: string; deadAt?: string } = {}): string =>
  JSON.stringify({
    cookies: [],
    origins: o.token === null ? [] : [{ origin: 'https://seller.nykaa.com', localStorage: [{ name: 'user', value: JSON.stringify({ token: o.token ?? TOKEN, refresh_token: 'r' }) }] }],
    sessionStorage: {},
    savedAt: '2026-12-15T03:00:00.000Z',
    ...(o.connectedAt === undefined ? { connectedAt: '2026-12-15T03:00:00.000Z' } : o.connectedAt ? { connectedAt: o.connectedAt } : {}),
    connectedBy: 'Asha',
    ...(o.workedAt ? { workedAt: o.workedAt } : {}),
    ...(o.deadAt ? { deadAt: o.deadAt } : {}),
  });

describe('Nykaa person login (2026-12-14)', () => {
  it('the token is in localStorage user: JSON with a non-empty token', () => {
    expect(hasNykaaToken(JSON.stringify({ token: 'x' }))).toBe(true);
    expect(hasNykaaToken(JSON.stringify({ token: '  ' }))).toBe(false);
    expect(hasNykaaToken('not json')).toBe(false);
    expect(hasNykaaToken(undefined)).toBe(false);
  });

  it('connected and working: no refusal; the view never carries the token', () => {
    const p = personLoginOf(session({ workedAt: '2026-12-15T04:00:00.000Z' }));
    expect(p).toMatchObject({ connectedBy: 'Asha', hasToken: true, deadAt: null });
    expect(personLoginRefusal(p)).toBeNull();
    const view = personLoginView(p, null);
    expect(view.state).toBe('connected');
    expect(JSON.stringify(view)).not.toContain(TOKEN);
  });

  it('no file / never connected: missing; stopped (dead or token gone): stopped', () => {
    expect(personLoginRefusal(personLoginOf(null))).toBe(QC_NYKAA_LOGIN_TEXT.MISSING);
    expect(personLoginView(personLoginOf(null), null).state).toBe('missing');
    expect(personLoginRefusal(personLoginOf(session({ connectedAt: '' })))).toBe(QC_NYKAA_LOGIN_TEXT.MISSING);
    const dead = personLoginOf(session({ token: null, deadAt: '2026-12-15T05:00:00.000Z' }));
    expect(personLoginRefusal(dead)).toBe(QC_NYKAA_LOGIN_TEXT.STOPPED);
    expect(personLoginView(dead, null)).toMatchObject({ state: 'stopped', deadAt: '2026-12-15T05:00:00.000Z', connectedBy: 'Asha' });
  });

  it('a CAPTCHA block today shows as blocked, with when and whether it was reopened', () => {
    const v = personLoginView(personLoginOf(session()), { count: 0, blocked: 'a CAPTCHA (picture check) was shown', blockedAt: 'b', reopenedAt: 'r' });
    expect(v).toMatchObject({ state: 'blocked', blockedAt: 'b', reopenedAt: 'r' });
  });
});

describe('CAPTCHA picture check in a frame (2026-12-14)', () => {
  const vp = { width: 1500, height: 900 };
  const box = { x: 550, y: 0, width: 400, height: 580 };
  it('only a challenge a person would see counts', () => {
    expect(frameShown({ visible: true, opacity: 1, box }, vp)).toBe(true);
    expect(frameShown({ visible: false, opacity: 1, box }, vp)).toBe(false); // idle: visibility hidden
    expect(frameShown({ visible: true, opacity: 1, box: { ...box, y: -10000 } }, vp)).toBe(false); // parked off-screen
    expect(frameShown({ visible: true, opacity: 0, box }, vp)).toBe(false); // faded out
    expect(frameShown({ visible: true, opacity: 1, box: { ...box, width: 0, height: 0 } }, vp)).toBe(false);
    expect(frameShown({ visible: true, opacity: 1, box: null }, vp)).toBe(false);
  });
  it('a shown frame is a CAPTCHA even when the page text says nothing', () => {
    expect(blockedPage('Log In Enter your registered email id below to login', false, true)).toBe('a CAPTCHA (picture check) was shown');
    expect(blockedPage('Log In Enter your registered email id below to login', false, false)).toBeNull();
  });
});
