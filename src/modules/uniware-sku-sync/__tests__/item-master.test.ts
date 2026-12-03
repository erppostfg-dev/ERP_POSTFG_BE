import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { parseItemMaster } from '../item-master';

/*
 * Uniware Item Master CSV (2026-12-02), no database: the fixture is an anonymised slice of the real export of
 * 2026-12-01 (erp-common-db/evidence/P0/uniware): real code shapes and column layout, made-up names / EANs / MRPs.
 */
const FIXTURE = path.join(__dirname, 'fixtures', 'item_master_slice.csv');
const HEADER = 'Product Code,Name,Category Code,Category Name,Brand,MRP,EAN,HSN CODE,Tax Type Code,GST Tax Type Code,Enabled,Type,Sku Type,SKU Category,Component Product Code,Component Quantity,Updated';

describe('Item Master CSV', () => {
  const master = parseItemMaster(new Uint8Array(fs.readFileSync(FIXTURE)));
  const item = (code: string) => master.items.find((i) => i.code === code)!;

  it('one item per SKU code; a BUNDLE row per part becomes the parts list', () => {
    expect(master.rows).toBe(23);
    expect(master.items).toHaveLength(20);
    expect(item('CMB498')).toMatchObject({ type: 'BUNDLE', enabled: true, components: [{ sku: 'MCaf40', qty: 1 }, { sku: 'MCaf41', qty: 2 }] });
    expect(item('MCFCOMB0498F0004').components).toEqual([{ sku: 'MCaf43', qty: 2 }, { sku: 'MCaf182', qty: 1 }]);
    expect(item('MCaf40').components).toEqual([]);
  });

  it('keeps the values as Uniware wrote them: blanks are empty, quoted commas / line breaks kept, Enabled as a flag', () => {
    expect(item('MCaf41')).toMatchObject({ name: '', mrp: '', ean: '', hsn: '', gstCode: '', brand: '', enabled: true });
    expect(item('MCaf43').name).toBe('Fixture Lip Balm, Vanilla');
    // the line break inside quotes is kept (CRLF when git checked the fixture out with Windows line ends)
    expect(item('MCaf182').name).toMatch(/^Fixture Body Lotion\r?\n300 ml$/);
    expect(item('MCaf42').enabled).toBe(false);
    expect(item('PMRAW137')).toMatchObject({ category: 'PACKAGING_MATERIAL', ean: 'PMRAW137', gstCode: '05' });
  });

  it('accepts text with a BOM; a part listed twice counts once; a bad quantity is 1', () => {
    const m = parseItemMaster(`\uFEFF${HEADER}\nB1,Combo,,,,,,,,18,true,BUNDLE,GOODS,-,P1,x,\nB1,Combo,,,,,,,,18,true,BUNDLE,GOODS,-,P1,3,\nb1,Combo,,,,,,,,18,true,BUNDLE,GOODS,-,P2,2,\n`);
    expect(m.items).toHaveLength(1);
    expect(m.items[0].components).toEqual([{ sku: 'P1', qty: 1 }, { sku: 'P2', qty: 2 }]);
  });

  it('refuses a file without the columns the sync needs', () => {
    expect(() => parseItemMaster('Product Code,Name\nX,Y\n')).toThrow(/columns missing: .*Enabled/);
    expect(() => parseItemMaster('')).toThrow(/cannot be used/);
  });
});
