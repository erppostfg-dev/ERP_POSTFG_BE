import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { env } from '../../src/config/env';
import { closeInterruptedRuns, repunchWorkerIdle } from '../../src/modules/d2c-repunch/engine';
import { setRepunchClient, type CreateResult, type RepunchUc } from '../../src/modules/d2c-repunch/uc-client';
import { api, loginAs } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { covers } from '../helpers/routes';

covers([
  'GET /d2c-repunch/engine/config', 'POST /d2c-repunch/engine/preflight', 'GET /d2c-repunch/engine/preflight/:jobId', 'POST /d2c-repunch/engine/run',
  'GET /d2c-repunch/engine/runs', 'GET /d2c-repunch/engine/runs/:runId', 'POST /d2c-repunch/engine/runs/:runId/stop',
]);

/*
 * D2C Repunch Engine (2026-12-17): access, validation, the checks in his order (night copy -> refund copy -> Uniware),
 * the create switch (OFF = 409, nothing sent), the ticket (exactly the checked list), a run end to end on a fake Uniware
 * incl. a "duplicate" verified and the next suffix taken, run list / one run / stop, restart sweep.
 */

type Obj = Record<string, unknown>;
const OLD = Date.UTC(2026, 10, 1, 10, 0);

class FakeUc implements RepunchUc {
  orders = new Map<string, Obj>(); // sale order code -> dto
  byDisplay = new Map<string, string[]>();
  created: Obj[] = [];
  createAnswers: CreateResult[] = [];
  n = 0;
  add(display: string, so: string, o: Obj = {}) {
    this.orders.set(so, { code: so, displayOrderCode: display, channel: 'SHOPIFY', created: OLD, status: 'COMPLETE', addresses: [], saleOrderItems: [], ...o });
    this.byDisplay.set(display, [...(this.byDisplay.get(display) ?? []), so]);
  }
  async search(d: string) { this.n++; return (this.byDisplay.get(d) ?? []).map((c) => this.orders.get(c) as Obj); }
  async get(c: string) { this.n++; return this.orders.get(c) ?? null; }
  async create(p: unknown) {
    this.n++;
    this.created.push(p as Obj);
    const a = this.createAnswers.shift() ?? { ok: true, fail: null, parsed: { successful: true } };
    if (a.ok) { const so = (p as { saleOrder: { code: string; displayOrderCode: string } }).saleOrder; this.add(so.displayOrderCode, so.code, { channel: 'MCAFFEINE_D2C', created: Date.now() }); }
    return a;
  }
  wafWaitSeconds() { return 0; }
  calls() { return this.n; }
}

let uc: FakeUc;
const sw = env.d2cRepunch as { createEnabled: boolean };
const PASTE = '2001 15-12-2026\n2002 15-12-2026\n2003 15-12-2026\n2004 15-12-2026';

beforeEach(async () => {
  await resetDb();
  uc = new FakeUc();
  setRepunchClient(uc);
  sw.createEnabled = false;
  // 2001: delivered repunch in the night copy (settled locally); 2002: refunded; 2003: punchable; 2004: not in Uniware.
  await insert('d2c_repunch_orders', { sale_order_code: '2001', display_order_code: '2001', channel: 'MCAFFEINE_D2C', created_at: '2026-11-01 10:00:00', rp_status: 'Delivered', rp_courier_status: 'DELIVERED', rp_courier_group: 'Delhivery', origin: 'sale_orders', source: 'pipeline' });
  await insert('d2c_repunch_refunds', { lookup_key: '2002', platform_order_number: '2002', status: 'Completed', amount: 500 });
  uc.add('2002', '2002');
  uc.add('2003', '2003');
});
afterEach(() => { setRepunchClient(null); sw.createEnabled = false; });
afterAll(closeDb);


/** 2026-12-22: Run checks is a long job (202 + jobId); wait for it and answer like the old call (200 + the result). */
const viaJob = async (start: () => Promise<{ status: number; body: Response['body'] }>, base: string, cookie: string): Promise<{ status: number; body: Response['body'] }> => {
  const r = await start();
  if (r.status !== 202) return r;
  for (let i = 0; i < 200; i++) {
    const j = await api().get(`${base}/${r.body.data.jobId}`).set('Cookie', cookie);
    if (j.status !== 200) return j;
    if (j.body.data.status === 'done') return { status: 200, body: { data: j.body.data.result } };
    if (j.body.data.status === 'failed') return { status: 500, body: { error: j.body.data.error } };
    await new Promise((ok) => setTimeout(ok, 20));
  }
  throw new Error('check job did not finish');
};
const preflight = (cookie: string, body: Obj) => viaJob(() => api().post('/api/v1/d2c-repunch/engine/preflight').set('Cookie', cookie).send(body), '/api/v1/d2c-repunch/engine/preflight', cookie);
const run = (cookie: string, body: Obj) => api().post('/api/v1/d2c-repunch/engine/run').set('Cookie', cookie).send(body);

