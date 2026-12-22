import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { env } from '../../src/config/env';
import { repunchWorkerIdle } from '../../src/modules/d2c-repunch/engine';
import { setRepunchClient, type RepunchUc } from '../../src/modules/d2c-repunch/uc-client';
import { api, loginAs } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';
import { covers } from '../helpers/routes';

covers(['POST /d2c-repunch/rapid/preflight', 'GET /d2c-repunch/rapid/preflight/:jobId', 'POST /d2c-repunch/rapid/run']);

/*
 * Rapid repunch (2026-12-17, his Rapid tab): only the Rapid role (page + special permission) / admin / developer; one
 * required date for the whole paste; cooldown 0 | 1 | 3 | 7 where 0 drops ONLY "repunched recently" (delivered stays);
 * the cooldown is signed into the ticket; runs are kind 'rapid'.
 */

type Obj = Record<string, unknown>;
const OLD = Date.UTC(2026, 10, 1, 10, 0);
const yesterdayIst = new Date(Date.now() + 5.5 * 3_600_000 - 86_400_000).toISOString().slice(0, 19).replace('T', ' ');

const fake = (): RepunchUc & { created: Obj[] } => {
  const orders = new Map<string, Obj>([['2005', { code: '2005', displayOrderCode: '2005', channel: 'SHOPIFY', created: OLD, addresses: [], saleOrderItems: [] }]]);
  const created: Obj[] = [];
  return {
    created,
    search: async (d) => [...orders.values()].filter((o) => o.displayOrderCode === d),
    get: async (c) => orders.get(c) ?? null,
    create: async (p) => { created.push(p as Obj); return { ok: true, fail: null, parsed: null }; },
    wafWaitSeconds: () => 0,
    calls: () => 0,
  };
};

const sw = env.d2cRepunch as { createEnabled: boolean };
let uc: ReturnType<typeof fake>;
beforeEach(async () => {
  await resetDb();
  uc = fake();
  setRepunchClient(uc);
  // 2001 delivered (copy); 2005 repunched yesterday, still moving (copy) -> only the cooldown holds it.
  await insert('d2c_repunch_orders', { sale_order_code: '2001', display_order_code: '2001', channel: 'MCAFFEINE_D2C', created_at: '2026-11-01 10:00:00', rp_status: 'Delivered', rp_courier_status: 'DELIVERED', origin: 'sale_orders', source: 'pipeline' });
  await insert('d2c_repunch_orders', { sale_order_code: '2005_9', display_order_code: '2005', channel: 'MCAFFEINE_D2C', created_at: yesterdayIst, rp_status: 'In Transit', origin: 'sale_orders', source: 'pipeline' });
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
const pf = (cookie: string, body: Obj) => viaJob(() => api().post('/api/v1/d2c-repunch/rapid/preflight').set('Cookie', cookie).send(body), '/api/v1/d2c-repunch/rapid/preflight', cookie);
const go = (cookie: string, body: Obj) => api().post('/api/v1/d2c-repunch/rapid/run').set('Cookie', cookie).send(body);
const verdicts = (r: { body: { data: { results: { code: string; verdict: string }[] } } }) => Object.fromEntries(r.body.data.results.map((x) => [x.code, x.verdict]));

describe('rapid', () => {
  it('only the Rapid role / admin / developer; config tells each person', async () => {
    const plain = await loginAs('d2c-logistics');
    const r = await pf(plain.cookie, { pairs: '2005', listDate: '01-12-2026', reason: 'x', cooldownDays: 0 });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('D2C_REPUNCH_NOT_RAPID');
    expect((await go(plain.cookie, { pairs: '2005', listDate: '01-12-2026', reason: 'x', cooldownDays: 0 })).status).toBe(403);
    expect((await api().get('/api/v1/d2c-repunch/engine/config').set('Cookie', plain.cookie)).body.data.rapidAllowed).toBe(false);
    for (const role of ['d2c-logistics-rapid', 'admin', 'developer']) {
      const me = await loginAs(role);
      expect((await pf(me.cookie, { pairs: '2005', listDate: '01-12-2026', reason: 'x', cooldownDays: 3 })).status).toBe(200);
      const cfg = (await api().get('/api/v1/d2c-repunch/engine/config').set('Cookie', me.cookie)).body.data;
      expect(cfg).toMatchObject({ rapidAllowed: true, rapidCooldownChoices: [0, 1, 3, 7] });
    }
  });

  it('one date required, cooldown from the list; a line\'s own date is ignored', async () => {
    const me = await loginAs('d2c-logistics-rapid');
    const bad = await pf(me.cookie, { pairs: '2005 01-12-2026', reason: 'x', cooldownDays: 2 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['cooldownDays', 'listDate']);
    // The line says 01-01-2026 (would catch yesterday's repunch as newer); Rapid uses the shared date instead.
    const r = await pf(me.cookie, { pairs: '2005 01-01-2026', listDate: '01-12-2099', reason: 'x', cooldownDays: 0 });
    expect(verdicts(r)['2005']).toBe('WILL_PUNCH');
  });

  it('cooldown 0 drops only "repunched recently"; delivered still skipped', async () => {
    const me = await loginAs('admin');
    const three = await pf(me.cookie, { pairs: '2001\n2005', listDate: '01-11-2026', reason: 'x', cooldownDays: 3 });
    expect(verdicts(three)).toEqual({ '2001': 'SKIPPED_NEWER_EXISTS', '2005': 'SKIPPED_NEWER_EXISTS' });
    const late = { pairs: '2001\n2005', listDate: '31-12-2099', reason: 'x' };
    expect(verdicts(await pf(me.cookie, { ...late, cooldownDays: 3 }))).toEqual({ '2001': 'SKIPPED_DELIVERED', '2005': 'SKIPPED_COOLDOWN' });
    expect(verdicts(await pf(me.cookie, { ...late, cooldownDays: 0 }))).toEqual({ '2001': 'SKIPPED_DELIVERED', '2005': 'WILL_PUNCH' });
  });

  it('the ticket carries the cooldown; a matching run is kind rapid', async () => {
    const me = await loginAs('d2c-logistics-rapid');
    sw.createEnabled = true;
    const body = { pairs: '2005', listDate: '31-12-2099', reason: 'Lost' };
    const t0 = (await pf(me.cookie, { ...body, cooldownDays: 0 })).body.data.ticket as string;
    expect(t0).toBeTruthy();
    // Checked with no cooldown, run asked with 1 day (or the other way round): not the checked run.
    const mixed = await go(me.cookie, { ...body, cooldownDays: 1, ticket: t0 });
    expect(mixed.status).toBe(400);
    expect(mixed.body.error.code).toBe('D2C_REPUNCH_TICKET');
    const ok = await go(me.cookie, { ...body, cooldownDays: 0, ticket: t0 });
    expect(ok.status).toBe(202);
    await repunchWorkerIdle();
    const [run] = await rows<Obj>('SELECT kind, state, succeeded FROM d2c_repunch_runs');
    expect(run).toMatchObject({ kind: 'rapid', state: 'done', succeeded: 1 });
    expect(uc.created).toHaveLength(1);
  });
});
