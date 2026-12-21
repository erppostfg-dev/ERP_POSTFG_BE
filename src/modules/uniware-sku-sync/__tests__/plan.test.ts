import { describe, expect, it } from 'vitest';
import type { ItemMasterItem } from '../item-master';
import { brandKey, brandOf, gstRateOf, parseMrp, planSync, PlanInput, PostfgSku, RegistrySku, summaryOf, taxKey, validEan } from '../plan';

/*
 * The Uniware SKU sync's rules (2026-12-02, owner), no database: planSync on small hand-made states. The seeds of
 * common_tax_class_map / common_brand_aliases are the migration's (CommonRegistry).
 */
const TAX: [string, number][] = [['18', 18], ['05', 5], ['5', 5], ['12', 12], ['3', 3], ['03', 3], ['GST2_5', 2.5], ['DEFAULT_GST', 18]];
const BRANDS: [string, string][] = [
  ['mCaffeine', 'mCaffeine'], ['MCAFFEIENE', 'mCaffeine'], ['Mcaffiene', 'mCaffeine'], ['Shades', 'mCaffeine'], ['MCAFFEINE SHADES', 'mCaffeine'], ['Hyphen', 'Hyphen'],
  ['Fien', 'Fien'], ['FEIN', 'Fien'], ['FIEN by mCaffeine', 'Fien'], ['DND', 'DND'], ['Drip N Dip', 'DND'],
];
const taxMap = new Map(TAX.map(([c, r]) => [taxKey(c), r]));
const brandMap = new Map(BRANDS.map(([a, b]) => [brandKey(a), b]));

const item = (code: string, o: Partial<ItemMasterItem> = {}): ItemMasterItem => ({
  code, name: `Name ${code}`, categoryCode: 'SINGLE', category: 'SINGLE', brand: 'mCaffeine', mrp: '100.00', ean: '', hsn: '33049990', taxTypeCode: '',
  gstCode: '18', enabled: true, type: 'SIMPLE', skuType: 'GOODS', skuCategory: 'MAIN', updated: '', components: [], ...o,
});
const reg = (id: number, code: string, o: Partial<RegistrySku> = {}): RegistrySku => ({
  id, code, productName: `Name ${code}`, mrp: 100, ean: null, hsn: '33049990', gstRate: 18, enabled: true, type: 'SIMPLE', category: 'SINGLE', brand: 'mCaffeine', postfgHas: true, ...o,
});
const sku = (id: string, code: string, o: Partial<PostfgSku> = {}): PostfgSku => ({
  id, code, productName: `Name ${code}`, mrp: 100, ean: null, hsn: '33049990', gstTaxType: '18', brand: 'mCaffeine', isActive: true, commonSkuId: null, ...o,
});
const plan = (o: Partial<PlanInput>) => planSync({ items: [], registry: [], skus: [], taxMap, brandMap, split1: new Map(), prefgCodes: null, ...o });

describe('small rules', () => {
  it('MRP: a number >= 0, else null', () => {
    expect(parseMrp('449.00')).toBe(449);
    expect(parseMrp('1,299.50')).toBe(1299.5);
    expect(parseMrp('')).toBeNull();
    expect(parseMrp('abc')).toBeNull();
    expect(parseMrp('-5')).toBeNull();
  });

  it('EAN: 8, 12, 13 or 14 digits only', () => {
    for (const e of ['12345678', '123456789012', '8906129573963', '18906129573963']) expect(validEan(e), e).toBe(true);
    for (const e of ['1234567', '1234567890', '12345678901', '123456789012345', 'PMRAW137', '890612957396A', '8906 12957396']) expect(validEan(e), e).toBe(false);
  });

  it('GST: Uniware code -> rate by the map (case ignored); blank / unknown are named', () => {
    expect(gstRateOf('18', taxMap)).toBe(18);
    expect(gstRateOf('05', taxMap)).toBe(5);
    expect(gstRateOf('gst2_5', taxMap)).toBe(2.5);
    expect(gstRateOf('DEFAULT_GST', taxMap)).toBe(18);
    expect(gstRateOf(' ', taxMap)).toBe('blank');
    expect(gstRateOf('28', taxMap)).toBe('unmapped');
  });

  it('brand: aliases compared ignoring case and accents (utf8mb4_0900_ai_ci)', () => {
    for (const b of ['MCAFFEINE', 'mcaffeine', 'Mcaffeine', 'mCaffeine', 'MCaffeine']) expect(brandOf(b, brandMap), b).toEqual({ brand: 'mCaffeine' });
    expect(brandOf('HYPHEN', brandMap)).toEqual({ brand: 'Hyphen' });
    expect(brandOf('FEIN', brandMap)).toEqual({ brand: 'Fien' });
    expect(brandOf('Drip N Dip', brandMap)).toEqual({ brand: 'DND' });
    expect(brandOf('Shades', brandMap)).toEqual({ brand: 'mCaffeine' });
    expect(brandOf('mCafféine', brandMap)).toEqual({ brand: 'mCaffeine' });
    expect(brandOf('', brandMap)).toBe('blank');
    expect(brandOf('Unknownbrand', brandMap)).toBe('unmapped');
  });
});

