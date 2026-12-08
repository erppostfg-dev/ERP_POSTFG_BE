import { describe, expect, it } from 'vitest';
import { claimRefusal, decide, grnRange, LedgerEntry, ledgerKey, loginDayKey, loginRefusal } from '../qc/portals/ledger';

const at = (istIso: string): number => Date.parse(`${istIso}+05:30`);
const E = (p: Partial<LedgerEntry>): LedgerEntry => ({ portal: 'zepto', report: 'grn', day: '2026-12-03', runId: '9', claimedAt: '2026-12-03T05:00:00.000Z', ...p });

describe('ledger (each portal report requested once per IST day, 2026-12-03)', () => {
  it('key', () => expect(ledgerKey('zepto', 'soh', '2026-12-03')).toBe('qc:req:zepto:soh:2026-12-03'));

  it('no row: request; downloaded: done', () => {
    expect(decide(null, Date.now(), 30, true).action).toBe('request');
    expect(decide(E({ clickedAt: '2026-12-03T05:00:10.000Z', downloadedAt: '2026-12-03T05:03:00.000Z' }), Date.now(), 30, true).action).toBe('done');
  });
  it('claimed but never clicked: failed, never requested again', () => {
    const d = decide(E({}), at('2026-12-03T10:40'), 30, true);
    expect(d.action).toBe('failed');
    expect(d.message).toMatch(/10:30/);
  });
  it('clicked, no file yet: collect until 30 min after the click, then failed', () => {
    const e = E({ clickedAt: new Date(at('2026-12-03T10:30')).toISOString() });
    expect(decide(e, at('2026-12-03T10:59'), 30, true).action).toBe('collect');
    const late = decide(e, at('2026-12-03T11:01'), 30, true);
    expect(late.action).toBe('failed');
    expect(late.message).toMatch(/requested at 10:30/);
  });
  it('Purplle (no report list): a click with no file is final for the day', () => {
    const d = decide(E({ portal: 'purplle', clickedAt: new Date(at('2026-12-03T10:30')).toISOString() }), at('2026-12-03T10:31'), 30, false);
    expect(d.action).toBe('failed');
    expect(d.message).toMatch(/upload the file by hand/);
  });
  it('no claim at 23:46 IST, nor once the IST day has changed (asOf 12-03, now 12-04 00:01 IST)', () => {
    expect(claimRefusal('2026-12-03', at('2026-12-03T23:40'))).toBeNull();
    expect(claimRefusal('2026-12-03', at('2026-12-03T23:46'))).toMatch(/midnight/);
    expect(claimRefusal('2026-12-03', at('2026-12-04T00:01'))).toMatch(/day changed/);
  });
  it('at 01:00 IST (UTC still the day before) the claim and the GRN range use the IST day', () => {
    expect(claimRefusal('2026-12-04', at('2026-12-04T01:00'))).toBeNull();
    expect(grnRange('2026-12-04', 30)).toEqual({ from: '2026-11-04', to: '2026-12-04' });
  });
});

describe("a portal's logins of the day (2026-12-08)", () => {
  it('key', () => expect(loginDayKey('nykaa', '2026-12-08')).toBe('qc:login:nykaa:2026-12-08'));
  it('cap reached, blocked, no cap', () => {
    expect(loginRefusal(null, 1)).toBeNull();
    expect(loginRefusal({ count: 0 }, 1)).toBeNull();
    expect(loginRefusal({ count: 1, lastAt: '2026-12-08T02:00:00.000Z' }, 1)).toBe('the 1 login(s) allowed today were used (last at 07:30) - upload the file by hand');
    expect(loginRefusal({ count: 9 }, null)).toBeNull();
    expect(loginRefusal({ count: 0, blocked: 'a CAPTCHA was shown', blockedAt: '2026-12-08T02:00:00.000Z' }, null)).toMatch(/^blocked today at 07:30 \(a CAPTCHA was shown\)/);
  });
});
