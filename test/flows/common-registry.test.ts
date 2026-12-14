import type { EntityManager } from 'typeorm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MASTER_SOURCE } from '../../src/constants';
import {
  ensureCommonFacility, ensureCommonSku, refreshLocalUserFromRegistry, registerAppUser, updateRegistryUserName,
} from '../../src/modules/common/registry';
import { planMasterLoad } from '../../src/modules/masters/master-load.service';
import { api, loginAs } from '../helpers/auth';
import { closeDb, count, db, insert, resetDb, rows } from '../helpers/db';
import { covers } from '../helpers/routes';

/*
 * Shared registry, Release A (2026-12-02): the helpers against the test database (INSERT first, read back on the code /
 * email key, conflicts thrown) and the places that register: sign-in (lazy backfill + the registry's name), the Users
 * page (add / rename), Masters Add PEP SKU, masters:load facilities (and its refused code rename).
 */
covers(['POST /admin/users', 'PATCH /admin/users/:id', 'POST /masters/pep-skus']);

afterAll(closeDb);
beforeEach(resetDb);

const tx = async <T>(fn: (m: EntityManager) => Promise<T>): Promise<T> => (await db()).transaction(fn);

describe('registry helpers', () => {
  it('ensureCommonSku: new code registered (postfg_has); a code Pre-FG made is reused as it is (case ignored); test codes stay out', async () => {
    const prefg = await insert('common_skus', { sku_code: 'MCaf40', product_name: 'From Pre-FG', prefg_has: 1, created_by_app: 'prefg' });
    const same = await tx((m) => ensureCommonSku(m, 'mcaf40', { productName: 'Ours' }));
    expect(same).toBe(prefg);
    expect(await rows('SELECT product_name, prefg_has, postfg_has FROM common_skus WHERE id = ?', [prefg])).toEqual([{ product_name: 'From Pre-FG', prefg_has: 1, postfg_has: 1 }]);
    const fresh = await tx((m) => ensureCommonSku(m, 'NEW1', { productName: 'New one' }));
    expect(typeof fresh).toBe('number');
    expect(await rows('SELECT sku_code, product_name, postfg_has, created_by_app FROM common_skus WHERE id = ?', [fresh]))
      .toEqual([{ sku_code: 'NEW1', product_name: 'New one', postfg_has: 1, created_by_app: 'postfg' }]);
    expect(await tx((m) => ensureCommonSku(m, 'TEST_UNICOM1'))).toBeNull();
    expect(await count('common_skus')).toBe(2);
  });

  it('ensureCommonFacility: codes are case-sensitive; TEST_FACILITY is registered', async () => {
    const main = await tx((m) => ensureCommonFacility(m, 'MUM_WAREHOUSE2', { name: 'Main' }));
    const child = await tx((m) => ensureCommonFacility(m, 'MUM_Warehouse2', { name: 'Child' }));
    expect(child).not.toBe(main);
    expect(await tx((m) => ensureCommonFacility(m, 'MUM_WAREHOUSE2'))).toBe(main);
    expect(await tx((m) => ensureCommonFacility(m, 'TEST_FACILITY'))).toEqual(expect.any(Number));
    expect(await count('common_facilities')).toBe(3);
  });

  it('registerAppUser: person + link; a known email keeps the registry name; the same link again is fine; another link is refused', async () => {
    const a = await insert('users', { name: 'Ravi', email: 'ravi@mcaffeine.com' });
    const ra = await tx((m) => registerAppUser(m, a, ' Ravi@McAffeine.com ', 'Ravi'));
    expect(await rows('SELECT email, name FROM common_users WHERE id = ?', [ra])).toEqual([{ email: 'ravi@mcaffeine.com', name: 'Ravi' }]);
    expect(await tx((m) => registerAppUser(m, a, 'ravi@mcaffeine.com', 'Ravi K'))).toBe(ra);
    expect(await rows('SELECT name FROM common_users WHERE id = ?', [ra])).toEqual([{ name: 'Ravi' }]);
    // our users row a is linked to ra: linking it to another person is a conflict, never overwritten
    await expect(tx((m) => registerAppUser(m, a, 'other@mcaffeine.com', 'Other'))).rejects.toMatchObject({ code: 'COMMON_USER_MAP_CONFLICT' });
    // ra is linked to a: another of our rows with the same email is a conflict too
    const b = await insert('users', { name: 'Ravi 2', email: 'ravi2@mcaffeine.com' });
    await expect(tx((m) => registerAppUser(m, b, 'ravi@mcaffeine.com', 'Ravi'))).rejects.toMatchObject({ code: 'COMMON_USER_MAP_CONFLICT' });
    expect(await count('common_user_app_map')).toBe(1);
  });

  it('the registry owns the name: refreshLocalUserFromRegistry / updateRegistryUserName', async () => {
    const a = await insert('users', { name: 'Old', email: 'old@mcaffeine.com' });
    await tx((m) => registerAppUser(m, a, 'old@mcaffeine.com', 'Old'));
    await rows("UPDATE common_users SET name = 'Registry Name'");
    expect(await tx((m) => refreshLocalUserFromRegistry(m, a))).toBe(true);
    expect(await rows('SELECT name FROM users WHERE id = ?', [a])).toEqual([{ name: 'Registry Name' }]);
    expect(await tx((m) => refreshLocalUserFromRegistry(m, a))).toBe(false);
    expect(await tx((m) => updateRegistryUserName(m, a, 'Renamed'))).toBe(true);
    expect(await rows('SELECT name FROM common_users')).toEqual([{ name: 'Renamed' }]);
    // not linked: nothing
    const b = await insert('users', { name: 'B', email: 'b@mcaffeine.com' });
    expect(await tx((m) => refreshLocalUserFromRegistry(m, b))).toBe(false);
  });
});

