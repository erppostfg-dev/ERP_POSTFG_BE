import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import type { LedgerEntry } from '../qc/portals/ledger';
import { loginGate, PortalJobDeps, runPortalJob } from '../qc/portals/job';
import { LoginNeeded } from '../qc/portals/login';
import type { PageRobot } from '../qc/portals/robot';
import type { PortalJob, WorkerAnswer } from '../qc/portals/types';
import type { Ask, AskParent } from '../worker-ask';

// The worker side of a portal job with a fake browser, login, page robot and main process (no portal is opened).

const dir = path.join(os.tmpdir(), `qc-portal-job-${process.pid}`);
const entry = (report: 'soh' | 'grn', p: Partial<LedgerEntry> = {}): LedgerEntry => ({ portal: 'zepto', report, day: '2026-12-03', runId: '7', claimedAt: '', ...p });

const job = (p: Partial<PortalJob> = {}): PortalJob => ({
  kind: 'qc-portal', portal: 'zepto', mode: 'full', lookOnly: false, creds: { user: 'u' }, cacheDir: dir, outDir: dir, asOf: '2026-12-03',
  lookMs: 1_000, browser: 'shell', light: false,
  reports: [{ report: 'grn', action: 'request', entry: entry('grn', { from: '2026-11-03', to: '2026-12-03' }) }],
  ...p,
});

const fakeRobot = (events: string[], collect: Awaited<ReturnType<PageRobot['collect']>> = { state: 'ready', file: 'f.csv' }): PageRobot => ({
  queued: true,
  prepare: async (_p, r) => { events.push(`prepare ${r.report}`); return '{"names":["GRN"],"seen":["old"]}'; },
  submit: async (_p, r) => { events.push(`CLICK ${r.report}`); return null; },
  collect: async (_p, e, r) => { events.push(`collect ${r.report} hint=${e.rowHint ? 'yes' : 'no'}`); return collect; },
  look: async (_p, r) => { events.push(`look ${r.report}`); return '1 row'; },
});

const deps = (events: string[], o: Partial<PortalJobDeps> = {}): PortalJobDeps => {
  const robot = fakeRobot(events);
  const context = { storageState: async () => ({ cookies: [], origins: [] }), pages: () => [] };
  return {
    open: (async () => ({ browser: { close: async () => undefined }, context, page: { setDefaultTimeout: () => undefined } })) as unknown as PortalJobDeps['open'],
    login: async () => { events.push('login'); return { codeUsedAt: null }; },
    robots: { zepto: robot, purplle: robot, instamart: robot, nykaa: robot, blinkit: robot },
    guard: () => null,
    ...o,
  };
};

const asker = (events: string[], answer: (q: Ask) => Omit<WorkerAnswer, 'type' | 'id'> | null): AskParent => async (q) => {
  events.push(`ask ${q.op}`);
  const a = answer(q);
  return a ? { type: 'answer', id: 1, ...a } : null;
};

const log = (): void => undefined;

