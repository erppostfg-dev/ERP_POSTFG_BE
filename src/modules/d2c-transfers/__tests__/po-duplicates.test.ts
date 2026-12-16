import { describe, expect, it } from 'vitest';
import { D2C_HAND_PO } from '../../../constants';
import { HandPo } from '../hand-po';
import {
  DupCase, DupCheck, DupDbFact, DupInvoice, DupRecord, DupTransfer, dupCheckOf, dupKey, duplicatesOf, isConfirmedOpen, mailPlan, mergeCases, recheckDue, sameReferences,
} from '../po-duplicates';
import { PoDetail } from '../uniware-transfers';

/*
 * Two live inward POs for one package (user, 2026-12-14; rule 2026-12-16: ONLY when ReferenceNo AND ReferenceOrder are
 * the same on both POs as read fresh from Uniware), pure rules: candidates from the index, the fresh-read verdict, how
 * the record of cases changes, what is shown and mailed.
 */

const NOW = new Date('2026-12-16T10:00:00Z');
const hp = (code: string, refs: string[], status = 'APPROVED'): HandPo => ({ code, status, refs: refs.map((r) => r.toLowerCase()), created: '2026-12-10T00:00:00Z', checkedAt: NOW.toISOString() });
const inv = (id: string, no: string, o: Partial<DupInvoice> = {}): DupInvoice => ({
  id, nos: [no, no], packageStatus: 'DISPATCHED', inwardPoState: 'created', inwardPoCode: `erp_it_20261201001-${id}`, packageCode: `SP/${id}`, receiving: 'RECV',
  inwardPoStatus: 'APPROVED', requestedAt: '2026-12-12T00:00:00.000Z', invoiceNo: no, ...o,
});
const tr = (invoices: DupInvoice[]): DupTransfer => ({ uid: '7', transferCode: 'IT-1', reference: 'REF/1', soCode: 'erp_it_20261201001', invoices });
const po = (code: string, refNo: string | null, refOrder: string | null, status = 'APPROVED'): PoDetail => ({
  code, status, vendorCode: null, items: [],
  fields: { ...(refNo !== null ? { ReferenceNo: refNo } : {}), ...(refOrder !== null ? { ReferenceOrder: refOrder } : {}) },
});

describe('duplicatesOf (pre-filter from the index)', () => {
  it('hand PO refs hold the Reference ID AND the invoice number -> one candidate', () => {
    const r = duplicatesOf(tr([inv('1', 'SI/1')]), [hp('PO-H1', ['SI/1', 'REF/1'])], new Set());
    expect(r).toEqual([expect.objectContaining({ key: dupKey('erp_it_20261201001-1', 'PO-H1'), invoiceId: '1', ownCode: 'erp_it_20261201001-1', handCode: 'PO-H1', by: 'references', ambiguous: false })]);
  });
  it('Reference ID + SO code (same city) -> a candidate per own package', () => {
    const r = duplicatesOf(tr([inv('1', 'SI/1'), inv('2', 'SI/2')]), [hp('PO-H1', ['erp_it_20261201001', 'REF/1'])], new Set());
    expect(r.map((f) => f.invoiceId)).toEqual(['1', '2']);
  });
  it('none: invoice number only / Reference ID only / no Reference ID on the transfer', () => {
    expect(duplicatesOf(tr([inv('1', 'SI/1')]), [hp('PO-H1', ['SI/1'])], new Set())).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1')]), [hp('PO-H1', ['REF/1'])], new Set())).toEqual([]);
    expect(duplicatesOf({ ...tr([inv('1', 'SI/1')]), reference: null }, [hp('PO-H1', ['SI/1'])], new Set())).toEqual([]);
  });
  it('none: hand PO cancelled / already on an invoice; own PO cancelled / typed by hand / package cancelled', () => {
    const p = (s = 'APPROVED') => [hp('PO-H1', ['SI/1', 'REF/1'], s)];
    expect(duplicatesOf(tr([inv('1', 'SI/1')]), p('CANCELLED'), new Set())).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1')]), p(), new Set(['po-h1']))).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1', { inwardPoStatus: 'CANCELLED' })]), p(), new Set())).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1', { requestedAt: null })]), p(), new Set())).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1', { inwardPoCode: 'TYPED/1' })]), p(), new Set())).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1', { packageStatus: 'CANCELLED' })]), p(), new Set())).toEqual([]);
  });
  it('a PO naming a waiting package\'s invoice is the hand-made PO step\'s: no candidate', () => {
    const t = tr([inv('1', 'SI/1'), inv('2', 'SI/2', { inwardPoState: null, inwardPoCode: null, requestedAt: null })]);
    expect(duplicatesOf(t, [hp('PO-H2', ['SI/2', 'REF/1'])], new Set())).toEqual([]);
  });
});