describe('callers', () => {
  it('sign-in registers a person not linked yet (lazy backfill), takes the registry name, fills the registry Google id', async () => {
    await insert('common_users', { email: 'known@mcaffeine.com', name: 'Name From Registry' });
    const who = await loginAs('admin', { email: 'known@mcaffeine.com' });
    const [reg] = await rows<{ id: number; google_id: string | null }>("SELECT id, google_id FROM common_users WHERE email = 'known@mcaffeine.com'");
    expect(reg.google_id).toMatch(/^g-\d+$/);
    expect(await rows('SELECT user_id FROM common_user_app_map WHERE app = ? AND app_user_id = ?', ['postfg', who.userId])).toEqual([{ user_id: reg.id }]);
    expect(await rows('SELECT name FROM users WHERE id = ?', [who.userId])).toEqual([{ name: 'Name From Registry' }]);
    // a second sign-in changes nothing
    await loginAs('admin');
    expect(await count('common_user_app_map')).toBe(2);
  });

  it('Users page: adding a person registers them; a rename is written to the registry', async () => {
    const admin = await loginAs('admin');
    const res = await api().post('/api/v1/admin/users').set('Cookie', admin.cookie).send({ email: 'new.person@mcaffeine.com', name: 'New Person', roles: [], sendEmail: false }).expect(200);
    const id = Number(res.body.data.id);
    expect(await rows('SELECT u.name FROM common_users u JOIN common_user_app_map mp ON mp.user_id = u.id WHERE mp.app = ? AND mp.app_user_id = ?', ['postfg', id]))
      .toEqual([{ name: 'New Person' }]);
    await api().patch(`/api/v1/admin/users/${id}`).set('Cookie', admin.cookie).send({ name: 'New Name' }).expect(200);
    expect(await rows("SELECT name FROM common_users WHERE email = 'new.person@mcaffeine.com'")).toEqual([{ name: 'New Name' }]);
  });

  it('Masters Add PEP SKU registers the code first and links it (common_sku_id)', async () => {
    const admin = await loginAs('admin');
    await api().post('/api/v1/masters/pep-skus').set('Cookie', admin.cookie).send({
      pepCode: 'MCAFF_REG_1', productName: 'Registry SKU', brand: 'mCaffeine', productType: 'SIMPLE', mrp: 299, gstTaxType: '18', eanCode: '8906000000024',
      hsnCode: '33049990', lengthMm: 10, widthMm: 10, heightMm: 10, weightG: 50, shelfLife: 365, isActive: true,
    }).expect(201);
    const [s] = await rows<{ common_sku_id: string; id: string }>("SELECT s.common_sku_id, c.id FROM master_skus s JOIN common_skus c ON c.sku_code = s.pep_code WHERE s.pep_code = 'MCAFF_REG_1'");
    expect(s.common_sku_id).toBe(String(s.id));
  });

  it('masters:load registers facilities and refuses a code rename (--set-code)', async () => {
    const ds = await db();
    const plan = await planMasterLoad(ds, 'facility', ['facility', 'name'], [{ facility: 'GGN_WAREHOUSE', name: 'Gurgaon' }], { source: MASTER_SOURCE.MANUAL });
    await ds.transaction((m) => plan.apply(m));
    const [f] = await rows<{ common_facility_id: number; cid: number }>("SELECT f.common_facility_id, c.id cid FROM master_facilities f JOIN common_facilities c ON c.code = f.code WHERE f.code = 'GGN_WAREHOUSE'");
    expect(f.common_facility_id).toBe(f.cid);
    await expect(planMasterLoad(ds, 'facility', ['facility', 'aliases'], [{ facility: 'GGN_WAREHOUSE_NEW', aliases: 'GGN_WAREHOUSE' }], { source: MASTER_SOURCE.MANUAL, setCode: true }))
      .rejects.toThrow(/code renames go through erp-common-db\/rename_code\.sql/);
  });
});
