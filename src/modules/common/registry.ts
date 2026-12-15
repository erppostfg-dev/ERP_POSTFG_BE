import { EntityManager } from 'typeorm';
import {
  COMMON_EXCLUDED_SKU_CODES, COMMON_KEYS, COMMON_LEN, COMMON_THIS_APP, ERROR_CODES, TABLES,
} from '../../constants';
import { appError } from '../../utils/AppError';

/*
 * The shared master registry (2026-12-02, owner; Release A, constants/common-registry.ts): register a SKU, a facility
 * or a person of this app in the common_* tables, which are local tables now and views onto pep_erp later (the same
 * SQL works on both). Every function runs inside the CALLER's transaction (never its own) with raw SQL, so the
 * registry row and the app's own row commit or roll back together.
 * Race-safe without locks (owner's probe, 2026-12-01): INSERT first; on ER_DUP_ENTRY of the code / email key the row is
 * already there (another session or the other app made it), so it is read back. SELECT ... FOR UPDATE then INSERT
 * deadlocks through the views and is never used. Any OTHER duplicate key is a real problem and is thrown.
 */

const T = TABLES;

/** The unique key named by an ER_DUP_ENTRY ("Duplicate entry 'x' for key 'common_skus.uq_common_skus_code'"), else null. */
export const duplicateKeyOf = (err: unknown): string | null => {
  const e = err as { code?: string; driverError?: { code?: string; sqlMessage?: string }; sqlMessage?: string; message?: string } | null;
  const code = e?.code ?? e?.driverError?.code;
  if (code !== 'ER_DUP_ENTRY') return null;
  const msg = String(e?.sqlMessage ?? e?.driverError?.sqlMessage ?? e?.message ?? '');
  const m = /for key '([^']+)'/.exec(msg);
  return m ? m[1].split('.').pop() ?? m[1] : '';
};

const isDuplicateOf = (err: unknown, key: string): boolean => duplicateKeyOf(err) === key;

const insertIdOf = (res: unknown): number => Number((res as { insertId?: number | string }).insertId);
const cut = (v: string | null | undefined, max: number): string | null => {
  const s = (v ?? '').trim();
  return s ? s.slice(0, max) : null;
};

/** A test SKU code kept out of the registry (COMMON_EXCLUDED_SKU_CODES, compared ignoring case like sku_code). */
export const isExcludedSkuCode = (code: string): boolean => {
  const c = code.trim().toLowerCase();
  return COMMON_EXCLUDED_SKU_CODES.some((x) => x.toLowerCase() === c);
};

/**
 * The common_skus id of `code`, registering it (postfg_has = 1) when new. An existing row (made by Pre-FG, Uniware or
 * us) is only marked postfg_has; its values are not changed (Uniware owns them, modules/uniware-sku-sync). Excluded test
 * codes: null, nothing written.
 * Release B (owner, 2026-12-07): kept for LINKING a master_skus row that already exists. No app path creates a SKU any
 * more (Masters Add / bulk Add, the in-transit writers, intransit:masters --apply and masters:replace all refuse): a
 * brand-new code reaches the registry and master_skus only through the Uniware sync (its own bulk insert). Do not call
 * this with a code master_skus does not have.
 */
export const ensureCommonSku = async (m: EntityManager, code: string, init: { productName?: string | null } = {}): Promise<number | null> => {
  const c = code.trim();
  if (!c || isExcludedSkuCode(c)) return null;
  try {
    const res = await m.query(
      `INSERT INTO ${T.COMMON_SKUS} (sku_code, product_name, postfg_has, created_by_app) VALUES (?, ?, 1, ?)`,
      [c.slice(0, COMMON_LEN.SKU_CODE), cut(init.productName, COMMON_LEN.SKU_NAME), COMMON_THIS_APP],
    );
    return insertIdOf(res);
  } catch (err) {
    if (!isDuplicateOf(err, COMMON_KEYS.SKU_CODE)) throw err;
  }
  const [row] = (await m.query<{ id: number | string }[]>(`SELECT id FROM ${T.COMMON_SKUS} WHERE sku_code = ? FOR SHARE`, [c]));
  if (!row) throw new Error(`registry: common_skus said ${c} exists but has no such row`);
  await m.query(`UPDATE ${T.COMMON_SKUS} SET postfg_has = 1 WHERE id = ? AND postfg_has = 0`, [row.id]);
  return Number(row.id);
};

