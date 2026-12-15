import { EntityManager } from 'typeorm';
import { COMMON_SKU_ACTIVITY, TABLES } from '../../constants';
import type { SyncPlan } from './plan';

/*
 * history_details_skus (2026-12-14, owner: "see on which date the SKU was auto synced and on which date what changed"):
 * one row per event, written in the same transaction as the change. pep_erp on a linked schema; read by the Control
 * Tower's SKU history. Pre-FG's import writes its own events (source prefg_import) into the same table.
 */

export interface ActivityRow {
  code: string;
  commonSkuId: number | null;
  source: string;
  runId: number | null;
  target: string;
  action: string;
  field?: string | null;
  old?: unknown;
  new?: unknown;
}

const S = COMMON_SKU_ACTIVITY;
const text = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const t = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
  return t.slice(0, S.VALUE_MAX);
};
const lc = (s: string): string => s.trim().toLowerCase();

/** The Item Master step's events: added to / changed in the shared list and Post-FG, switched on / off (pure). */
export const syncActivity = (plan: SyncPlan, runId: number, ids: Map<string, number>): ActivityRow[] => {
  const id = (code: string) => ids.get(lc(code)) ?? null;
  const base = { source: S.SOURCE.UNIWARE_SYNC, runId };
  const rows: ActivityRow[] = [];
  for (const r of plan.registryInserts) rows.push({ ...base, code: r.code, commonSkuId: id(r.code), target: S.TARGET.SHARED, action: S.ACTION.ADDED });
  // all of them: report.registryChanged keeps only REPORT_LIST_MAX (2026-12-15: the first prod run had 7,802)
  for (const c of plan.registryChanges) {
    rows.push({ ...base, code: c.code, commonSkuId: id(c.code), target: S.TARGET.SHARED, action: S.ACTION.CHANGED, field: c.field, old: c.old, new: c.new });
  }
  for (const s of plan.skuInserts) rows.push({ ...base, code: s.code, commonSkuId: id(s.code), target: S.TARGET.POSTFG, action: S.ACTION.ADDED });
  for (const u of plan.skuUpdates) {
    for (const c of u.changes) {
      const action = c.field === 'isActive' ? (c.new ? S.ACTION.ACTIVATED : S.ACTION.DEACTIVATED) : S.ACTION.CHANGED;
      rows.push({ ...base, code: u.code, commonSkuId: id(u.code), target: S.TARGET.POSTFG, action, field: action === S.ACTION.CHANGED ? c.field : null, old: c.old, new: c.new });
    }
  }
  return rows;
};

/** Writes the rows (chunked) on the caller's transaction. */
export const writeActivity = async (m: EntityManager, rows: ActivityRow[], at: Date): Promise<void> => {
  const cols = ['sku_code', 'common_sku_id', 'happened_at', 'source', 'run_id', 'target', 'action', 'field', 'old_value', 'new_value'];
  for (let i = 0; i < rows.length; i += S.CHUNK) {
    const part = rows.slice(i, i + S.CHUNK);
    await m.query(
      `INSERT INTO ${TABLES.HISTORY_DETAILS_SKUS} (${cols.join(', ')}) VALUES ${part.map(() => `(${cols.map(() => '?').join(', ')})`).join(', ')}`,
      part.flatMap((r) => [r.code, r.commonSkuId, at, r.source, r.runId, r.target, r.action, r.field ?? null, text(r.old), text(r.new)]),
    );
  }
};
