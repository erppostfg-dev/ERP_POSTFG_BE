import { describe, expect, it } from 'vitest';
import { syncActivity } from '../activity';
import type { SyncPlan } from '../plan';

describe('SKU history rows of a sync run (2026-12-15)', () => {
  it('every registry change is written, even past the report list cap', () => {
    const changes = Array.from({ length: 7 }, (_, i) => ({ code: `A${i}`, field: 'mrp', old: 1, new: 2 }));
    // the report kept only 2 (as if REPORT_LIST_MAX were 2); the history must still get all 7
    const plan = {
      registryInserts: [], registryUpdates: [], seenCodes: [], skuInserts: [], skuUpdates: [], linkCodes: [], combos: [],
      registryChanges: changes,
      report: { registryChanged: { count: 7, items: changes.slice(0, 2) } },
    } as unknown as SyncPlan;
    const rows = syncActivity(plan, 9, new Map([['a0', 100]]));
    expect(rows).toHaveLength(7);
    expect(rows[0]).toMatchObject({ code: 'A0', commonSkuId: 100, source: 'uniware_sync', runId: 9, target: 'shared', action: 'changed', field: 'mrp' });
  });
});
