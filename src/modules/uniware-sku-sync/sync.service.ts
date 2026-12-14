import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import {
  COMMON_APP, COMMON_KEYS, ERROR_CODES, MASTER_LOG_ACTION, MASTER_LOG_SOURCE, MASTER_LOG_TYPE, SKU_COMPONENT_STAGE, TABLES, UNIWARE_SKU_SYNC,
  UNIWARE_SKU_SYNC_MODE, UNIWARE_SKU_SYNC_STATUS, UniwareSkuSyncMode,
} from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { UniwareSkuSyncRun } from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { duplicateKeyOf } from '../common/registry';
import { insertMany, updateMany } from '../intransit/masters-db';
import type { Part } from '../intransit/masters-import';
import { addedWith, logMasterChanges, MasterLogEntry } from '../masters/master-log';
import { forgetMasters } from '../masters/masters.cache';
import { syncActivity, writeActivity } from './activity';
import { DetailsFetcher, runDetailsStep } from './details';
import { ItemMasterFetcher, parseItemMaster } from './item-master';
import { brandKey, planSync, PostfgSku, RegistrySku, RegistryValues, summaryOf, SyncPlan, taxKey } from './plan';

/*
 * One Uniware Item Master -> SKU sync run (2026-12-02, owner; rules in plan.ts): fetch the Item Master, read our state,
 * plan, and then
 *   report mode: store the report (uniware_sku_sync_runs), write nothing else;
 *   apply mode:  write the whole plan in ONE transaction (registry, master_skus, Split1 combos, the Masters History rows
 *                for master_skus), then store the report.
 * The run row is written first (status running) and closed at the end (succeeded / failed + error), outside the
 * transaction, so a failed run is recorded too. Callers (sync-runner.ts) decide whether apply is allowed here.
 */

const T = TABLES;
const lc = (s: string): string => s.trim().toLowerCase();
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));
const bool = (v: unknown): boolean | null => (v === null || v === undefined ? null : Number(v) === 1 || v === true);

/** Our side as the plan needs it (inside the transaction for apply, so it is the state that is written over). */
const readState = async (m: EntityManager) => {
  const registry = (await m.query<Record<string, unknown>[]>(
    `SELECT id, sku_code, product_name, mrp, ean_code, hsn_code, gst_rate, uniware_enabled, uniware_type, uniware_category, uniware_brand, postfg_has FROM ${T.COMMON_SKUS}`,
  )).map((r): RegistrySku => ({
    id: Number(r.id), code: String(r.sku_code), productName: (r.product_name as string | null) ?? null, mrp: num(r.mrp), ean: (r.ean_code as string | null) ?? null,
    hsn: (r.hsn_code as string | null) ?? null, gstRate: num(r.gst_rate), enabled: bool(r.uniware_enabled), type: (r.uniware_type as string | null) ?? null,
    category: (r.uniware_category as string | null) ?? null, brand: (r.uniware_brand as string | null) ?? null, postfgHas: bool(r.postfg_has) === true,
  }));
  const skus = (await m.query<Record<string, unknown>[]>(
    `SELECT id, pep_code, product_name, mrp, ean_code, hsn_code, gst_tax_type, brand_name, is_active, common_sku_id FROM ${T.MASTER_SKUS}`,
  )).map((r): PostfgSku => ({
    id: String(r.id), code: String(r.pep_code), productName: (r.product_name as string | null) ?? null, mrp: num(r.mrp), ean: (r.ean_code as string | null) ?? null,
    hsn: (r.hsn_code as string | null) ?? null, gstTaxType: (r.gst_tax_type as string | null) ?? null, brand: (r.brand_name as string | null) ?? null,
    isActive: bool(r.is_active), commonSkuId: num(r.common_sku_id),
  }));
  const taxMap = new Map((await m.query<{ code: string; gst_rate: string }[]>(`SELECT code, gst_rate FROM ${T.COMMON_TAX_CLASS_MAP}`))
    .map((r) => [taxKey(r.code), Number(r.gst_rate)]));
  const brandMap = new Map((await m.query<{ alias: string; brand_name: string }[]>(`SELECT alias, brand_name FROM ${T.COMMON_BRAND_ALIASES}`))
    .map((r) => [brandKey(r.alias), r.brand_name]));
  const split1 = new Map<string, Part[]>();
  for (const r of (await m.query<{ c: string; p: string; qty: number }[]>(
    `SELECT combo_pep_code c, component_pep_code p, qty FROM ${T.MASTER_SKU_COMPONENTS} WHERE stage = ? ORDER BY combo_pep_code, position, id`, [SKU_COMPONENT_STAGE.SPLIT1],
  ))) {
    split1.set(lc(r.c), [...(split1.get(lc(r.c)) ?? []), { sku: r.p, qty: Number(r.qty) }]);
  }
  return { registry, skus, taxMap, brandMap, split1 };
};

