import { describe, expect, it } from 'vitest';
import { ERROR_CODES, QC_NYKAA_LOGIN_TEXT, type QcPortal } from '../../../constants';
import { appError } from '../../../utils/AppError';
import { FetchDeps, fetchPortals, Ledger, OnPortalAsk } from '../qc/portals/fetch';
import { LedgerEntry, ledgerKey, LoginDay, loginDayKey, loginRefusal } from '../qc/portals/ledger';
import type { PortalJob, PortalJobOutcome, PortalJobResult } from '../qc/portals/types';

// The main-process side of the portal step, with a fake ledger, fake worker jobs and a fake intake (nothing real is opened).

const DAY = '2026-12-03';
const NOON = Date.parse(`${DAY}T12:00:00+05:30`);

const memLedger = (rows: LedgerEntry[] = []): Ledger & { rows: Map<string, LedgerEntry>; logins: Map<string, LoginDay> } => {
  const m = new Map(rows.map((e) => [ledgerKey(e.portal, e.report, e.day), e]));
  const logins = new Map<string, LoginDay>();
  return {
    rows: m,
    readDay: async (day) => [...m.values()].filter((e) => e.day === day),
    readEntry: async (key) => m.get(key) ?? null,
    claim: async (e) => {
      const key = ledgerKey(e.portal, e.report, e.day);
      if (m.has(key)) return { ok: false, entry: m.get(key) ?? null };
      m.set(key, e);
      return { ok: true };
    },
    updateEntry: async (key, patch) => {
      const e = m.get(key);
      if (e) m.set(key, { ...e, ...patch });
    },
    cleanup: async () => undefined,
    logins,
    readLoginDay: async (portal, day) => logins.get(loginDayKey(portal, day)) ?? null,
    claimLogin: async (portal, day, max) => {
      const d = logins.get(loginDayKey(portal, day)) ?? { count: 0 };
      const why = loginRefusal(d, max);
      if (why) return { ok: false, reason: why };
      logins.set(loginDayKey(portal, day), { ...d, count: d.count + 1, lastAt: new Date(NOON).toISOString() });
      return { ok: true };
    },
    blockLoginDay: async (portal, day, why) => {
      const d = logins.get(loginDayKey(portal, day)) ?? { count: 0 };
      logins.set(loginDayKey(portal, day), { ...d, blocked: why, blockedAt: new Date(NOON).toISOString() });
    },
  };
};

type JobFn = (job: PortalJob, onAsk: OnPortalAsk) => Promise<PortalJobOutcome[]>;

/** A worker job that claims + "clicks" every request, then answers what `outcome` says. */
const clicking = (outcome: (job: PortalJob, report: string) => Partial<PortalJobOutcome>): JobFn => async (job, onAsk) => {
  const res: PortalJobOutcome[] = [];
  for (const r of job.reports) {
    let clickedAt: string | undefined;
    if (r.action === 'request' && job.mode === 'full') {
      const a = await onAsk({ type: 'ask', id: 1, op: 'claim', entry: r.entry });
      if (!a.ok) {
        res.push({ report: r.report, status: 'skipped', message: a.reason });
        continue;
      }
      clickedAt = new Date(NOON).toISOString();
      await onAsk({ type: 'ask', id: 2, op: 'update', key: ledgerKey(job.portal, r.report, job.asOf), patch: { clickedAt, rowHint: 'h' } });
    }
    res.push({ report: r.report, status: 'fetched', file: `${job.portal}-${r.report}.csv`, clickedAt, ...outcome(job, r.report) });
  }
  return res;
};

const setup = (o: {
  job?: JobFn; ledger?: ReturnType<typeof memLedger>; refused?: string | null; intakeOk?: boolean; creds?: boolean; now?: number;
  /** Why Nykaa's person login may not be used (default: it is connected and working). */
  personLogin?: string | null;
} = {}) => {
  const events: string[] = [];
  const ledger = o.ledger ?? memLedger();
  const job = o.job ?? clicking(() => ({}));
  const deps: FetchDeps = {
    runId: '41', asOf: DAY, who: { id: 1, name: 'T' }, log: () => undefined, signal: new AbortController().signal, outDir: '/tmp/x',
    refused: () => o.refused ?? null,
    runJob: async (portal: QcPortal, makeJob, onAsk): Promise<PortalJobResult> => {
      const j = makeJob('/tmp/cache');
      events.push(`job ${portal} ${j.mode} ${j.reports.map((r) => `${r.report}:${r.action}`).join(',')}`);
      return { portal, outcomes: await job(j, onAsk) };
    },
    sleep: async (ms) => { events.push(`sleep ${ms}`); },
    now: () => o.now ?? NOON,
    ledger,
    intake: async (rep) => (o.intakeOk === false ? { ok: false, problem: 'no header row' } : { ok: true, rows: rep.report === 'grn' ? 12 : 30 }),
    creds: () => (o.creds === false ? { missing: 'ZEPTO_USER / ZEPTO_PASSWORD' } : { creds: { user: 'u', password: 'p', pan: 'x' } }),
    personLogin: async () => o.personLogin ?? null,
  };
  return { deps, events, ledger };
};

