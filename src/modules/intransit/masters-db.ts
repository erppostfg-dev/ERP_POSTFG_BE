import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { ERROR_CODES, MASTER_CHANGE_ACTION, MASTER_CHANGE_SOURCE, MasterChangeSource, SKU_COMPONENT_STAGE, SkuComponentStage, TABLES } from '../../constants';
import { IntransitMasterChange } from '../../entities';
import { appError } from '../../utils/AppError';
import { storageOn } from './s3/scope';

/*
 * Changing the in-transit masters in the database (user, 2026-10-25; they live there once INTRANSIT_MASTERS_SOURCE=db):
 *   - only the production server may change them (laptops share the database: a change there would change production);
 *   - only add and update, never remove;
 *   - a SKU the product master lacks refuses the change (Release B, 2026-12-07: SKUs come only from the Uniware sync);
 *   - every value gained or changed is a row of intransit_master_changes, written in the same transaction.
 */

export interface Who {
  id: number | null;
  name: string | null;
}

/** Master changes are allowed only on the production server (403 elsewhere). */
export const assertMastersWritable = (): void => {
  if (env.intransit.test) throw appError(ERROR_CODES.INTRANSIT_MASTERS_PROD_ONLY);
};

/**
 * Masters are in the database (else the files are, and the file editors are used): INTRANSIT_MASTERS_SOURCE=db, and
 * always where the S3 store is on (no master files there).
 */
export const mastersInDb = (): boolean => env.intransit.mastersSource === 'db' || storageOn();

export interface Change {
  master: string;
  table: string;
  rowKey: string;
  field: string | null;
  oldValue: unknown;
  newValue: unknown;
}