/**
 * The common_facilities id of `code` (CASE-SENSITIVE, utf8mb4_bin), registering it (postfg_has = 1) when new; an
 * existing row is only marked postfg_has. TEST_FACILITY is registered like any other (owner).
 */
export const ensureCommonFacility = async (m: EntityManager, code: string, init: { name?: string | null } = {}): Promise<number> => {
  const c = code.trim();
  if (!c) throw new Error('registry: a facility needs a code');
  try {
    const res = await m.query(
      `INSERT INTO ${T.COMMON_FACILITIES} (code, name, postfg_has, created_by_app) VALUES (?, ?, 1, ?)`,
      [c.slice(0, COMMON_LEN.FACILITY_CODE), cut(init.name, COMMON_LEN.FACILITY_NAME), COMMON_THIS_APP],
    );
    return insertIdOf(res);
  } catch (err) {
    if (!isDuplicateOf(err, COMMON_KEYS.FACILITY_CODE)) throw err;
  }
  const [row] = (await m.query<{ id: number | string }[]>(`SELECT id FROM ${T.COMMON_FACILITIES} WHERE code = ? FOR SHARE`, [c]));
  if (!row) throw new Error(`registry: common_facilities said ${c} exists but has no such row`);
  await m.query(`UPDATE ${T.COMMON_FACILITIES} SET postfg_has = 1 WHERE id = ? AND postfg_has = 0`, [row.id]);
  return Number(row.id);
};

/** The registry person linked to our users.id, or null when not linked yet. */
const registryUserOf = async (m: EntityManager, appUserId: number): Promise<{ id: number; email: string; name: string; googleId: string | null } | null> => {
  const [row] = (await m.query<{ id: number | string; email: string; name: string; google_id: string | null }[]>(
    `SELECT u.id, u.email, u.name, u.google_id FROM ${T.COMMON_USER_APP_MAP} mp JOIN ${T.COMMON_USERS} u ON u.id = mp.user_id
      WHERE mp.app = ? AND mp.app_user_id = ? FOR SHARE`,
    [COMMON_THIS_APP, appUserId],
  ));
  return row ? { id: Number(row.id), email: row.email, name: row.name, googleId: row.google_id } : null;
};

/**
 * Registers our users row: the registry person by email (made when new; an existing person keeps the registry's name,
 * which the registry owns), then the link ('postfg', our id) -> that person. Already linked to the same person: nothing
 * changes. Linked to ANOTHER person (or that person already linked to another of our ids): COMMON_USER_MAP_CONFLICT,
 * never overwritten. Returns the registry user id.
 */
