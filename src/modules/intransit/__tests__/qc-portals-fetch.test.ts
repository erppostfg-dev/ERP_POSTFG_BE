import { describe, expect, it } from 'vitest';
import { ERROR_CODES, type QcPortal } from '../../../constants';
import { appError } from '../../../utils/AppError';
import { FetchDeps, fetchPortals, Ledger, OnPortalAsk } from '../qc/portals/fetch';
import { LedgerEntry, ledgerKey } from '../qc/portals/ledger';
import type { PortalJob, PortalJobOutcome, PortalJobResult } from '../qc/portals/types';

// The main-process side of the portal step, with a fake ledger, fake worker jobs and a fake intake (nothing real is opened).

const DAY = '2026-12-03';
const NOON = Date.parse(`${DAY}T12:00:00+05:30`);

const memLedger = (rows: LedgerEntry[] = []): Ledger & { rows: Map<string, LedgerEntry> } => {
  const m = new Map(rows.map((e) => [ledgerKey(e.portal, e.report, e.day), e]));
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

const setup = (o: { job?: JobFn; ledger?: ReturnType<typeof memLedger>; refused?: string | null; intakeOk?: boolean; creds?: boolean; now?: number } = {}) => {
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
  };
  return { deps, events, ledger };
};

describe('fetchPortals (the B2B build\'s portal step, 2026-12-03)', () => {
  it('robots not allowed here: every report skipped, no job', async () => {
    const { deps, events } = setup({ refused: 'this is not the live database (mcaff_postfg_dev)' });
    const res = await fetchPortals(deps);
    expect(events).toEqual([]);
    expect(res.map((r) => r.status)).toEqual(['skipped', 'skipped', 'skipped', 'skipped']);
  });

  it('a first build: one job per portal, every report claimed once, fetched, taken in, the ledger finished', async () => {
    const { deps, events, ledger } = setup();
    const res = await fetchPortals(deps);
    expect(events).toEqual(['job zepto full soh:request,grn:request', 'job purplle full grn:request', 'job instamart full soh:request']);
    expect(res.map((r) => `${r.file} ${r.status} ${r.rows}`)).toEqual(['Zepto_SOH.csv fetched 30', 'Zepto_GRN.csv fetched 12', 'Purplle_GRN.csv fetched 12', 'Instamart_SOH.csv fetched 30']);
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
      'sleep 300000',
      'job zepto collect soh:collect,grn:collect',
    ]);
    expect(round).toBe(4);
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
    expect(res.map((r) => r.status)).toEqual(['skipped', 'skipped', 'failed', 'failed']);
  });

  it('no login set: skipped with the setting names', async () => {
    const { deps, events } = setup({ creds: false });
    const res = await fetchPortals(deps);
    expect(events).toEqual([]);
    expect(res[0].message).toMatch(/ZEPTO_USER/);
  });
});