const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** Write change-log rows (inside the caller's transaction). */
export const logChanges = async (m: EntityManager, changes: Change[], who: Who, source: MasterChangeSource, importKey: string | null = null): Promise<void> => {
  if (!changes.length) return;
  const rows = changes.map((c) => ({
    master: c.master, tableName: c.table, rowKey: c.rowKey.slice(0, 255), field: c.field,
    oldValue: text(c.oldValue), newValue: text(c.newValue),
    action: c.oldValue === null || c.oldValue === undefined ? MASTER_CHANGE_ACTION.ADD : MASTER_CHANGE_ACTION.UPDATE,
    source, importKey, changedBy: who.id, changedByName: who.name, host: env.intransit.hostId,
  }));
  for (let i = 0; i < rows.length; i += 500) await m.getRepository(IntransitMasterChange).insert(rows.slice(i, i + 500));
};

const lc = (s: string): string => s.trim().toLowerCase();

/*
 * Bulk writes for the master uploads (2026-10-27): one statement per BULK_ROWS rows instead of one per row, inside the
 * caller's transaction (all or nothing as before). A 2,000-row file was ~2,000 queries in one long transaction.
 */
export const BULK_ROWS = 500;
const col = (c: string): string => `\`${c}\``;

/** INSERT the rows, BULK_ROWS per statement. */
export const insertMany = async (m: EntityManager, table: string, cols: string[], rows: unknown[][]): Promise<void> => {
  for (let i = 0; i < rows.length; i += BULK_ROWS) {
    const part = rows.slice(i, i + BULK_ROWS);
    await m.query(`INSERT INTO ${table} (${cols.map(col).join(', ')}) VALUES ${part.map(() => `(${cols.map(() => '?').join(', ')})`).join(', ')}`, part.flat());
  }
};

/**
 * UPDATE rows by a key column, BULK_ROWS per statement: each column is set only on the rows that change it
 * (`c = CASE key WHEN ? THEN ? ... ELSE c END`), so rows with different changed columns share one statement.
 * The key is compared like `WHERE key = ?` was (the column's collation).
 */
export const updateMany = async (m: EntityManager, table: string, keyCol: string, rows: { key: unknown; set: Record<string, unknown> }[]): Promise<void> => {
  for (let i = 0; i < rows.length; i += BULK_ROWS) {
    const part = rows.slice(i, i + BULK_ROWS);
    const cols = [...new Set(part.flatMap((r) => Object.keys(r.set)))];
    const params: unknown[] = [];
    const sets = cols.map((c) => {
      const having = part.filter((r) => c in r.set);
      having.forEach((r) => params.push(r.key, r.set[c]));
      return `${col(c)} = CASE ${col(keyCol)} ${having.map(() => 'WHEN ? THEN ?').join(' ')} ELSE ${col(c)} END`;
    });
    params.push(...part.map((r) => r.key));
    await m.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE ${col(keyCol)} IN (${part.map(() => '?').join(', ')})`, params);
  }
};

/**
 * The master_skus codes of `skus` (lower-case -> pep_code as stored) and the ones master_skus does not have (as asked).
 * Nothing is ever added (Release B, owner 2026-12-07): a SKU arrives only with the Uniware sync (modules/uniware-sku-sync).
 */
const skusInMaster = async (m: EntityManager, skus: string[]): Promise<{ map: Map<string, string>; missing: string[] }> => {
  const wanted = [...new Map(skus.filter((s) => s && s.trim()).map((s) => [lc(s), s.trim()])).entries()];
  const have = new Map<string, string>();
  for (let i = 0; i < wanted.length; i += 500) {
    const chunk = wanted.slice(i, i + 500).map(([, s]) => s);
    const rows = (await m.query(`SELECT pep_code FROM ${TABLES.MASTER_SKUS} WHERE pep_code IN (${chunk.map(() => '?').join(', ')})`, chunk)) as { pep_code: string }[];
    for (const r of rows) have.set(lc(r.pep_code), r.pep_code);
  }
  return { map: have, missing: wanted.filter(([k]) => !have.has(k)).map(([, s]) => s) };
};

/**
 * Every SKU must already be a master_skus row (the combo parts' foreign keys need them): lower-case -> pep_code. Codes
 * master_skus lacks refuse the whole change with the list (SKU_NOT_IN_MASTER_YET, details.missing): they arrive with
 * the next Uniware sync. Was: added from Uniware here (or as a bare code), until Release B.
 */
export const requireSkus = async (m: EntityManager, skus: string[]): Promise<Map<string, string>> => {
  const { map, missing } = await skusInMaster(m, skus);
  if (missing.length) throw appError(ERROR_CODES.SKU_NOT_IN_MASTER_YET, missing.join(', ')).withDetails({ missing });
  return map;
};

// ---- combos (Split1 / Split2) and variant maps, as the page edits them -----------------------------------------

/** The combos of a split stage, lower-cased. */
export const comboParents = async (stage: SkuComponentStage): Promise<Set<string>> => {
  const rows = (await AppDataSource.query(`SELECT DISTINCT combo_pep_code AS c FROM ${TABLES.MASTER_SKU_COMPONENTS} WHERE stage = ?`, [stage])) as { c: string }[];
  return new Set(rows.map((r) => lc(r.c)));
};

/** The listing SKUs that have a Final SKU, lower-cased. */
export const finalListings = async (): Promise<Set<string>> => {
  const rows = (await AppDataSource.query(`SELECT pep_code AS c FROM ${TABLES.MASTER_SKUS} WHERE final_pep_code IS NOT NULL`)) as { c: string }[];
  return new Set(rows.map((r) => lc(r.c)));
};

export interface NewCombo {
  combo: string;
  components: { sku: string; qty: number }[];
}

/** Add Split1 combos not there yet (inside `m`); returns the combos added with their part count. */
export const addCombos = async (m: EntityManager, combos: NewCombo[], who: Who, source: MasterChangeSource): Promise<{ combo: string; rows: number }[]> => {
  const skus = await requireSkus(m, combos.flatMap((c) => [c.combo, ...c.components.map((p) => p.sku)]));
  const rows: unknown[][] = [];
  const changes: Change[] = [];
  const added: { combo: string; rows: number }[] = [];
  for (const c of combos) {
    const combo = skus.get(lc(c.combo)) as string;
    c.components.forEach((p, i) => {
      const part = skus.get(lc(p.sku)) as string;
      rows.push([SKU_COMPONENT_STAGE.SPLIT1, combo, part, p.qty, i + 1]); // positions from 1, as the loader writes them
      changes.push({ master: 'Split1', table: TABLES.MASTER_SKU_COMPONENTS, rowKey: `${combo} > ${part}`, field: 'qty', oldValue: null, newValue: p.qty });
    });
    added.push({ combo, rows: c.components.reduce((n, p) => n + p.qty, 0) });
  }
  if (rows.length) {
    await m.query(`INSERT INTO ${TABLES.MASTER_SKU_COMPONENTS} (stage, combo_pep_code, component_pep_code, qty, position) VALUES ${rows.map(() => '(?, ?, ?, ?, ?)').join(', ')}`, rows.flat());
  }
  await logChanges(m, changes, who, source);
  return added;
};

/** Give each variant its base as Final SKU (variants already mapped are left as they are); inside `m`. */
export const mapToBases = async (m: EntityManager, pairs: { variant: string; base: string }[], who: Who): Promise<{ variant: string; base: string }[]> => {
  const skus = await requireSkus(m, pairs.flatMap((p) => [p.variant, p.base]));
  const out: { variant: string; base: string }[] = [];
  for (const p of pairs) {
    const variant = skus.get(lc(p.variant)) as string;
    const base = skus.get(lc(p.base)) as string;
    const res = (await m.query(`UPDATE ${TABLES.MASTER_SKUS} SET final_pep_code = ? WHERE pep_code = ? AND final_pep_code IS NULL`, [base, variant])) as { affectedRows?: number };
    if (!res.affectedRows) continue;
    out.push({ variant, base });
  }
  await logChanges(m, out.map((p) => ({ master: 'Final SKU Mapping', table: TABLES.MASTER_SKUS, rowKey: p.variant, field: 'final_pep_code', oldValue: null, newValue: p.base })), who, MASTER_CHANGE_SOURCE.VARIANT_MAP);
  return out;
};
