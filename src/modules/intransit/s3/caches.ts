import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { AppDataSource } from '../../../config/data-source';
import { COMBO_CHECK, QC_PORTAL_SESSION_FILE, TABLES } from '../../../constants';
import { AMAZON_CACHE_FILE } from '../sources/amazon';
import { SELLER_HUB_SESSION_FILE } from '../sources/flipkart-seller-hub';
import { MYNTRA_SESSION_FILE } from '../sources/myntra-partner-portal';
import { Scope, writeScope } from './scope';

/*
 * The in-transit caches (Uniware item types for the combo check, Amazon's closed shipments, and the Seller Hub / Myntra
 * robots' saved logins - 2026-10-29: without them every server run logged in afresh, a new OTP each time for Flipkart
 * and Akamai's bot check each time for Myntra) live in app_state where the
 * S3 store is on (nothing stays on the server). A job gets them as files in its temporary cache folder before it runs
 * (the worker reads and writes files as before); afterwards only the caches the job CHANGED go back, so a build never
 * overwrites a fetch's newer cache with the copy it started with (review, 2026-10-26).
 * One app_state row per cache and scope: "intransit:<prod|test>:<file>", value = the file's text as a JSON string
 * (mysql2 hands a json column back already parsed: the string itself).
 */

// + the B2B portal robots' saved logins (2026-12-03; only the live server's robots write them)
const CACHE_FILES = [COMBO_CHECK.CACHE_FILE, AMAZON_CACHE_FILE, SELLER_HUB_SESSION_FILE, MYNTRA_SESSION_FILE, ...Object.values(QC_PORTAL_SESSION_FILE)];
/** The robots' saved logins, which a laptop can hand to a server (scripts/intransit-session.ts). */
export const SESSION_FILES: Record<'flipkart' | 'myntra', string> = { flipkart: SELLER_HUB_SESSION_FILE, myntra: MYNTRA_SESSION_FILE };
/**
 * The saved logins (2026-12-14): a person may connect a newer one (Connect Nykaa / Myntra) while a job runs with the copy
 * it was given; the job's copy is then stored back only when the stored one is still the one it started with.
 */
const SESSION_CACHE = new Set<string>([...Object.values(SESSION_FILES), ...Object.values(QC_PORTAL_SESSION_FILE)]);
const keyOf = (file: string, scope: Scope = writeScope()): string => `intransit:${scope}:${file}`.slice(0, 100);

const saveCache = (file: string, text: string, scope?: Scope): Promise<unknown> =>
  AppDataSource.query(
    `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), ?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
    [keyOf(file, scope), JSON.stringify(text), new Date()],
  );

/** One statement: store `text` only when the stored value is still `loaded` ('' = there was no row). */
const saveIfUnchanged = async (file: string, text: string, loaded: string): Promise<boolean> => {
  const res = (loaded === ''
    ? await AppDataSource.query(
      `INSERT IGNORE INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), ?)`,
      [keyOf(file), JSON.stringify(text), new Date()],
    )
    : await AppDataSource.query(
      `UPDATE ${TABLES.APP_STATE} SET value = CAST(? AS JSON), updated_at = ? WHERE state_key = ? AND value = CAST(? AS JSON)`,
      [JSON.stringify(text), new Date(), keyOf(file), JSON.stringify(loaded)],
    )) as { affectedRows?: number };
  return res.affectedRows === 1;
};

/** Store one cache file's text for a scope (the server of that scope finds it at its next job). */
export const putCache = async (file: string, text: string, scope: Scope): Promise<void> => {
  if (!CACHE_FILES.includes(file)) throw new Error(`${file} is not an in-transit cache`);
  await saveCache(file, text, scope);
};

/** What a job started with: file -> text ('' = it had none). */
export type LoadedCaches = Map<string, string>;

const textOf = (value: unknown): string | null => {
  if (typeof value === 'string') return value; // parsed by the driver: the text itself
  if (Buffer.isBuffer(value)) {
    const parsed = JSON.parse(value.toString('utf8')) as unknown;
    return typeof parsed === 'string' ? parsed : null;
  }
  return null;
};

/** One cache file's stored text for a scope (null = none). */
export const readCache = async (file: string, scope: Scope = writeScope()): Promise<string | null> => {
  const [row] = (await AppDataSource.query(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [keyOf(file, scope)])) as { value: unknown }[];
  return row ? textOf(row.value) : null;
};

/** Write the caches from app_state into `dir`; returns what was written (to compare with afterwards). */
export const cachesIn = async (dir: string): Promise<LoadedCaches> => {
  await fsp.mkdir(dir, { recursive: true });
  const loaded: LoadedCaches = new Map();
  for (const file of CACHE_FILES) {
    const [row] = (await AppDataSource.query(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [keyOf(file)])) as { value: unknown }[];
    const text = row ? textOf(row.value) : null;
    loaded.set(file, text ?? '');
    if (text !== null) await fsp.writeFile(path.join(dir, file), text, 'utf8');
  }
  return loaded;
};

/** Save back the caches the job changed (compared with what it was given); a saved login only when nobody stored a newer one. */
export const cachesOut = async (dir: string, loaded: LoadedCaches, onLog?: (line: string) => void): Promise<void> => {
  for (const file of CACHE_FILES) {
    const p = path.join(dir, file);
    if (!fs.existsSync(p)) continue;
    const text = await fsp.readFile(p, 'utf8');
    const before = loaded.get(file) ?? '';
    if (text === before) continue; // unchanged: leave whatever is stored now
    if (!SESSION_CACHE.has(file)) {
      await saveCache(file, text);
      continue;
    }
    if (!(await saveIfUnchanged(file, text, before))) onLog?.(`(${file} changed meanwhile - a person connected a newer login; the newer one is kept)`);
  }
};
