import { describe, expect, it } from 'vitest';
import { parseVendorCatalog } from '../vendor-catalog';

/* A vendor's list at a warehouse from the Vendor Item Master export (2026-12-15; real header of the probe). */

const REAL = [
  'Vendor Code,Vendor SkuCode,Product Code,Enabled',
  'Test_Vendor,TEST_UNICOM1,TEST_UNICOM1,true',
  'Test_Vendor,HYPMUBX0016F030,HYPMUBX0055F0200,true',
  'test_vendor,Mcaf407,Mcaf407,false',
  'Test_Vendor,MCaf302,MCaf302,false',
  'Test_Vendor,MCaf302_B,MCaf302,true',
  'REVE,50MCaf41_WB,50MCaf41_WB,true',
].join('\n');

describe('parseVendorCatalog', () => {
  it('real header: the vendor (any case) on Product Code, not the Vendor SkuCode', () => {
    const c = parseVendorCatalog(REAL, 'TEST_VENDOR');
    expect(c.rows).toBe(5);
    expect([...c.present].sort()).toEqual(['hypmubx0055f0200', 'mcaf302', 'mcaf407', 'test_unicom1']);
    expect(c.present.has('hypmubx0016f030')).toBe(false);
    expect(c.present.has('50mcaf41_wb')).toBe(false);
    expect(c.hasEnabled).toBe(true);
  });
  it('switched off = every row of that product off (one on row keeps it on)', () => {
    const c = parseVendorCatalog(REAL, 'Test_Vendor');
    expect([...c.disabled]).toEqual(['mcaf407']);
  });
  it('a BOM, header variants, no Enabled column', () => {
    const BOM = String.fromCharCode(0xfeff);
    const c = parseVendorCatalog(`${BOM}vendor code,Item Type SKU\nV1,A\nV1,b\n`, 'v1');
    expect([...c.present]).toEqual(['a', 'b']);
    expect(c.hasEnabled).toBe(false);
    expect(c.disabled.size).toBe(0);
    const bytes = new TextEncoder().encode(`${BOM}Vendor Code,ItemTypeSku,Enabled\r\nV1,X,false\r\n`);
    expect([...parseVendorCatalog(bytes, 'V1').disabled]).toEqual(['x']);
  });
  it('no vendor or product column: refused', () => {
    expect(() => parseVendorCatalog('Vendor Code,Vendor SkuCode\nV1,A\n', 'V1')).toThrow(/no Product Code column/);
    expect(() => parseVendorCatalog('Code,Product Code\nV1,A\n', 'V1')).toThrow(/no Vendor Code column/);
    expect(() => parseVendorCatalog('', 'V1')).toThrow();
  });
});
