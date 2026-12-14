import { beforeEach, describe, expect, it, vi } from 'vitest';

/** app_state in memory: readHandIndex / saveHandIndex only (the index rows). */
const store = new Map<string, unknown>();
const query = vi.fn((sql: string, args: unknown[]) => {
  if (sql.trim().startsWith('SELECT value')) return Promise.resolve(store.has(args[0] as string) ? [{ value: store.get(args[0] as string) }] : []);
  if (sql.trim().startsWith('INSERT INTO')) {
    store.set(args[0] as string, JSON.parse(args[1] as string));
    return Promise.resolve([]);
  }
  return Promise.reject(new Error(`unexpected query ${sql}`));
});
vi.mock('../../../config/data-source', () => ({ AppDataSource: { query: (s: string, a: unknown[]) => query(s, a), manager: { query: (s: string, a: unknown[]) => query(s, a) } } }));

import { D2C_HAND_PO } from '../../../constants';
import {
  HandIndex, handPoDecisions, HandPo, HandPoLookup, HandTransfer, matchingPos, mergePos, readHandIndex, refreshHandIndex,
} from '../hand-po';
import { facilityOrder } from '../hand-po-step';
import { inwardCodesAreOurs } from '../sync-plan';
import { UniwarePoster } from '../uniware-transfers';

/*
 * Inward POs made by hand in Uniware (user, 2026-12-11): found by Reference ID / invoice number / SO code at the
 * receiving facility -> linked; for a transfer of 2+ packages -> all held; only cancelled ones -> held.
 */

const NOW = new Date('2026-12-11T10:00:00Z');
const hp = (code: string, refs: string[], status = 'APPROVED', created = '2026-12-05T00:00:00Z'): HandPo => ({
  code, status, refs: refs.map((r) => r.toLowerCase()), created, checkedAt: NOW.toISOString(),
});
const inv = (id: string, no: string | null, o: { state?: string | null; pkg?: string | null; code?: string | null } = {}) => ({
  id, nos: [no, null], packageStatus: o.pkg ?? 'DISPATCHED', inwardPoState: o.state ?? null, inwardPoCode: o.code ?? null,
});
const transfer = (invoices: HandTransfer['invoices'], reference = 'MUM_WAREHOUSE2|01Dec2026|Int1', soCode = 'erp_it_20261201046'): HandTransfer => ({ reference, soCode, invoices });

describe('handPoDecisions', () => {
  it('real case IT-2627-12-046: HLPL/2627/6460 (COMPLETE) names the Reference ID, one package -> linked', () => {
    const t = transfer([inv('1', null)]);
    const d = handPoDecisions(t, [hp('HLPL/2627/6460', ['MUM_WAREHOUSE2|01Dec2026|Int1', 'HYP/2627/12/0001'], 'COMPLETE')], new Set());
    expect(d.get('1')).toEqual({ kind: 'link', code: 'HLPL/2627/6460', status: 'COMPLETE', by: 'reference' });
  });

  it('real case IT-2627-12-049: MGGN1/2627/API/0142 names the invoice but is CANCELLED -> held, check first', () => {
    const t = transfer([inv('9', 'KW/SI/270102')], 'GGN_WAREHOUSE|01Dec2026|4', 'erp_it_20261201049');
    const d = handPoDecisions(t, [hp('MGGN1/2627/API/0142', ['KW/SI/270102', 'GGN_WAREHOUSE|01Dec2026|4'], 'CANCELLED')], new Set());
    expect(d.get('9')).toMatchObject({ kind: 'block', codes: ['MGGN1/2627/API/0142'], reason: expect.stringContaining('was cancelled in Uniware: check before making a new one') });
  });

  it('a PO naming one invoice number is linked to that invoice only', () => {
    const t = transfer([inv('1', 'SI/1'), inv('2', 'SI/2')]);
    const d = handPoDecisions(t, [hp('P-1', ['si/2', 'MUM_WAREHOUSE2|01Dec2026|Int1'])], new Set());
    expect(d.get('2')).toMatchObject({ kind: 'link', code: 'P-1', by: 'invoice' });
    expect(d.has('1')).toBe(false);
  });

  it('2+ packages and a PO naming only the transfer: every waiting package held, the PO named (user: block all)', () => {
    const t = transfer([inv('1', 'SI/1'), inv('2', 'SI/2')]);
    const d = handPoDecisions(t, [hp('P-1', ['MUM_WAREHOUSE2|01Dec2026|Int1'])], new Set());
    for (const id of ['1', '2']) expect(d.get(id)).toMatchObject({ kind: 'block', codes: ['P-1'], reason: expect.stringContaining('check which package it covers') });
  });

  it('one package waiting but another already has an inward PO: still 2 packages -> held, not linked', () => {
    const t = transfer([inv('1', 'SI/1', { state: 'created', code: 'erp_it_20261201046-1' }), inv('2', 'SI/2')]);
    const d = handPoDecisions(t, [hp('P-1', ['erp_it_20261201046'])], new Set());
    expect(d.get('2')).toMatchObject({ kind: 'block' });
    expect(d.has('1')).toBe(false);
  });

  it('a cancelled package does not count; a failed request still waits', () => {
    const t = transfer([inv('1', 'SI/1', { pkg: 'CANCELLED' }), inv('2', 'SI/2', { state: 'failed' })]);
    expect(handPoDecisions(t, [hp('P-1', ['mum_warehouse2|01dec2026|int1 '.trim()])], new Set()).get('2')).toMatchObject({ kind: 'link', code: 'P-1' });
  });

  it('two live POs for one invoice: held, type the right one', () => {
    const t = transfer([inv('1', 'SI/1')]);
    const d = handPoDecisions(t, [hp('P-1', ['SI/1']), hp('P-2', ['SI/1'])], new Set());
    expect(d.get('1')).toMatchObject({ kind: 'block', codes: ['P-1', 'P-2'] });
  });

  it("the tool's own POs and codes already on an invoice are never matched", () => {
    const t = transfer([inv('1', 'SI/1')]);
    expect(handPoDecisions(t, [hp('erp_it_20261201046-1', ['SI/1'])], new Set()).size).toBe(0);
    expect(handPoDecisions(t, [hp('P-1', ['SI/1'])], new Set(['p-1'])).size).toBe(0);
  });

  it('a live PO wins over a cancelled one (a new one made by hand after the cancel)', () => {
    const t = transfer([inv('1', 'SI/1')]);
    const d = handPoDecisions(t, [hp('P-OLD', ['SI/1'], 'CANCELLED'), hp('P-NEW', ['SI/1'])], new Set());
    expect(d.get('1')).toMatchObject({ kind: 'link', code: 'P-NEW' });
  });

  it('nothing waiting / nothing matching -> no decision (Create allowed)', () => {
    expect(handPoDecisions(transfer([inv('1', 'SI/1', { state: 'created', code: 'X' })]), [hp('P-1', ['SI/1'])], new Set()).size).toBe(0);
    expect(handPoDecisions(transfer([inv('1', 'SI/1')]), [hp('P-1', ['other'])], new Set()).size).toBe(0);
    expect(matchingPos(transfer([inv('1', 'SI/1')]), [hp('P-1', ['other'])])).toEqual([]);
  });
});