describe('planSync', () => {
  it('a blank never clears: registry and master_skus keep their values, each listed', () => {
    const p = plan({
      items: [item('A1', { name: '', mrp: '', ean: '', hsn: '', gstCode: '', brand: '' })],
      registry: [reg(1, 'A1', { ean: '8906129573963', gstRate: 5 })],
      skus: [sku('11', 'A1', { ean: '8906129573963', gstTaxType: '05', brand: 'mCaffeine' })],
    });
    expect(p.registryUpdates).toEqual([]);
    expect(p.skuUpdates).toEqual([]);
    const kept = p.report.blankKept.items.map((b) => `${b.where}:${b.field}`).sort();
    expect(kept).toEqual(['postfg:ean_code', 'postfg:gst_tax_type', 'postfg:hsn_code', 'postfg:mrp', 'postfg:product_name',
      'registry:ean', 'registry:gst_rate', 'registry:hsn_code', 'registry:mrp', 'registry:product_name'].sort());
    expect(p.report.gstUnmapped.items).toEqual([{ code: 'A1', gstCode: '' }]);
    expect(p.report.brandUnmapped.items).toEqual([{ code: 'A1', brand: '' }]);
  });

  it('Uniware values win when given: registry + master_skus fields, brand canonical, GST raw in master_skus and as a rate in the registry', () => {
    const p = plan({
      items: [item('A1', { name: 'New name', mrp: '499.00', ean: '8906129573963', hsn: '33049991', gstCode: 'GST2_5', brand: 'HYPHEN', category: 'COMBO' })],
      registry: [reg(1, 'A1')],
      skus: [sku('11', 'A1')],
    });
    expect(p.registryUpdates).toEqual([{ id: 1, code: 'A1', set: {
      product_name: 'New name', mrp: 499, ean_code: '8906129573963', hsn_code: '33049991', gst_rate: 2.5, uniware_category: 'COMBO', uniware_brand: 'Hyphen',
    } }]);
    expect(p.skuUpdates[0].set).toEqual({
      product_name: 'New name', mrp: 499, ean_code: '8906129573963', hsn_code: '33049991', gst_tax_type: '2.5', // brand_name: code rule, already mCaffeine
    });
    expect(p.linkCodes).toEqual(['A1']);
  });

  it('registry uniware_brand: canonical for new and existing rows; a blank or unknown brand keeps what the registry has', () => {
    const p = plan({
      items: [item('A1', { brand: 'MCAFFEINE SHADES' }), item('A2', { brand: '' }), item('A3', { brand: 'Nope' }), item('N1', { brand: 'FEIN' })],
      registry: [reg(1, 'A1', { brand: null }), reg(2, 'A2', { brand: 'Hyphen' }), reg(3, 'A3', { brand: 'DND' })],
    });
    expect(p.registryUpdates).toEqual([{ id: 1, code: 'A1', set: { uniware_brand: 'mCaffeine' } }]);
    expect(p.registryInserts.map((r) => [r.code, r.values.uniware_brand])).toEqual([['N1', 'Fien']]);
  });

  it('EAN: an invalid one or one another SKU holds stays out of the registry (listed); master_skus takes Uniware\'s', () => {
    const p = plan({
      items: [
        item('A1', { ean: 'PMRAW137' }),
        item('A2', { ean: '8906129573963' }), // held by B1
        item('A3', { ean: '8906129571921' }),
        item('A4', { ean: '8906129571921' }), // same as A3 in this file
        item('B1', { ean: '8906129573963' }),
      ],
      registry: [reg(9, 'B1', { ean: '8906129573963' })],
      skus: [sku('21', 'A2', { ean: null })],
    });
    const added = Object.fromEntries(p.registryInserts.map((r) => [r.code, r.values.ean_code]));
    expect(added).toEqual({ A1: null, A2: null, A3: '8906129571921', A4: null });
    expect(p.report.eanRejected.items).toEqual([
      { code: 'A1', ean: 'PMRAW137', why: 'invalid' },
      { code: 'A2', ean: '8906129573963', why: 'taken', heldBy: 'b1' },
      { code: 'A4', ean: '8906129571921', why: 'taken', heldBy: 'a3' },
    ]);
    // master_skus.ean_code is not unique: Uniware's value
    expect(p.skuUpdates.find((u) => u.code === 'A2')!.set.ean_code).toBe('8906129573963');
    // B1 keeps its own EAN: no change
    expect(p.registryUpdates.find((u) => u.code === 'B1')).toBeUndefined();
  });

  it('an EAN freed in this run is not given to another SKU in the same run', () => {
    const p = plan({
      items: [item('A1', { ean: '8906129573963' }), item('B1', { ean: '8906129571921' })],
      registry: [reg(1, 'A1', { ean: '8906129571921' }), reg(2, 'B1', { ean: '8906129573963' })],
    });
    expect(p.registryUpdates).toEqual([]);
    expect(p.report.eanRejected.count).toBe(2);
  });

  it('Post-FG brand = the code rule (owner 2026-12-17): HYP Hyphen, DND DND, else mCaffeine; Uniware brand only in the registry', () => {
    const p = plan({
      items: [item('HYPX1', { brand: 'mCaffeine' }), item('DNDX1', { brand: 'Drip N Dip' }), item('MCaf349', { brand: 'FIEN' }), item('NEW1', { brand: 'HYPHEN' })],
      skus: [sku('21', 'HYPX1', { brand: 'mCaffeine' }), sku('22', 'DNDX1', { brand: 'Drip N Dip' }), sku('23', 'MCaf349', { brand: 'Fien' })],
    });
    const brandOf = (code: string) => p.skuUpdates.find((u) => u.code === code)?.set.brand_name;
    expect(brandOf('HYPX1')).toBe('Hyphen');
    expect(brandOf('DNDX1')).toBe('DND');
    expect(brandOf('MCaf349')).toBeUndefined(); // Uniware says Fien: stays Fien (2026-12-21), no change
    expect(p.skuInserts.find((i) => i.code === 'NEW1')?.row.brand_name).toBe('mCaffeine');
  });

  it('GST / brand unmapped: the rate and brand are kept, listed', () => {
    const p = plan({
      items: [item('A1', { gstCode: '28', brand: 'Unknownbrand' })],
      registry: [reg(1, 'A1', { gstRate: 12 })],
      skus: [sku('11', 'A1', { gstTaxType: '12', brand: 'mCaffeine' })],
    });
    expect(p.registryUpdates).toEqual([]);
    // an unmapped GST code and an unknown brand both keep the current values
    expect(p.skuUpdates).toEqual([]);
    expect(p.report.gstUnmapped.items).toEqual([{ code: 'A1', gstCode: '28' }]);
    expect(p.report.brandUnmapped.items).toEqual([{ code: 'A1', brand: 'Unknownbrand' }]);
  });

  it('disabled in Uniware: an existing SKU is switched off (enabled switches it on); a new one is not added', () => {
    const p = plan({
      items: [item('A1', { enabled: false }), item('A2', { enabled: true }), item('N1', { enabled: false }), item('N2', { type: 'BUNDLE', components: [{ sku: 'A1', qty: 1 }] })],
      registry: [reg(1, 'A1'), reg(2, 'A2', { enabled: false })],
      skus: [sku('11', 'A1', { isActive: true }), sku('12', 'A2', { isActive: false })],
    });
    expect(p.skuUpdates.map((u) => [u.code, u.set.is_active])).toEqual([['A1', 0], ['A2', 1]]);
    expect(p.report.skusDeactivated.items).toEqual(['A1']);
    expect(p.report.skusActivated.items).toEqual(['A2']);
    expect(p.registryUpdates.map((u) => [u.code, u.set.uniware_enabled])).toEqual([['A1', 0], ['A2', 1]]);
    // N1 disabled: registry only; N2 (a bundle, enabled): added, as a combo
    expect(p.registryInserts.map((r) => r.code)).toEqual(['N1', 'N2']);
    expect(p.skuInserts.map((s) => [s.code, s.row.is_active, s.row.product_type])).toEqual([['N2', 1, 'Combo']]);
    expect(p.report.notAddedDisabled.items).toEqual(['N1']);
  });

  it('test codes are left out entirely; SKUs of ours missing from the export are listed only', () => {
    const p = plan({
      items: [item('TEST_UNICOM1'), item('Test'), item('A1')],
      skus: [sku('11', 'A1'), sku('12', 'GONE1'), sku('13', 'HYPTEST001F075')],
    });
    expect(p.report.excluded.items).toEqual(['TEST_UNICOM1', 'Test']);
    expect(p.registryInserts.map((r) => r.code)).toEqual(['A1']);
    expect(p.skuInserts).toEqual([]);
    expect(p.report.missingFromExport.items).toEqual(['GONE1']);
  });

  it('combos: a Split1 combo takes Uniware\'s parts when they differ; parts missing here leave it; others are listed', () => {
    const p = plan({
      items: [
        item('CMB1', { type: 'BUNDLE', components: [{ sku: 'p1', qty: 1 }, { sku: 'P2', qty: 2 }] }),
        item('CMB2', { type: 'BUNDLE', components: [{ sku: 'P1', qty: 1 }, { sku: 'P9', qty: 1 }] }),
        item('CMB3', { type: 'BUNDLE', components: [{ sku: 'P1', qty: 1 }] }),
        item('CMB4', { type: 'BUNDLE', components: [{ sku: 'P1', qty: 1 }] }),
        item('P1'), item('P2'),
      ],
      skus: [sku('1', 'CMB1'), sku('2', 'CMB2'), sku('3', 'CMB4'), sku('4', 'P1'), sku('5', 'P2')],
      split1: new Map([['cmb1', [{ sku: 'P1', qty: 1 }, { sku: 'P3', qty: 1 }]], ['cmb2', [{ sku: 'P1', qty: 2 }]], ['cmb4', [{ sku: 'P1', qty: 1 }]]]),
    });
    expect(p.combos).toEqual([{ combo: 'CMB1', old: [{ sku: 'P1', qty: 1 }, { sku: 'P3', qty: 1 }], new: [{ sku: 'P1', qty: 1 }, { sku: 'P2', qty: 2 }] }]);
    expect(p.report.combosChanged.items).toEqual([{ combo: 'CMB1', old: 'P1 x1, P3 x1', new: 'P1 x1, P2 x2' }]);
    expect(p.report.combosLeft.items).toEqual([{ combo: 'CMB2', why: 'not in master_skus: P9' }]);
    // CMB3: not a Split1 combo (listed); CMB4: same parts (nothing)
    expect(p.report.bundlesNotInSplit1.items).toEqual(['CMB3']);
  });

  it('Pre-FG report: enabled "in" items Pre-FG lacks, and enabled unknown shapes to review', () => {
    const p = plan({
      items: [item('MCaf40'), item('MCaf41'), item('MCaf42', { enabled: false }), item('MCaf182_INT'), item('MCFRAKHI001'), item('CMB498', { type: 'BUNDLE' })],
      prefgCodes: new Set(['mcaf40']),
    });
    expect(p.report.prefg!.missing.items.map((x) => x.code)).toEqual(['MCaf41']);
    expect(p.report.prefg!.review.items.map((x) => x.code)).toEqual(['MCFRAKHI001']);
    expect(plan({ items: [item('MCaf41')] }).report.prefg).toBeNull();
  });

  it('summary counts the plan', () => {
    const p = plan({ items: [item('A1'), item('N1')], registry: [reg(1, 'A1', { mrp: 1 })], skus: [sku('11', 'A1', { mrp: 1 })] });
    expect(summaryOf(p)).toMatchObject({ items: 2, registryAdded: 1, registryUpdated: 1, skusAdded: 1, skusUpdated: 1 });
  });
});
