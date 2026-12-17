import { describe, expect, it } from 'vitest';
import { finalOnOrBefore, headOf, pickFinalRuns, RunHead } from '../dashboard/final-run';

/*
 * The Dashboard's final build of a day (2026-12-13, plan v2 P3): succeeded, not deleted, a scope this machine reads
 * (its own first), a D2C build with its folder (S3), then the highest id; the disk store: prod builds, highest id.
 */

const h = (id: number, asOf: string, more: Partial<RunHead> = {}): RunHead => ({
  id: String(id), kind: 'report', asOf, status: 'succeeded', scope: 'prod', folder: `f${id}`, deletedAt: null, ...more,
});
const S3_PROD = { storage: true, scopes: ['prod'] as const };
const S3_TEST = { storage: true, scopes: ['test', 'prod'] as const };
const DISK = { storage: false };
const ids = (m: Map<string, RunHead>) => Object.fromEntries([...m].map(([d, r]) => [d, r.id]));

describe('pickFinalRuns', () => {
  it('the highest id per day among the succeeded, not deleted builds', () => {
    const rows = [h(1, '2026-12-10'), h(3, '2026-12-10'), h(2, '2026-12-10'), h(4, '2026-12-11', { deletedAt: '2026-12-12T00:00:00Z' }), h(5, '2026-12-11', { status: 'failed' }), h(6, '2026-12-11')];
    expect(ids(pickFinalRuns(rows, 'report', S3_PROD))).toEqual({ '2026-12-10': '3', '2026-12-11': '6' });
  });

  it('only the kind asked for', () => {
    const rows = [h(1, '2026-12-10'), h(2, '2026-12-10', { kind: 'qc_report' })];
    expect(ids(pickFinalRuns(rows, 'report', S3_PROD))).toEqual({ '2026-12-10': '1' });
    expect(ids(pickFinalRuns(rows, 'qc_report', S3_PROD))).toEqual({ '2026-12-10': '2' });
  });

  it('S3: a D2C build without its folder is never final; a B2B build needs none', () => {
    const rows = [h(1, '2026-12-10'), h(2, '2026-12-10', { folder: null }), h(3, '2026-12-10', { kind: 'qc_report', folder: null })];
    expect(ids(pickFinalRuns(rows, 'report', S3_PROD))).toEqual({ '2026-12-10': '1' });
    expect(ids(pickFinalRuns(rows, 'qc_report', S3_PROD))).toEqual({ '2026-12-10': '3' });
  });

  it('the live server reads prod only; a test machine its own copy first, then prod', () => {
    const rows = [h(1, '2026-12-10', { scope: 'test' }), h(2, '2026-12-10'), h(3, '2026-12-11')];
    expect(ids(pickFinalRuns(rows, 'report', S3_PROD))).toEqual({ '2026-12-10': '2', '2026-12-11': '3' });
    // the test copy wins its day although its id is lower (as buildJsonFor / latestQcRunOf)
    expect(ids(pickFinalRuns(rows, 'report', S3_TEST))).toEqual({ '2026-12-10': '1', '2026-12-11': '3' });
  });

  it('disk store: prod builds only, the highest id, no folder needed', () => {
    const rows = [h(1, '2026-12-10', { folder: null }), h(2, '2026-12-10', { scope: 'test', folder: null })];
    expect(ids(pickFinalRuns(rows, 'report', DISK))).toEqual({ '2026-12-10': '1' });
  });

  it('finalOnOrBefore: the newest day <= the day asked, else null', () => {
    const rows = [h(1, '2026-12-08'), h(2, '2026-12-10'), h(3, '2026-12-12')];
    expect(finalOnOrBefore(rows, 'report', '2026-12-11', S3_PROD)?.id).toBe('2');
    expect(finalOnOrBefore(rows, 'report', '2026-12-12', S3_PROD)?.id).toBe('3');
    expect(finalOnOrBefore(rows, 'report', '2026-12-07', S3_PROD)).toBeNull();
  });
});

describe('headOf: a narrow row as a head', () => {
  it('JSON nulls (text "null") are null; no scope = prod; any other scope = test', () => {
    expect(headOf({ id: 7, kind: 'report', as_of: '2026-12-10', status: 'succeeded', scope: 'null', folder: 'null', deleted_at: 'null' }))
      .toEqual({ id: '7', kind: 'report', asOf: '2026-12-10', status: 'succeeded', scope: 'prod', folder: null, deletedAt: null });
    expect(headOf({ id: '8', kind: 'qc_report', as_of: '2026-12-10', status: 'succeeded', scope: 'test', folder: '10-00-00_run8', deleted_at: null }))
      .toMatchObject({ scope: 'test', folder: '10-00-00_run8' });
  });
});