describe('inwardCodesAreOurs with codes on the invoices', () => {
  it('a code linked to an invoice (made by hand) keeps the header joined by the tool', () => {
    expect(inwardCodesAreOurs('erp_it_1-1, HLPL/2627/6460')).toBe(false);
    expect(inwardCodesAreOurs('erp_it_1-1, HLPL/2627/6460', ['erp_it_1-1', 'hlpl/2627/6460'])).toBe(true);
    expect(inwardCodesAreOurs('TYPED-BY-HAND', ['erp_it_1-1'])).toBe(false);
  });
});

describe('mergePos', () => {
  it('upserts by code and drops POs older than the look-back', () => {
    const old = hp('OLD', ['x'], 'APPROVED', '2026-10-01T00:00:00Z');
    const out = mergePos([old, hp('A', ['x'])], [hp('A', ['x'], 'CANCELLED'), hp('B', ['y'])], NOW);
    expect(out.map((p) => [p.code, p.status])).toEqual([['A', 'CANCELLED'], ['B', 'APPROVED']]);
  });
});

// ---- index refresh + Create lookup (fake Uniware) --------------------------------------------------------------------

const day = (d: number) => new Date(NOW.getTime() - d * 864e5).getTime();
type Po = { code: string; created: number; refs: string[]; status?: string };
const fakeUniware = (pos: Po[]) => {
  const calls: string[] = [];
  const api: UniwarePoster = {
    post: <T>(path: string, body: Record<string, unknown>) => {
      if (path === D2C_HAND_PO.LIST) {
        calls.push('list');
        return Promise.resolve({ successful: true, purchaseOrderCodes: pos.map((p) => p.code) } as T);
      }
      const p = pos.find((x) => x.code === body.purchaseOrderCode);
      calls.push(String(body.purchaseOrderCode));
      if (!p) return Promise.reject(new Error(`x refused: ${JSON.stringify([{ code: 80060, message: 'INVALID_PURCHASE_ORDER_CODE' }])}`));
      return Promise.resolve({
        successful: true, code: p.code, statusCode: p.status ?? 'APPROVED', type: 'MANUAL', created: p.created,
        customFieldValues: p.refs.map((v, i) => ({ fieldName: i ? 'ReferenceOrder' : 'ReferenceNo', fieldValue: v })), purchaseOrderItems: [],
      } as T);
    },
  };
  return { api, calls };
};
const noPause = () => Promise.resolve();
const F = 'MUM_WAREHOUSE2';

