import { describe, expect, it } from 'vitest';
import { D2C_HAND_PO } from '../../../constants';
import { HandPo } from '../hand-po';
import { DupCase, DupCheck, DupDbFact, DupInvoice, DupRecord, DupTransfer, dupKey, duplicatesOf, mailPlan, mergeCases } from '../po-duplicates';

/*
 * Two live inward POs for one package (user, 2026-12-14), pure rules: which packages have the tool's PO and a live
 * hand-made one, how the record of cases changes, what is mailed.
 */

const NOW = new Date('2026-12-14T10:00:00Z');
const hp = (code: string, refs: string[], status = 'APPROVED'): HandPo => ({ code, status, refs: refs.map((r) => r.toLowerCase()), created: '2026-12-10T00:00:00Z', checkedAt: NOW.toISOString() });
const inv = (id: string, no: string, o: Partial<DupInvoice> = {}): DupInvoice => ({
  id, nos: [no, no], packageStatus: 'DISPATCHED', inwardPoState: 'created', inwardPoCode: `erp_it_20261201001-${id}`, packageCode: `SP/${id}`, receiving: 'RECV',
  inwardPoStatus: 'APPROVED', requestedAt: '2026-12-12T00:00:00.000Z', invoiceNo: no, ...o,
});
const tr = (invoices: DupInvoice[]): DupTransfer => ({ uid: '7', transferCode: 'IT-1', reference: 'REF/1', soCode: 'erp_it_20261201001', invoices });

describe('duplicatesOf', () => {
  it('the prod case: tool PO + a hand PO naming the invoice -> one case by invoice', () => {
    const t = tr([inv('1', 'SI/1')]);
    const r = duplicatesOf(t, [hp('PO-H1', ['SI/1'])], new Set());
    expect(r).toEqual([expect.objectContaining({ key: dupKey('erp_it_20261201001-1', 'PO-H1'), invoiceId: '1', ownCode: 'erp_it_20261201001-1', handCode: 'PO-H1', by: 'invoice', ambiguous: false })]);
  });
  it('none: hand PO cancelled / already on an invoice; own PO cancelled in Uniware / typed by hand / package cancelled', () => {
    expect(duplicatesOf(tr([inv('1', 'SI/1')]), [hp('PO-H1', ['SI/1'], 'CANCELLED')], new Set())).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1')]), [hp('PO-H1', ['SI/1'])], new Set(['po-h1']))).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1', { inwardPoStatus: 'CANCELLED' })]), [hp('PO-H1', ['SI/1'])], new Set())).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1', { requestedAt: null })]), [hp('PO-H1', ['SI/1'])], new Set())).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1', { inwardPoCode: 'TYPED/1' })]), [hp('PO-H1', ['SI/1'])], new Set())).toEqual([]);
    expect(duplicatesOf(tr([inv('1', 'SI/1', { packageStatus: 'CANCELLED' })]), [hp('PO-H1', ['SI/1'])], new Set())).toEqual([]);
  });
  it('the erp_it_ prefix counts as the tool\'s', () => {
    expect(duplicatesOf(tr([inv('1', 'SI/1', { inwardPoCode: 'ERP_IT_20261201001-1' })]), [hp('PO-H1', ['SI/1'])], new Set())).toHaveLength(1);
  });
  it('reference / SO code only: one package -> by reference, ambiguous (page only); 2 packages none waiting -> ambiguous per own; one waiting -> none', () => {
    const one = duplicatesOf(tr([inv('1', 'SI/1')]), [hp('PO-H1', ['REF/1'])], new Set());
    expect(one).toEqual([expect.objectContaining({ by: 'reference', ambiguous: true })]);
    const two = duplicatesOf(tr([inv('1', 'SI/1'), inv('2', 'SI/2')]), [hp('PO-H1', ['erp_it_20261201001'])], new Set());
    expect(two.map((f) => [f.invoiceId, f.ambiguous])).toEqual([['1', true], ['2', true]]);
    const waiting = tr([inv('1', 'SI/1'), inv('2', 'SI/2', { inwardPoState: null, inwardPoCode: null, requestedAt: null })]);
    expect(duplicatesOf(waiting, [hp('PO-H1', ['REF/1'])], new Set())).toEqual([]);
  });
  it('a PO naming a waiting package\'s invoice is the hand-made PO step\'s: no case', () => {
    const t = tr([inv('1', 'SI/1'), inv('2', 'SI/2', { inwardPoState: null, inwardPoCode: null, requestedAt: null })]);
    expect(duplicatesOf(t, [hp('PO-H2', ['SI/2'])], new Set())).toEqual([]);
  });
});

const find = (id: string, o: Partial<DupCase> = {}) => {
  const ownCode = `erp_it_20261201001-${id}`;
  return {
    key: dupKey(ownCode, `PO-H${id}`), invoiceId: id, uid: '7', transferCode: 'IT-1', invoiceNo: `SI/${id}`, packageCode: `SP/${id}`, receiving: 'RECV',
    ownCode, handCode: `PO-H${id}`, handStatus: 'APPROVED', by: 'invoice' as const, ambiguous: false, ...o,
  };
};
const openCase = (id: string, o: Partial<DupCase> = {}): DupCase => ({
  ...find(id), firstSeenAt: '2026-12-13T00:00:00.000Z', checkedAt: '2026-12-14T09:00:00.000Z', mailedAt: null, resolvedAt: null, resolvedHow: null, ...o,
});
const fact = (id: string, o: Partial<DupDbFact> = {}): [string, DupDbFact] => [id, { code: `erp_it_20261201001-${id}`, state: 'created', packageStatus: 'DISPATCHED', ...o }];
const alive: DupCheck = { dead: null, handStatus: 'APPROVED' };