export const registerAppUser = async (m: EntityManager, appUserId: number, email: string, name: string): Promise<number> => {
  const e = email.trim().toLowerCase();
  let userId: number | null = null;
  try {
    const res = await m.query(`INSERT INTO ${T.COMMON_USERS} (email, name) VALUES (?, ?)`, [e.slice(0, COMMON_LEN.USER_EMAIL), (name.trim() || e).slice(0, COMMON_LEN.USER_NAME)]);
    userId = insertIdOf(res);
  } catch (err) {
    if (!isDuplicateOf(err, COMMON_KEYS.USER_EMAIL)) throw err;
  }
  if (userId === null) {
    const [row] = (await m.query<{ id: number | string }[]>(`SELECT id FROM ${T.COMMON_USERS} WHERE email = ? FOR SHARE`, [e]));
    if (!row) throw new Error(`registry: common_users said ${e} exists but has no such row`);
    userId = Number(row.id);
  }
  try {
    await m.query(`INSERT INTO ${T.COMMON_USER_APP_MAP} (app, app_user_id, user_id) VALUES (?, ?, ?)`, [COMMON_THIS_APP, appUserId, userId]);
  } catch (err) {
    const key = duplicateKeyOf(err);
    if (key === COMMON_KEYS.USER_MAP_PRIMARY) {
      const [row] = (await m.query<{ user_id: number | string }[]>(`SELECT user_id FROM ${T.COMMON_USER_APP_MAP} WHERE app = ? AND app_user_id = ? FOR SHARE`, [COMMON_THIS_APP, appUserId]));
      const linked = Number(row?.user_id);
      if (linked !== userId) throw appError(ERROR_CODES.COMMON_USER_MAP_CONFLICT, appUserId, e, linked, userId);
    } else if (key === COMMON_KEYS.USER_MAP_USER) {
      const [row] = (await m.query<{ app_user_id: number | string }[]>(`SELECT app_user_id FROM ${T.COMMON_USER_APP_MAP} WHERE app = ? AND user_id = ? FOR SHARE`, [COMMON_THIS_APP, userId]));
      throw appError(ERROR_CODES.COMMON_USER_MAP_CONFLICT, Number(row?.app_user_id), e, userId, userId);
    } else throw err;
  }
  return userId;
};

/** Registers our users row only when it has no link yet (the lazy backfill at sign-in); returns the registry user id. */
export const ensureAppUserRegistered = async (m: EntityManager, user: { id: number; email: string; name: string }): Promise<number> =>
  (await registryUserOf(m, user.id))?.id ?? registerAppUser(m, user.id, user.email, user.name);

/**
 * Our users row takes the registry's name and email when they differ (the registry owns them). true = changed. Not
 * linked yet: nothing (false).
 */
export const refreshLocalUserFromRegistry = async (m: EntityManager, appUserId: number): Promise<boolean> => {
  const reg = await registryUserOf(m, appUserId);
  if (!reg) return false;
  const [local] = (await m.query<{ name: string; email: string }[]>(`SELECT name, email FROM ${T.USERS} WHERE id = ?`, [appUserId]));
  if (!local || (local.name === reg.name && local.email === reg.email)) return false;
  await m.query(`UPDATE ${T.USERS} SET name = ?, email = ? WHERE id = ?`, [reg.name, reg.email, appUserId]);
  return true;
};

/** A name changed in our Users page goes to the registry person linked to that users row. true = a row changed. */
export const updateRegistryUserName = async (m: EntityManager, appUserId: number, name: string): Promise<boolean> => {
  const n = name.trim();
  if (!n) return false;
  // not linked yet: link first, otherwise the next sign-in would link them and copy the old registry name back
  if (!(await registryUserOf(m, appUserId))) {
    const [local] = (await m.query<{ email: string }[]>(`SELECT email FROM ${T.USERS} WHERE id = ?`, [appUserId]));
    if (local?.email) await registerAppUser(m, appUserId, local.email, n);
  }
  const res = (await m.query<{ affectedRows?: number }>(
    `UPDATE ${T.COMMON_USERS} u JOIN ${T.COMMON_USER_APP_MAP} mp ON mp.user_id = u.id SET u.name = ? WHERE mp.app = ? AND mp.app_user_id = ? AND CAST(u.name AS BINARY) <> CAST(? AS BINARY)`,
    [n.slice(0, COMMON_LEN.USER_NAME), COMMON_THIS_APP, appUserId, n.slice(0, COMMON_LEN.USER_NAME)],
  ));
  return Number(res.affectedRows ?? 0) > 0;
};

/** Google's account id goes to the registry person when the registry has none yet (never overwritten). */
export const fillRegistryGoogleId = async (m: EntityManager, appUserId: number, googleId: string | null): Promise<void> => {
  if (!googleId) return;
  await m.query(
    `UPDATE ${T.COMMON_USERS} u JOIN ${T.COMMON_USER_APP_MAP} mp ON mp.user_id = u.id SET u.google_id = ? WHERE mp.app = ? AND mp.app_user_id = ? AND u.google_id IS NULL`,
    [googleId, COMMON_THIS_APP, appUserId],
  );
};