describe('sameReferences / dupCheckOf (the fresh read)', () => {
  const c = { ownCode: 'erp_it_1-1', handCode: 'PO-H1' };
  it('both fields equal (trimmed, any case) -> a case', () => {
    expect(sameReferences({ ReferenceNo: ' SI/1 ', ReferenceOrder: 'REF/1' }, { referenceno: 'si/1', ReferenceOrder: ' ref/1' })).toBe(true);
    expect(dupCheckOf(c, po('erp_it_1-1', 'SI/1', 'REF/1'), po('PO-H1', 'si/1', 'ref/1'))).toEqual({ dead: null, handStatus: 'APPROVED' });
  });
  it('ReferenceNo differs -> none (the prod pair erp_it_20261117053-1 / HAHMD/2627/API/0035)', () => {
    expect(dupCheckOf(c, po('erp_it_1-1', 'SI/1', 'REF/1'), po('PO-H1', 'SI/2', 'REF/1')).dead).toMatch(/^references differ/);
  });
  it('ReferenceOrder differs -> none', () => {
    expect(dupCheckOf(c, po('erp_it_1-1', 'SI/1', 'REF/1'), po('PO-H1', 'SI/1', 'REF/2')).dead).toMatch(/^references differ/);
  });
  it('a blank or missing field on either side -> none (even both blank)', () => {
    expect(dupCheckOf(c, po('erp_it_1-1', 'SI/1', ''), po('PO-H1', 'SI/1', '')).dead).toMatch(/^references differ/);
    expect(dupCheckOf(c, po('erp_it_1-1', 'SI/1', 'REF/1'), po('PO-H1', 'SI/1', null)).dead).toMatch(/^references differ/);
    expect(dupCheckOf(c, po('erp_it_1-1', null, 'REF/1'), po('PO-H1', 'SI/1', 'REF/1')).dead).toMatch(/^references differ/);
  });
  it('cancelled / not found on either side -> none', () => {
    expect(dupCheckOf(c, po('erp_it_1-1', 'SI/1', 'REF/1', 'CANCELLED'), po('PO-H1', 'SI/1', 'REF/1')).dead).toBe('erp_it_1-1 cancelled in Uniware');
    expect(dupCheckOf(c, po('erp_it_1-1', 'SI/1', 'REF/1'), po('PO-H1', 'SI/1', 'REF/1', 'CANCELLED')).dead).toBe('PO-H1 cancelled in Uniware');
    expect(dupCheckOf(c, null, po('PO-H1', 'SI/1', 'REF/1')).dead).toBe('erp_it_1-1 not found in Uniware');
    expect(dupCheckOf(c, po('erp_it_1-1', 'SI/1', 'REF/1'), null).dead).toBe('PO-H1 not found in Uniware');
  });
});