describe('fetchPortals (the B2B build\'s portal step, 2026-12-03)', () => {
  it('robots not allowed here: every report skipped, no job', async () => {
    const { deps, events } = setup({ refused: 'this is not the live database (mcaff_postfg_dev)' });
    const res = await fetchPortals(deps);
    expect(events).toEqual([]);
    expect(res.map((r) => r.status)).toEqual(Array(7).fill('skipped'));
  });

  it('a first build: one job per portal, every report claimed once, fetched, taken in, the ledger finished', async () => {
    const { deps, events, ledger } = setup();
    const res = await fetchPortals(deps);
    expect(events).toEqual([
      'job zepto full soh:request,grn:request', 'job purplle full grn:request', 'job instamart full soh:request',
      'job nykaa full soh:request,grn:request', 'job blinkit full soh:request',
    ]);
    expect(res.map((r) => `${r.file} ${r.status} ${r.rows}`)).toEqual([
      'Zepto_SOH.csv fetched 30', 'Zepto_GRN.csv fetched 12', 'Purplle_GRN.csv fetched 12', 'Instamart_SOH.csv fetched 30',
      'Nykaa_SOH.csv fetched 30', 'Nykaa_GRN.csv fetched 12', 'Blinkit_SOH.csv fetched 30',
    ]);
    const grn = ledger.rows.get(ledgerKey('zepto', 'grn', DAY));
    expect(grn).toMatchObject({ runId: '41', from: '2026-11-03', to: DAY, rowHint: 'h' });
    expect(grn?.downloadedAt).toBeTruthy();
  });

  it('a second build the same day: nothing requested again, nothing opened', async () => {
    const { deps, ledger } = setup();
    await fetchPortals(deps);
    const again = setup({ ledger });
    const res = await fetchPortals(again.deps);
    expect(again.events).toEqual([]);
    expect(res.every((r) => r.status === 'already')).toBe(true);
  });

  it('not ready: ONE wait with no job running, then a collect-only job; still not ready = waiting, earlier copy', async () => {
    let round = 0;
    const job: JobFn = async (j, onAsk) => {
      round++;
      const base = await clicking(() => ({ status: 'waiting', file: undefined, message: 'being prepared' }))(j, onAsk);
      return j.portal === 'zepto' ? base : base.map((o) => ({ ...o, status: 'fetched' as const, file: 'f.csv' }));
    };
    const { deps, events } = setup({ job });
    const res = await fetchPortals(deps);
    expect(events).toEqual([
      'job zepto full soh:request,grn:request', 'job purplle full grn:request', 'job instamart full soh:request',
      'job nykaa full soh:request,grn:request', 'job blinkit full soh:request',
      'sleep 300000',
      'job zepto collect soh:collect,grn:collect',
    ]);
    expect(round).toBe(6);
    expect(res[0]).toMatchObject({ status: 'waiting' });
    expect(res[0].message).toMatch(/earlier copy is used/);
  });

  it('a file that fails the column check is refused (kept aside), and the ledger is not marked downloaded', async () => {
    const { deps, ledger } = setup({ intakeOk: false });
    const res = await fetchPortals(deps);
    expect(res[0]).toMatchObject({ status: 'failed' });
    expect(res[0].message).toMatch(/refused \(no header row\)/);
    expect(ledger.rows.get(ledgerKey('zepto', 'soh', DAY))?.downloadedAt).toBeFalsy();
  });

  it('claimed earlier but never clicked (a deploy stopped it): failed for the day, never requested again', async () => {
    const ledger = memLedger([{ portal: 'zepto', report: 'soh', day: DAY, runId: '40', claimedAt: '2026-12-03T06:00:00.000Z' }]);
    const { deps, events } = setup({ ledger });
    const res = await fetchPortals(deps);
    expect(events[0]).toBe('job zepto full grn:request');
    expect(res[0]).toMatchObject({ portal: 'zepto', report: 'soh', status: 'failed' });
  });

  it('after 23:45 IST nothing new is requested', async () => {
    const { deps, events } = setup({ now: Date.parse(`${DAY}T23:50:00+05:30`) });
    const res = await fetchPortals(deps);
    expect(events).toEqual([]);
    expect(res[0].message).toMatch(/midnight/);
  });

  it('a busy portal lock or a crashed job: skipped / failed, the build goes on', async () => {
    const { deps } = setup({ job: async (j) => { throw j.portal === 'zepto' ? appError(ERROR_CODES.INTRANSIT_BUSY, 'qc:portal:zepto') : new Error('the worker stopped (exit 1)'); } });
    const res = await fetchPortals(deps);
    expect(res.map((r) => r.status)).toEqual(['skipped', 'skipped', 'failed', 'failed', 'failed', 'failed', 'failed']);
  });

  it('Nykaa never logs in from the server: a login ask is refused and never counted (2026-12-14)', async () => {
    const answers: string[] = [];
    const job: JobFn = async (j, onAsk) => {
      if (j.portal === 'nykaa') {
        const a = await onAsk({ type: 'ask', id: 9, op: 'login' });
        answers.push(a.ok ? 'ok' : `no: ${a.reason}`);
      }
      return clicking(() => ({}))(j, onAsk);
    };
    const { deps, ledger } = setup({ job });
    await fetchPortals(deps);
    expect(answers).toEqual(['no: nykaa never logs in from the server']);
    expect(ledger.logins.get(loginDayKey('nykaa', DAY))).toBeUndefined();
  });

  it.each([
    ['not connected', QC_NYKAA_LOGIN_TEXT.MISSING],
    ['stopped working', QC_NYKAA_LOGIN_TEXT.STOPPED],
  ])('Nykaa %s: no job, no browser - login needed with the plain reason', async (_c, why) => {
    const { deps, events } = setup({ personLogin: why });
    const res = await fetchPortals(deps);
    expect(events.some((e) => e.startsWith('job nykaa'))).toBe(false);
    expect(res.filter((r) => r.portal === 'nykaa').map((r) => [r.status, r.message])).toEqual([['login_needed', why], ['login_needed', why]]);
    expect(events.filter((e) => e.startsWith('job ')).length).toBeGreaterThan(0); // the other portals still run
  });

  it('Nykaa with no working login: what was downloaded earlier today stays done', async () => {
    const ledger = memLedger([{ portal: 'nykaa', report: 'soh', day: DAY, runId: '40', claimedAt: 'x', clickedAt: 'y', downloadedAt: new Date(NOON).toISOString(), rows: 5 }]);
    const res = await fetchPortals(setup({ ledger, personLogin: QC_NYKAA_LOGIN_TEXT.STOPPED }).deps);
    expect(res.filter((r) => r.portal === 'nykaa').map((r) => r.status)).toEqual(['already', 'login_needed']);
  });

  it('other portals have no daily login cap', async () => {
    const answers: boolean[] = [];
    const job: JobFn = async (j, onAsk) => {
      if (j.portal === 'zepto') for (let i = 0; i < 3; i++) answers.push((await onAsk({ type: 'ask', id: 9, op: 'login' })).ok);
      return clicking(() => ({}))(j, onAsk);
    };
    await fetchPortals(setup({ job }).deps);
    expect(answers).toEqual([true, true, true]);
  });

  it('a CAPTCHA / Cloudflare block: that portal is not opened again today; what was downloaded stays', async () => {
    const job: JobFn = async (j, onAsk) => {
      if (j.portal === 'blinkit') {
        await onAsk({ type: 'ask', id: 9, op: 'block', why: "the site's bot check (Cloudflare) refused the robot" });
        return j.reports.map((r) => ({ report: r.report, status: 'login_needed' as const, message: 'blocked' }));
      }
      return clicking(() => ({}))(j, onAsk);
    };
    const { deps, ledger } = setup({ job });
    await fetchPortals(deps);
    expect(ledger.logins.get(loginDayKey('blinkit', DAY))?.blocked).toMatch(/Cloudflare/);
    const again = setup({ ledger });
    const res = await fetchPortals(again.deps);
    expect(again.events).toEqual([]);
    const b = res.find((r) => r.portal === 'blinkit');
    expect(b).toMatchObject({ status: 'login_needed' });
    expect(b?.message).toMatch(/blocked today at .*Cloudflare.*not tried again before tomorrow/);
  });

  it('QC_ROBOTS_PORTALS leaves the other portals out (upload by hand)', async () => {
    const { env } = await import('../../../config/env');
    const before = env.intransit.qcRobots.portals;
    env.intransit.qcRobots.portals = ['zepto'];
    try {
      const { deps, events } = setup();
      const res = await fetchPortals(deps);
      expect(events).toEqual(['job zepto full soh:request,grn:request']);
      expect(res.find((r) => r.portal === 'blinkit')?.message).toMatch(/QC_ROBOTS_PORTALS/);
    } finally {
      env.intransit.qcRobots.portals = before;
    }
  });

  it('no login set: skipped with the setting names', async () => {
    const { deps, events } = setup({ creds: false });
    const res = await fetchPortals(deps);
    expect(events).toEqual([]);
    expect(res[0].message).toMatch(/ZEPTO_USER/);
  });
});