/** Pre-FG's SKU codes (READ only, env UNIWARE_SYNC_PREFG_DB on the same server), lower-case; null when not set. */
const readPrefgCodes = async (m: EntityManager): Promise<Set<string> | null> => {
  const db = env.uniwareSkuSync.prefgDb;
  if (!db) return null;
  if (!UNIWARE_SKU_SYNC.DB_NAME_RE.test(db)) throw new Error(`UNIWARE_SYNC_PREFG_DB is not a database name: ${db}`);
  const rows = (await m.query<{ c: string }[]>(`SELECT sku_code c FROM \`${db}\`.${T.MASTER_SKUS}`));
  return new Set(rows.map((r) => lc(String(r.c))));
};

/** common_skus rows of the plan: bulk INSERT; a chunk that hits a duplicate is done row by row (registry.ts rules). */
const insertRegistry = async (m: EntityManager, plan: SyncPlan): Promise<void> => {
  const cols = ['sku_code', 'product_name', 'mrp', 'ean_code', 'hsn_code', 'gst_rate', 'uniware_enabled', 'uniware_type', 'uniware_category', 'uniware_brand', 'created_by_app'];
  const valuesOf = (r: { code: string; values: RegistryValues }, ean = r.values.ean_code) => [
    r.code, r.values.product_name, r.values.mrp, ean, r.values.hsn_code, r.values.gst_rate, r.values.uniware_enabled, r.values.uniware_type,
    r.values.uniware_category, r.values.uniware_brand, COMMON_APP.UNIWARE,
  ];
  for (let i = 0; i < plan.registryInserts.length; i += 500) {
    const part = plan.registryInserts.slice(i, i + 500);
    try {
      await insertMany(m, T.COMMON_SKUS, cols, part.map((r) => valuesOf(r)));
      continue;
    } catch (err) {
      if (duplicateKeyOf(err) === null) throw err;
    }
    // a code made meanwhile (the app or Pre-FG registered it), or an EAN taken meanwhile: one by one
    for (const r of part) {
      try {
        await insertMany(m, T.COMMON_SKUS, cols, [valuesOf(r)]);
      } catch (err) {
        const key = duplicateKeyOf(err);
        if (key === COMMON_KEYS.SKU_EAN) {
          await insertMany(m, T.COMMON_SKUS, cols, [valuesOf(r, null)]);
          plan.report.eanRejected.count++;
          plan.report.eanRejected.items.push({ code: r.code, ean: String(r.values.ean_code), why: 'taken' });
        } else if (key === COMMON_KEYS.SKU_CODE) {
          // there now: Uniware's values onto that row (not its EAN: who holds it was not checked)
          const { ean_code: _ean, ...set } = r.values;
          // FOR SHARE: a plain SELECT reads this transaction's snapshot and cannot see the row committed meanwhile
          const [row] = (await m.query<{ id: number | string }[]>(`SELECT id FROM ${T.COMMON_SKUS} WHERE sku_code = ? FOR SHARE`, [r.code]));
          if (!row) throw err;
          await updateMany(m, T.COMMON_SKUS, 'id', [{ key: row.id, set }]);
        } else throw err;
      }
    }
  }
};

