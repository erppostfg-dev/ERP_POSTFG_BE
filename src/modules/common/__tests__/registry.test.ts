import { describe, expect, it } from 'vitest';
import { duplicateKeyOf, isExcludedSkuCode } from '../registry';

/*
 * The registry helpers' pure parts (2026-12-02, Release A), no database: which unique key an ER_DUP_ENTRY names (the
 * helpers read the existing row only for the code / email key; any other duplicate is thrown) and the excluded test
 * codes. The database paths are in test/flows/common-registry.test.ts.
 */
describe('registry helpers', () => {
  it('names the unique key of a duplicate, from mysql2 or TypeORM errors, with or without the table name', () => {
    const mysql = Object.assign(new Error("Duplicate entry 'MCaf40' for key 'common_skus.uq_common_skus_code'"), { code: 'ER_DUP_ENTRY' });
    expect(duplicateKeyOf(mysql)).toBe('uq_common_skus_code');
    const typeorm = Object.assign(new Error('x'), { driverError: { code: 'ER_DUP_ENTRY', sqlMessage: "Duplicate entry '8906' for key 'uq_common_skus_ean'" } });
    expect(duplicateKeyOf(typeorm)).toBe('uq_common_skus_ean');
    const pk = Object.assign(new Error("Duplicate entry 'postfg-5' for key 'common_user_app_map.PRIMARY'"), { code: 'ER_DUP_ENTRY' });
    expect(duplicateKeyOf(pk)).toBe('PRIMARY');
    expect(duplicateKeyOf(Object.assign(new Error('lock wait'), { code: 'ER_LOCK_WAIT_TIMEOUT' }))).toBeNull();
    expect(duplicateKeyOf(null)).toBeNull();
  });

  it('keeps the owner\'s test SKU codes out, ignoring case', () => {
    for (const c of ['test', 'TEST', ' Test ', 'TEST_UNICOM1', 'test_unicom1', 'HYPTEST001F075', 'HYPTEST002F075']) expect(isExcludedSkuCode(c), c).toBe(true);
    for (const c of ['MCaf40', 'TEST_FACILITY', 'HYPTEST003F075', 'tester']) expect(isExcludedSkuCode(c), c).toBe(false);
  });
});