describe('mergeCases', () => {
  const empty: DupRecord = { cases: {}, backlogMailedAt: null };
  it('a new key only once read in Uniware; a dead one is kept resolved (not read again); never new twice', () => {
    const f1 = find('1');
    const f2 = find('2');
    const f3 = find('3');
    const r = mergeCases(empty, [f1, f2, f3], new Map([[f1.key, alive], [f2.key, { dead: 'PO-H2 cancelled in Uniware', handStatus: 'CANCELLED' }]]), new Map(), new Set(), new Map(), NOW);
    expect(r.added.map((c) => c.key)).toEqual([f1.key]);
    expect(r.rec.cases[f2.key]).toMatchObject({ resolvedHow: 'PO-H2 cancelled in Uniware' });
    expect(r.rec.cases[f3.key]).toBeUndefined();
    const again = mergeCases(r.rec, [f1, f2], new Map([[f1.key, alive], [f2.key, alive]]), new Map([fact('1')]), new Set(), new Map(), NOW);
    expect(again.added).toEqual([]);
    expect(again.rec.cases[f2.key].resolvedAt).toBeTruthy();
  });
  it('open cases resolve by the database (code gone / package cancelled / hand code linked) or a Uniware read', () => {
    const rec: DupRecord = { cases: Object.fromEntries(['1', '2', '3', '4', '5'].map((id) => [find(id).key, openCase(id)])), backlogMailedAt: null };
    const facts = new Map([fact('1', { state: 'failed', code: null }), fact('2', { packageStatus: 'CANCELLED' }), fact('3'), fact('4'), fact('5')]);
    const r = mergeCases(rec, [], new Map(), facts, new Set(['po-h3']), new Map([[find('4').key, { dead: 'erp_it_20261201001-4 cancelled in Uniware', handStatus: 'APPROVED' }], [find('5').key, alive]]), NOW);
    expect(r.resolved.map((c) => c.invoiceId).sort()).toEqual(['1', '2', '3', '4']);
    expect(r.rec.cases[find('5').key]).toMatchObject({ resolvedAt: null, checkedAt: NOW.toISOString() });
  });
  it('resolved cases older than KEEP_RESOLVED_DAYS are dropped', () => {
    const oldAt = new Date(NOW.getTime() - (D2C_HAND_PO.DUP.KEEP_RESOLVED_DAYS + 1) * 864e5).toISOString();
    const rec: DupRecord = { cases: { [find('1').key]: openCase('1', { resolvedAt: oldAt, resolvedHow: 'x' }), [find('2').key]: openCase('2', { resolvedAt: NOW.toISOString(), resolvedHow: 'x' }) }, backlogMailedAt: null };
    const r = mergeCases(rec, [], new Map(), new Map(), new Set(), new Map(), NOW);
    expect(Object.keys(r.rec.cases)).toEqual([find('2').key]);
  });
});

describe('mailPlan', () => {
  const rec = (o: Partial<DupRecord> = {}): DupRecord => ({
    cases: {
      a: openCase('1'), b: openCase('2', { ambiguous: true }), c: openCase('3', { mailedAt: '2026-12-13T00:00:00.000Z' }), d: openCase('4', { resolvedAt: NOW.toISOString() }),
    },
    backlogMailedAt: null, ...o,
  });
  it('nothing off the live guard or while an index is not complete', () => {
    expect(mailPlan(rec(), true, false)).toEqual({ kind: 'none' });
    expect(mailPlan(rec(), false, true)).toEqual({ kind: 'none' });
  });
  it('first ONE backlog mail (open, not ambiguous, not mailed; may be empty), then one per case', () => {
    expect(mailPlan(rec(), true, true)).toEqual({ kind: 'backlog', cases: [expect.objectContaining({ invoiceId: '1' })] });
    expect(mailPlan({ cases: {}, backlogMailedAt: null }, true, true)).toEqual({ kind: 'backlog', cases: [] });
    expect(mailPlan(rec({ backlogMailedAt: NOW.toISOString() }), true, true)).toEqual({ kind: 'each', cases: [expect.objectContaining({ invoiceId: '1' })] });
    expect(mailPlan({ cases: {}, backlogMailedAt: NOW.toISOString() }, true, true)).toEqual({ kind: 'none' });
  });
  it('at most MAIL_MAX_PER_RUN single mails per run', () => {
    const cases = Object.fromEntries(Array.from({ length: 15 }, (_, n) => [`k${n}`, openCase(String(n + 1))]));
    const p = mailPlan({ cases, backlogMailedAt: NOW.toISOString() }, true, true);
    expect(p.kind === 'each' && p.cases.length).toBe(D2C_HAND_PO.DUP.MAIL_MAX_PER_RUN);
  });
});