/** Writes the plan inside `m` (apply mode). */
const writePlan = async (m: EntityManager, plan: SyncPlan, runId: number): Promise<void> => {
  const now = new Date();
  // a) registry
  await insertRegistry(m, plan);
  if (plan.registryUpdates.length) await updateMany(m, T.COMMON_SKUS, 'id', plan.registryUpdates.map((u) => ({ key: u.id, set: u.set })));
  for (let i = 0; i < plan.seenCodes.length; i += 500) {
    const part = plan.seenCodes.slice(i, i + 500);
    await m.query(`UPDATE ${T.COMMON_SKUS} SET uniware_seen_at = ? WHERE sku_code IN (?)`, [now, part]);
  }
  // FOR SHARE: also sees codes another session registered after this transaction's first read
  const ids = new Map((await m.query<{ id: number | string; sku_code: string }[]>(`SELECT id, sku_code FROM ${T.COMMON_SKUS} FOR SHARE`)).map((r) => [lc(r.sku_code), Number(r.id)]));
  for (let i = 0; i < plan.linkCodes.length; i += 500) {
    await m.query(`UPDATE ${T.COMMON_SKUS} SET postfg_has = 1 WHERE postfg_has = 0 AND sku_code IN (?)`, [plan.linkCodes.slice(i, i + 500)]);
  }

  // b) master_skus: new rows (with their registry id), then changes + the registry link of existing rows
  const history: MasterLogEntry[] = [];
  if (plan.skuInserts.length) {
    const rows = plan.skuInserts.map((s) => ({ ...s.row, common_sku_id: ids.get(lc(s.code)) ?? null, created_at: now, updated_at: now }));
    const cols = Object.keys(rows[0]);
    await insertMany(m, T.MASTER_SKUS, cols, rows.map((r) => cols.map((c) => (r as Record<string, unknown>)[c])));
    for (const s of plan.skuInserts) history.push({ type: MASTER_LOG_TYPE.PEP_SKU, recordId: null, rowKey: s.code, action: MASTER_LOG_ACTION.CREATED, newValue: addedWith(s.row) });
  }
  const links = new Map((await m.query<{ id: string; pep_code: string; common_sku_id: string | null }[]>(`SELECT id, pep_code, common_sku_id FROM ${T.MASTER_SKUS}`))
    .map((r) => [lc(r.pep_code), r]));
  const updates = new Map(plan.skuUpdates.map((u) => [u.id, { key: u.id, set: { ...u.set } }]));
  for (const code of plan.linkCodes) {
    const row = links.get(lc(code));
    const want = ids.get(lc(code));
    if (!row || want === undefined || Number(row.common_sku_id) === want) continue;
    const u = updates.get(String(row.id)) ?? { key: row.id, set: {} };
    u.set.common_sku_id = want;
    updates.set(String(row.id), u);
  }
  for (const u of updates.values()) u.set.updated_at = now;
  if (updates.size) await updateMany(m, T.MASTER_SKUS, 'id', [...updates.values()]);
  for (const u of plan.skuUpdates) {
    for (const c of u.changes) {
      const action = c.field === 'isActive' ? (c.new ? MASTER_LOG_ACTION.ACTIVATED : MASTER_LOG_ACTION.DEACTIVATED) : MASTER_LOG_ACTION.FIELD_CHANGED;
      history.push({ type: MASTER_LOG_TYPE.PEP_SKU, recordId: u.id, rowKey: u.code, action, field: action === MASTER_LOG_ACTION.FIELD_CHANGED ? c.field : null, oldValue: c.old, newValue: c.new });
    }
  }
  if (history.length) await logMasterChanges(m, history, { id: null }, MASTER_LOG_SOURCE.SCRIPT, `Uniware Item Master sync, run #${runId}`);
  // the dated SKU activity (shared list + Post-FG), for the Control Tower's SKU history
  await writeActivity(m, syncActivity(plan, runId, ids), now);

  // g) Split1 combos Uniware has other parts for: replaced (old -> new is in the run's report)
  for (const c of plan.combos) {
    await m.query(`DELETE FROM ${T.MASTER_SKU_COMPONENTS} WHERE stage = ? AND combo_pep_code = ?`, [SKU_COMPONENT_STAGE.SPLIT1, c.combo]);
    await insertMany(m, T.MASTER_SKU_COMPONENTS, ['stage', 'combo_pep_code', 'component_pep_code', 'qty', 'position'],
      c.new.map((p, i) => [SKU_COMPONENT_STAGE.SPLIT1, c.combo, p.sku, p.qty, i + 1]));
  }
};