describe('access + config', () => {
  it('D2C Logistics / admin / developer in; others out; config says the switch is off', async () => {
    for (const role of ['d2c-logistics', 'admin', 'developer']) {
      const me = await loginAs(role);
      const r = await api().get('/api/v1/d2c-repunch/engine/config').set('Cookie', me.cookie);
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ createEnabled: false, uniwareLoginSet: true, cooldownDays: 3, maxSuffix: 2, maxCodes: 500 });
    }
    for (const role of ['operations-manager', 'viewer']) {
      const me = await loginAs(role);
      expect((await api().get('/api/v1/d2c-repunch/engine/config').set('Cookie', me.cookie)).status).toBe(403);
      expect((await preflight(me.cookie, { pairs: PASTE, reason: 'x' })).status).toBe(403);
      expect((await api().get('/api/v1/d2c-repunch/engine/runs').set('Cookie', me.cookie)).status).toBe(403);
    }
  });
});

describe('preflight', () => {
  it('runs as a long job: 202 + jobId at once, progress up to the total, only its starter reads it', async () => {
    const me = await loginAs('d2c-logistics');
    const other = await loginAs('admin');
    const start = await api().post('/api/v1/d2c-repunch/engine/preflight').set('Cookie', me.cookie).send({ pairs: PASTE, reason: 'Intransit_delay' });
    expect(start.status).toBe(202);
    expect(start.body.data).toMatchObject({ status: 'running', done: 0, result: null });
    const url = `/api/v1/d2c-repunch/engine/preflight/${start.body.data.jobId}`;
    expect((await api().get(url).set('Cookie', other.cookie)).body.error.code).toBe('LONG_JOB_NOT_FOUND');
    expect((await api().get('/api/v1/d2c-repunch/engine/preflight/nope').set('Cookie', me.cookie)).status).toBe(404);
    let j = (await api().get(url).set('Cookie', me.cookie)).body.data;
    for (let i = 0; i < 200 && j.status === 'running'; i++) { await new Promise((ok) => setTimeout(ok, 20)); j = (await api().get(url).set('Cookie', me.cookie)).body.data; }
    expect(j.status).toBe('done');
    expect(j.done).toBe(j.total);
    expect(j.result.results.length).toBe(j.total);
  });

  it('checks in order: copy, refund copy, Uniware; ticket only for the punchable codes; nothing written', async () => {
    const me = await loginAs('d2c-logistics');
    const r = await preflight(me.cookie, { pairs: PASTE, reason: 'Intransit_delay' });
    expect(r.status).toBe(200);
    const by = Object.fromEntries((r.body.data.results as { code: string; verdict: string; nextSoCode?: string; settledLocally: boolean }[]).map((x) => [x.code, x]));
    expect(by['2001']).toMatchObject({ verdict: 'SKIPPED_DELIVERED', settledLocally: true });
    expect(by['2002']).toMatchObject({ verdict: 'SKIPPED_REFUNDED' });
    expect(by['2003']).toMatchObject({ verdict: 'WILL_PUNCH', nextSoCode: '2003_1', channelTo: 'MCAFFEINE_D2C' });
    expect(by['2004']).toMatchObject({ verdict: 'SKIPPED_NO_ORDER' });
    expect(r.body.data.eligible).toEqual(['2003']);
    expect(typeof r.body.data.ticket).toBe('string');
    expect(uc.created).toHaveLength(0);
    expect(await count('d2c_repunch_runs')).toBe(0);
  });

  it('validation: reason, codes, a date for every code, a readable shared date; no login = 503', async () => {
    const me = await loginAs('admin');
    const a = await preflight(me.cookie, { pairs: '2003', reason: '' });
    expect(a.status).toBe(400);
    expect(a.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['listDate', 'reason']);
    expect((await preflight(me.cookie, { pairs: '2003', listDate: '31-02-2026', reason: 'x' })).body.error.details[0].field).toBe('listDate');
    expect((await preflight(me.cookie, { pairs: '', reason: 'x' })).body.error.details[0].field).toBe('pairs');
    expect((await preflight(me.cookie, { pairs: '2003', listDate: '15-12-2026', reason: 'x' })).status).toBe(200);
    setRepunchClient(null);
    expect((await preflight(me.cookie, { pairs: '2003 15-12-2026', reason: 'x' })).status).toBe(503);
  });
});