describe('refreshHandIndex (sync, one facility)', () => {
  beforeEach(() => store.clear());

  it('first fill: newest back to the look-back day; own codes skipped without a read; then only new codes', async () => {
    const pos: Po[] = [
      { code: 'OLD-1', created: day(60), refs: ['a'] }, { code: 'OLD-2', created: day(40), refs: ['b'] },
      { code: 'NEW-1', created: day(20), refs: ['ref|1'] }, { code: 'erp_it_20261201001-1', created: day(5), refs: ['erp_it_20261201001'] },
      { code: 'NEW-2', created: day(2), refs: [] }, { code: 'NEW-3', created: day(1), refs: ['SI/9'] },
    ];
    const u = fakeUniware(pos);
    const budget = { left: 100, read: 0 };
    const idx = await refreshHandIndex(u.api, F, budget, NOW, noPause);
    expect(u.calls).toEqual(['list', 'NEW-3', 'NEW-2', 'NEW-1', 'OLD-2']);
    expect(idx).toMatchObject({ newest: 'NEW-3', done: true });
    expect(idx.pos.map((p) => p.code)).toEqual(['NEW-3', 'NEW-1']);
    pos.push({ code: 'NEW-4', created: NOW.getTime(), refs: ['SI/10'] });
    u.calls.length = 0;
    const again = await refreshHandIndex(u.api, F, budget, NOW, noPause);
    expect(u.calls).toEqual(['list', 'NEW-4']);
    expect(again.pos.map((p) => p.code)).toEqual(['NEW-3', 'NEW-1', 'NEW-4']);
    expect((await readHandIndex(F))?.newest).toBe('NEW-4');
  });

  it('a small budget: progress saved, the next run carries on back', async () => {
    const pos: Po[] = [1, 2, 3, 4].map((n) => ({ code: `P-${n}`, created: day(10 - n), refs: [`r${n}`] }));
    const u = fakeUniware(pos);
    const first = await refreshHandIndex(u.api, F, { left: 2, read: 0 }, NOW, noPause);
    expect(first).toMatchObject({ newest: 'P-4', oldest: 'P-3', done: false });
    const second = await refreshHandIndex(u.api, F, { left: 5, read: 0 }, NOW, noPause);
    expect(second).toMatchObject({ oldest: 'P-1', done: true });
    expect(second.pos.map((p) => p.code).sort()).toEqual(['P-1', 'P-2', 'P-3', 'P-4']);
  });
});

describe('HandPoLookup (Create)', () => {
  beforeEach(() => store.clear());

  it('a facility with no PO at all needs no index', async () => {
    expect(await new HandPoLookup(fakeUniware([]).api).posFor(F)).toEqual({ pos: [] });
  });

  it('no index yet / not back to the look-back day: waits for the sync', async () => {
    const u = fakeUniware([{ code: 'P-1', created: day(1), refs: ['x'] }]);
    expect(await new HandPoLookup(u.api).posFor(F)).toEqual({ skip: expect.stringContaining('wait for the next sync') });
    store.set(`d2c:hand-po:${F}`, { newest: 'P-1', oldest: null, done: false, pos: [], at: null } satisfies HandIndex);
    expect(await new HandPoLookup(u.api).posFor(F)).toEqual({ skip: expect.stringContaining('not yet checked') });
  });

  it('index + the POs made since the sync (read live), listed once per facility', async () => {
    const pos: Po[] = [{ code: 'P-1', created: day(3), refs: ['x'] }, { code: 'P-2', created: day(0), refs: ['SI/1'] }];
    const u = fakeUniware(pos);
    store.set(`d2c:hand-po:${F}`, { newest: 'P-1', oldest: 'P-1', done: true, pos: [hp('P-1', ['x'])], at: null } satisfies HandIndex);
    const look = new HandPoLookup(u.api);
    const r = await look.posFor(F);
    await look.posFor(F);
    expect('pos' in r && r.pos.map((p) => p.code)).toEqual(['P-1', 'P-2']);
    expect(u.calls).toEqual(['list', 'P-2']);
  });

  it(`more than ${D2C_HAND_PO.TAIL_MAX} new POs since the sync: waits for the sync`, async () => {
    const pos: Po[] = Array.from({ length: D2C_HAND_PO.TAIL_MAX + 2 }, (_, n) => ({ code: `P-${n}`, created: day(0), refs: ['x'] }));
    store.set(`d2c:hand-po:${F}`, { newest: 'P-0', oldest: 'P-0', done: true, pos: [], at: null } satisfies HandIndex);
    expect(await new HandPoLookup(fakeUniware(pos).api).posFor(F)).toEqual({ skip: expect.stringContaining('new POs at MUM_WAREHOUSE2 since the last sync') });
  });

  it('fresh(): matched POs read again (a PO cancelled since the sync is seen as cancelled)', async () => {
    const u = fakeUniware([{ code: 'P-1', created: day(1), refs: ['SI/1'], status: 'CANCELLED' }]);
    const r = await new HandPoLookup(u.api).fresh(F, [hp('P-1', ['SI/1'], 'APPROVED')]);
    expect('pos' in r && r.pos.map((p) => p.status)).toEqual(['CANCELLED']);
  });
});

describe('facilities the sync refreshes (2026-12-14)', () => {
  it('waiting ones first, then the ones watched for two live POs, no repeats', () => {
    expect(facilityOrder(['A', 'B'], ['B', 'C', 'A', 'D'])).toEqual(['A', 'B', 'C', 'D']);
    expect(facilityOrder([], ['C'])).toEqual(['C']);
    expect(facilityOrder(['A'], [])).toEqual(['A']);
  });
});