export interface SyncRunResult {
  runId: number;
  mode: UniwareSkuSyncMode;
  summary: Record<string, number>;
}

/** A new run row (status running); returns its id. */
export const openRun = async (mode: UniwareSkuSyncMode, by: string): Promise<number> => {
  const r = await AppDataSource.getRepository(UniwareSkuSyncRun).insert({
    mode, status: UNIWARE_SKU_SYNC_STATUS.RUNNING, triggeredBy: by.slice(0, 150), databaseName: String(AppDataSource.options.database), startedAt: new Date(),
  });
  return Number(r.identifiers[0].id);
};

/**
 * Runs the sync on run row `runId`: fetch, plan, and (apply) write. The run row is closed either way; an error is
 * re-thrown after it is recorded.
 */
/** detailsFetcher: the item details step after an apply run (details.ts); left out = no details step (tests). */
export const runUniwareSkuSync = async (o: { runId: number; mode: UniwareSkuSyncMode; fetcher: ItemMasterFetcher; detailsFetcher?: DetailsFetcher }): Promise<SyncRunResult> => {
  const runs = AppDataSource.getRepository(UniwareSkuSyncRun);
  try {
    const master = parseItemMaster(await o.fetcher());
    if (!master.items.length) throw appError(ERROR_CODES.UNIWARE_SKU_SYNC_BAD_FILE, 'no items in the export');
    let plan: SyncPlan;
    if (o.mode === UNIWARE_SKU_SYNC_MODE.APPLY) {
      plan = await AppDataSource.transaction(async (m) => {
        const p = planSync({ items: master.items, ...(await readState(m)), prefgCodes: await readPrefgCodes(m) });
        await writePlan(m, p, o.runId);
        return p;
      });
      void forgetMasters(); // the cached Masters lists (PEP SKUs) after the commit
    } else {
      const m = AppDataSource.manager;
      plan = planSync({ items: master.items, ...(await readState(m)), prefgCodes: await readPrefgCodes(m) });
    }
    const summary: Record<string, number> = { ...summaryOf(plan), rows: master.rows };
    let report: Record<string, unknown> = { ...plan.report };
    if (o.mode === UNIWARE_SKU_SYNC_MODE.APPLY && o.detailsFetcher) {
      // after the Item Master commit: a details failure is recorded on the run, never undoes the SKU sync
      try {
        const d = await runDetailsStep({ runId: o.runId, plan, fetcher: o.detailsFetcher });
        Object.assign(summary, d.summary);
        report = { ...report, ...d.report };
      } catch (e) {
        summary.detailsStepFailed = 1;
        report.detailsError = (e instanceof Error ? e.message : String(e)).slice(0, 500);
        log.error(LOG_SOURCE.APP, `[uniware-sku-sync] run #${o.runId}: item details step failed: ${String(report.detailsError)}`);
      }
    }
    await AppDataSource.query(`UPDATE ${T.UNIWARE_SKU_SYNC_RUNS} SET status = ?, finished_at = ?, summary = CAST(? AS JSON), report = CAST(? AS JSON) WHERE id = ?`,
      [UNIWARE_SKU_SYNC_STATUS.SUCCEEDED, new Date(), JSON.stringify(summary), JSON.stringify(report), o.runId]);
    log.info(LOG_SOURCE.APP, `[uniware-sku-sync] run #${o.runId} (${o.mode}) done: ${JSON.stringify(summary)}`);
    return { runId: o.runId, mode: o.mode, summary };
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 1000);
    await runs.update(o.runId, { status: UNIWARE_SKU_SYNC_STATUS.FAILED, finishedAt: new Date(), error }).catch(() => undefined);
    throw e;
  }
};