const find = (id: string, o: Partial<DupCase> = {}) => {
  const ownCode = `erp_it_20261201001-${id}`;
  return {
    key: dupKey(ownCode, `PO-H${id}`), invoiceId: id, uid: '7', transferCode: 'IT-1', invoiceNo: `SI/${id}`, packageCode: `SP/${id}`, receiving: 'RECV',
    ownCode, handCode: `PO-H${id}`, handStatus: 'APPROVED', by: 'references' as const, ambiguous: false, ...o,
  };
};
const openCase = (id: string, o: Partial<DupCase> = {}): DupCase => ({
  ...find(id), firstSeenAt: '2026-12-13T00:00:00.000Z', checkedAt: '2026-12-16T09:00:00.000Z', mailedAt: null, resolvedAt: null, resolvedHow: null,
  refsCheckedAt: '2026-12-16T09:00:00.000Z', ...o,
});
/** A case stored under the old rule (no refsCheckedAt; maybe by reference / ambiguous). */
const legacyCase = (id: string, o: Partial<DupCase> = {}): DupCase => {
  const c = openCase(id, { by: 'reference', ambiguous: true, ...o });
  delete c.refsCheckedAt;
  return c;
};
const fact = (id: string, o: Partial<DupDbFact> = {}): [string, DupDbFact] => [id, { code: `erp_it_20261201001-${id}`, state: 'created', packageStatus: 'DISPATCHED', ...o }];
const alive: DupCheck = { dead: null, handStatus: 'APPROVED' };
const differ: DupCheck = { dead: 'references differ (x)', handStatus: 'APPROVED' };

describe('mergeCases', () => {
  const empty: DupRecord = { cases: {}, backlogMailedAt: null };
  it('a new key only once both POs were read fresh and match; a stale index match (fresh read differs) is no case', () => {
    const f1 = find('1');
    const f2 = find('2');
    const f3 = find('3');
    const r = mergeCases(empty, [f1, f2, f3], new Map([[f1.key, alive], [f2.key, differ]]), new Map(), new Set(), new Map(), NOW);
    expect(r.added.map((c) => c.key)).toEqual([f1.key]);
    expect(r.rec.cases[f1.key]).toMatchObject({ refsCheckedAt: NOW.toISOString(), by: 'references', ambiguous: false });
    expect(isConfirmedOpen(r.rec.cases[f2.key])).toBe(false);
    expect(r.rec.cases[f2.key]).toMatchObject({ resolvedHow: 'references differ (x)' });
    expect(r.rec.cases[f3.key]).toBeUndefined();
    const again = mergeCases(r.rec, [f1, f2], new Map([[f1.key, alive], [f2.key, alive]]), new Map([fact('1')]), new Set(), new Map(), NOW);
    expect(again.added).toEqual([]);
    expect(again.rec.cases[f2.key].resolvedAt).toBeTruthy();
  });
  it('open cases resolve by the database (code gone / package cancelled / hand code linked) or a fresh read (cancelled / references differ)', () => {
    const ids = ['1', '2', '3', '4', '5', '6'];
    const rec: DupRecord = { cases: Object.fromEntries(ids.map((id) => [find(id).key, openCase(id)])), backlogMailedAt: null };
    const facts = new Map([fact('1', { state: 'failed', code: null }), fact('2', { packageStatus: 'CANCELLED' }), fact('3'), fact('4'), fact('5'), fact('6')]);
    const r = mergeCases(rec, [], new Map(), facts, new Set(['po-h3']), new Map([
      [find('4').key, { dead: 'erp_it_20261201001-4 cancelled in Uniware', handStatus: 'APPROVED' }], [find('5').key, alive], [find('6').key, differ],
    ]), NOW);
    expect(r.resolved.map((c) => c.invoiceId).sort()).toEqual(['1', '2', '3', '4', '6']);
    expect(r.rec.cases[find('6').key]).toMatchObject({ resolvedHow: 'references differ (x)' });
    expect(r.rec.cases[find('5').key]).toMatchObject({ resolvedAt: null, checkedAt: NOW.toISOString(), refsCheckedAt: NOW.toISOString() });
  });
  it('an old-rule case: hidden until a fresh read confirms it (then by references, not ambiguous) or resolved when it fails', () => {
    const rec: DupRecord = { cases: { [find('1').key]: legacyCase('1'), [find('2').key]: legacyCase('2'), [find('3').key]: legacyCase('3') }, backlogMailedAt: null };
    expect(Object.values(rec.cases).filter(isConfirmedOpen)).toEqual([]);
    const r = mergeCases(rec, [], new Map(), new Map([fact('1'), fact('2'), fact('3')]), new Set(), new Map([[find('1').key, alive], [find('2').key, differ]]), NOW);
    expect(r.rec.cases[find('1').key]).toMatchObject({ refsCheckedAt: NOW.toISOString(), by: 'references', ambiguous: false, resolvedAt: null });
    expect(r.rec.cases[find('2').key]).toMatchObject({ resolvedHow: 'references differ (x)' });
    expect(isConfirmedOpen(r.rec.cases[find('3').key])).toBe(false);
    expect(r.rec.cases[find('3').key].resolvedAt).toBeNull();
  });
  it('resolved cases older than KEEP_RESOLVED_DAYS are dropped', () => {
    const oldAt = new Date(NOW.getTime() - (D2C_HAND_PO.DUP.KEEP_RESOLVED_DAYS + 1) * 864e5).toISOString();
    const rec: DupRecord = { cases: { [find('1').key]: openCase('1', { resolvedAt: oldAt, resolvedHow: 'x' }), [find('2').key]: openCase('2', { resolvedAt: NOW.toISOString(), resolvedHow: 'x' }) }, backlogMailedAt: null };
    const r = mergeCases(rec, [], new Map(), new Map(), new Set(), new Map(), NOW);
    expect(Object.keys(r.rec.cases)).toEqual([find('2').key]);
  });
});