describe('portal job (worker): click only after the main process claimed the day\'s row', () => {
  it('ok -> click, tell the click time, collect', async () => {
    const ev: string[] = [];
    const res = await runPortalJob(job(), log, asker(ev, () => ({ ok: true })), deps(ev));
    expect(ev).toEqual(['login', 'prepare grn', 'ask claim', 'CLICK grn', 'ask update', 'collect grn hint=yes']);
    expect(res.outcomes[0]).toMatchObject({ report: 'grn', status: 'fetched', file: 'f.csv' });
    expect(res.outcomes[0].clickedAt).toBeTruthy();
  });
  it('no answer in time -> no click', async () => {
    const ev: string[] = [];
    const res = await runPortalJob(job(), log, asker(ev, () => null), deps(ev));
    expect(ev).not.toContain('CLICK grn');
    expect(res.outcomes[0].status).toBe('failed');
  });
  it('claim refused with the row already there -> no click, collect that row', async () => {
    const ev: string[] = [];
    const there = entry('grn', { clickedAt: '2026-12-03T05:00:00.000Z', rowHint: '{"names":["GRN"],"seen":[]}', runId: '6' });
    const res = await runPortalJob(job(), log, asker(ev, () => ({ ok: false, entry: there })), deps(ev));
    expect(ev).toEqual(['login', 'prepare grn', 'ask claim', 'collect grn hint=yes']);
    expect(res.outcomes[0].status).toBe('fetched');
  });
  it('a collect-only job never claims or clicks', async () => {
    const ev: string[] = [];
    const reports = [{ report: 'soh' as const, action: 'collect' as const, entry: entry('soh', { clickedAt: '2026-12-03T05:00:00.000Z' }) }];
    await runPortalJob(job({ mode: 'collect', reports }), log, asker(ev, () => ({ ok: true })), deps(ev));
    expect(ev).toEqual(['login', 'collect soh hint=no']);
  });
  it('look only: logs in and looks, never asks or clicks', async () => {
    const ev: string[] = [];
    const res = await runPortalJob(job({ lookOnly: true }), log, asker(ev, () => ({ ok: true })), deps(ev));
    expect(ev).toEqual(['login', 'look grn']);
    expect(res.outcomes[0]).toMatchObject({ status: 'skipped', message: 'look only - 1 row' });
  });
  it('not ready in the look time -> waiting', async () => {
    const ev: string[] = [];
    const d = deps(ev);
    const robot = fakeRobot(ev, { state: 'pending', note: 'being prepared' });
    const res = await runPortalJob(job(), log, asker(ev, () => ({ ok: true })), { ...d, robots: { zepto: robot, purplle: robot, instamart: robot, nykaa: robot, blinkit: robot } });
    expect(res.outcomes[0]).toMatchObject({ status: 'waiting', message: 'being prepared' });
  });
  it('the worker guard refuses -> nothing opened', async () => {
    const ev: string[] = [];
    const res = await runPortalJob(job(), log, asker(ev, () => ({ ok: true })), deps(ev, {
      guard: () => 'this is not the live database (mcaff_postfg_dev)',
      open: (async () => { ev.push('OPEN'); throw new Error('no'); }) as unknown as PortalJobDeps['open'],
    }));
    expect(ev).toEqual([]);
    expect(res.outcomes[0]).toMatchObject({ status: 'skipped' });
  });
  it('login fails -> login needed, no request', async () => {
    const ev: string[] = [];
    const res = await runPortalJob(job(), log, asker(ev, () => ({ ok: true })), deps(ev, { login: async () => { throw new LoginNeeded('two code mails'); } }));
    expect(ev).toEqual([]);
    expect(res.outcomes[0]).toMatchObject({ status: 'login_needed', message: 'two code mails' });
  });
});

describe('portal job: the login gate and the browser (R3, 2026-12-08)', () => {
  it('the login gets a gate that asks the main process; refused = why, no answer = no login', async () => {
    const ev: string[] = [];
    const refused = loginGate(asker(ev, () => ({ ok: false, reason: 'the 1 login(s) allowed today were used' })));
    expect(await refused.mayLogin()).toMatch(/allowed today were used/);
    expect(await loginGate(asker(ev, () => null)).mayLogin()).toMatch(/did not answer/);
    expect(await loginGate(asker(ev, () => ({ ok: true }))).mayLogin()).toBeNull();
    await loginGate(asker(ev, () => ({ ok: true }))).block('a CAPTCHA was shown');
    expect(ev).toEqual(['ask login', 'ask login', 'ask login', 'ask block']);
  });
  it('Nykaa always opens in the new headless, whatever QC_ROBOT_BROWSER says; others as set', async () => {
    const kinds: string[] = [];
    for (const portal of ['nykaa', 'zepto'] as const) {
      const ev: string[] = [];
      const d = deps(ev);
      const open = d.open;
      d.open = (async (f: string | null, o: { browser: 'new' | 'shell'; light: boolean }) => { kinds.push(`${portal} ${o.browser}`); return open(f, o); }) as PortalJobDeps['open'];
      d.login = async (_p, _pg, _c, _cr, _s, _l, gate) => { ev.push(gate ? 'login with gate' : 'login'); return { codeUsedAt: null }; };
      await runPortalJob(job({ portal, reports: [{ report: 'soh', action: 'request', entry: entry('soh', { portal }) }] }), log, asker(ev, () => ({ ok: true })), d);
      expect(ev[0]).toBe('login with gate');
    }
    expect(kinds).toEqual(['nykaa new', 'zepto shell']);
  });
});