describe('run', () => {
  it('switch OFF = 409 and nothing sent; ON needs the exact ticket; run creates, logs and counts', async () => {
    const me = await loginAs('d2c-logistics');
    const pf = (await preflight(me.cookie, { pairs: PASTE, reason: 'Intransit_delay' })).body.data;
    const off = await run(me.cookie, { pairs: '2003 15-12-2026', reason: 'Intransit_delay', ticket: pf.ticket });
    expect(off.status).toBe(409);
    expect(off.body.error.code).toBe('D2C_REPUNCH_CREATE_OFF');
    expect(uc.created).toHaveLength(0);

    sw.createEnabled = true;
    const wrong = await run(me.cookie, { pairs: '2003 15-12-2026\n2004 15-12-2026', reason: 'Intransit_delay', ticket: pf.ticket });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('D2C_REPUNCH_TICKET');
    const other = await loginAs('d2c-logistics');
    expect((await run(other.cookie, { pairs: '2003 15-12-2026', reason: 'Intransit_delay', ticket: pf.ticket })).status).toBe(400);

    const ok = await run(me.cookie, { pairs: '2003 15-12-2026', reason: 'Intransit_delay', ticket: pf.ticket });
    expect(ok.status).toBe(202);
    await repunchWorkerIdle();
    expect(uc.created).toHaveLength(1);
    expect((uc.created[0] as { saleOrder: Obj }).saleOrder).toMatchObject({ code: '2003_1', displayOrderCode: '2003', channel: 'MCAFFEINE_D2C' });
    const [r] = await rows<Obj>('SELECT * FROM d2c_repunch_runs');
    expect(r).toMatchObject({ run_id: ok.body.data.runId, state: 'done', total: 1, done: 1, succeeded: 1, origin: 'postfg' });
    const [l] = await rows<Obj>('SELECT * FROM d2c_repunch_log');
    expect(l).toMatchObject({ display_order_code: '2003', outcome: 'SUCCESS', new_so_code: '2003_1', suffix: 1, reason: 'Intransit_delay', origin: 'postfg' });

    const list = await api().get('/api/v1/d2c-repunch/engine/runs').set('Cookie', me.cookie);
    expect(list.body.data[0].run_id).toBe(ok.body.data.runId);
    const one = await api().get(`/api/v1/d2c-repunch/engine/runs/${ok.body.data.runId}`).set('Cookie', me.cookie);
    expect(one.body.data.attempts[0]).toMatchObject({ outcome: 'SUCCESS' });
    expect(one.body.data.codes).toEqual(['2003']);
    expect((await api().post(`/api/v1/d2c-repunch/engine/runs/${ok.body.data.runId}/stop`).set('Cookie', me.cookie)).status).toBe(200);
    expect((await api().get('/api/v1/d2c-repunch/engine/runs/NOPE').set('Cookie', me.cookie)).status).toBe(404);
    expect((await api().post('/api/v1/d2c-repunch/engine/runs/NOPE/stop').set('Cookie', me.cookie)).status).toBe(404);
  });

  it('a "duplicate" answer is verified with get; not there = next suffix; a re-check skips it (newer order, or cooldown from our log)', async () => {
    const me = await loginAs('admin');
    sw.createEnabled = true;
    uc.createAnswers.push({ ok: false, fail: '{"errors":[{"code":"DUPLICATE_SALE_ORDER"}]}', parsed: null });
    const pf = (await preflight(me.cookie, { pairs: '2003 15-12-2026', reason: 'NDR' })).body.data;
    await run(me.cookie, { pairs: '2003 15-12-2026', reason: 'NDR', ticket: pf.ticket });
    await repunchWorkerIdle();
    expect(uc.created.map((p) => (p as { saleOrder: { code: string } }).saleOrder.code)).toEqual(['2003_1', '2003_2']);
    // Same list date: the new 2003_2 is newer than the list (his order of checks: newer-order before cooldown).
    const again = (await preflight(me.cookie, { pairs: '2003 15-12-2026', reason: 'NDR' })).body.data;
    expect(again.results[0]).toMatchObject({ verdict: 'SKIPPED_NEWER_EXISTS' });
    expect(String(again.results[0].detail)).toContain('2003_2');
    // A later list date: no newer order, but our own log knows the create from minutes ago -> cooldown.
    const later = (await preflight(me.cookie, { pairs: '2003 31-12-2099', reason: 'NDR' })).body.data;
    expect(later.results[0].verdict).toBe('SKIPPED_COOLDOWN');
  });

  it('restart sweep closes our queued / running runs, never the console rows', async () => {
    await insert('d2c_repunch_runs', { run_id: 'a', requested_by: 'x', started_at: '2026-12-17 10:00:00', state: 'running', origin: 'postfg' });
    await insert('d2c_repunch_runs', { run_id: 'b', requested_by: 'x', started_at: '2026-12-17 10:00:00', state: 'running', origin: 'console' });
    expect(await closeInterruptedRuns()).toBe(1);
    const by = Object.fromEntries((await rows<{ run_id: string; state: string }>('SELECT run_id, state FROM d2c_repunch_runs')).map((r) => [r.run_id, r.state]));
    expect(by).toEqual({ a: 'error', b: 'running' });
  });
});