describe('recheckDue', () => {
  it('old-rule cases at once and first; confirmed ones only after RECHECK_MIN', () => {
    const recent = openCase('1');
    const stale = openCase('2', { checkedAt: new Date(NOW.getTime() - (D2C_HAND_PO.RECHECK_MIN + 1) * 60_000).toISOString() });
    const legacy = legacyCase('3', { checkedAt: NOW.toISOString() });
    expect(recheckDue([recent, stale, legacy], NOW).map((c) => c.invoiceId)).toEqual(['3', '2']);
  });
});

describe('mailPlan', () => {
  const rec = (o: Partial<DupRecord> = {}): DupRecord => ({
    cases: {
      a: openCase('1'), b: legacyCase('2'), c: openCase('3', { mailedAt: '2026-12-13T00:00:00.000Z' }), d: openCase('4', { resolvedAt: NOW.toISOString() }),
    },
    backlogMailedAt: null, ...o,
  });
  it('nothing off the live guard or while an index is not complete', () => {
    expect(mailPlan(rec(), true, false)).toEqual({ kind: 'none' });
    expect(mailPlan(rec(), false, true)).toEqual({ kind: 'none' });
  });
  it('only confirmed cases: first ONE backlog mail (open, confirmed, not mailed; may be empty), then one per case', () => {
    expect(mailPlan(rec(), true, true)).toEqual({ kind: 'backlog', cases: [expect.objectContaining({ invoiceId: '1' })] });
    expect(mailPlan({ cases: { b: legacyCase('2') }, backlogMailedAt: null }, true, true)).toEqual({ kind: 'backlog', cases: [] });
    expect(mailPlan(rec({ backlogMailedAt: NOW.toISOString() }), true, true)).toEqual({ kind: 'each', cases: [expect.objectContaining({ invoiceId: '1' })] });
    expect(mailPlan({ cases: { b: legacyCase('2') }, backlogMailedAt: NOW.toISOString() }, true, true)).toEqual({ kind: 'none' });
  });
  it('at most MAIL_MAX_PER_RUN single mails per run', () => {
    const cases = Object.fromEntries(Array.from({ length: 15 }, (_, n) => [`k${n}`, openCase(String(n + 1))]));
    const p = mailPlan({ cases, backlogMailedAt: NOW.toISOString() }, true, true);
    expect(p.kind === 'each' && p.cases.length).toBe(D2C_HAND_PO.DUP.MAIL_MAX_PER_RUN);
  });
});
