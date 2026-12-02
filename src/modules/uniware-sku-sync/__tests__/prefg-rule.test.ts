import { describe, expect, it } from 'vitest';
import { PREFG_SKU_CLASS as C } from '../../../constants';
import { prefgClass } from '../prefg-rule';

/*
 * The Pre-FG SKU rule (owner, 2026-12-02), ported from erp-common-db/05_prefg_sku_rule.cjs: the same checks in the
 * same order (bundle, category, excluded word, code shape, market variant).
 */
const simple = (code: string, category = 'SINGLE') => prefgClass({ code, type: 'SIMPLE', category });

describe('Pre-FG SKU rule', () => {
  it('takes simple finished goods of a known code shape (case ignored)', () => {
    for (const code of ['MCaf40', '55MCaf40', '20SMCaf49', 'mcaf182', 'MCFMUBX0354F0050', 'MCFMUWB1F1', 'MCFGKIT2', 'HYPMUBX015F030', 'HYPMUWB0004F0010',
      'HYPFUBX1', 'HYPGKIT1', 'DNDMUBX0002F0250', 'DNDMUWB3', 'MGKIT2_BP']) {
      expect(simple(code), code).toBe(C.IN);
    }
  });

  it('leaves out bundles and packaging / dry categories first', () => {
    expect(prefgClass({ code: 'MCaf40', type: 'BUNDLE', category: 'SINGLE' })).toBe(C.OUT_BUNDLE);
    expect(simple('MCaf40', 'PACKAGING_MATERIAL')).toBe(C.OUT_CATEGORY);
    expect(simple('MCaf40', 'DRY')).toBe(C.OUT_CATEGORY);
    // exact category spelling, as the script compared it
    expect(simple('MCaf40', 'Packaging Material')).toBe(C.IN);
  });

  it('leaves out codes with an excluded word, before the shape check', () => {
    for (const code of ['CMB498', 'MCFCOMB0498F0004', 'Dry306', 'PMRAW137', 'RMRAW001', 'PMUBC041', 'PMM1', 'CDTG_KITBOX', 'KTBX1', 'HYPTBOX004',
      'MCaf1_STICKER', 'STKR2', 'MCaf_CARD', 'MERCH1', 'TOOL9', 'POUCH1', 'JKCorp_Shipper', 'SHPR1', 'TAPE1', 'TRAY1', 'CRTN1', 'BROCHURE1',
      'HYPTEST001F075', 'DUMMY1', 'MCaf40_BOX', 'HYPSCMB1']) {
      expect(simple(code), code).toBe(C.OUT_WORD);
    }
    // _BOX only at the end
    expect(simple('MCaf40_BOXSET')).toBe(C.IN);
  });

  it('sends codes of no known shape to review', () => {
    for (const code of ['MCFRAKHI001', 'num1', 'HYPMUBXA', 'XYZ123', 'MCaf']) expect(simple(code), code).toBe(C.REVIEW);
  });

  it('marks market / channel variants as market (after the shape check)', () => {
    for (const code of ['MCaf182_INT', 'MCaf40_NEPAL', 'MCaf40_GCC', 'MCaf40_UAE', 'MCaf40_offline', 'MCaf40_USA', 'MCaf40_USA_AMZ', 'MGKIT2_BP_INT', 'MCaf40_INT_N1']) {
      expect(simple(code), code).toBe(C.MARKET);
    }
    // not a market suffix
    expect(simple('MCaf40_INTENSE')).toBe(C.IN);
    // an excluded word wins over market
    expect(simple('250MCaf59_offline_Sticker')).toBe(C.OUT_WORD);
  });
});
