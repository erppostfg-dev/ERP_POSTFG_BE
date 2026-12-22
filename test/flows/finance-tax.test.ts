import { describe, expect, it } from 'vitest';
import { financeTax } from '../../src/modules/po-review/line-items.service';

/*
 * Finance verification columns (2026-12-22, PM): IGST when the states differ (full rate), CGST + SGST half each in the
 * same state; PU / PO value with and without GST from our billed value. PURE.
 */
describe('financeTax', () => {
  it('different states = IGST full rate', () => {
    expect(financeTax({ fromState: 'Maharashtra', toState: 'Haryana', gst: 18, poValue: 1180, chargedQty: 10 }))
      .toMatchObject({ igst: 18, cgst: 0, sgst: 0, puWithTax: 118, puWithoutTax: 100, poValueWithTax: 1180, poValueWithoutTax: 1000, gaps: [] });
  });
  it('same state (spelling ignored) = CGST + SGST half each', () => {
    expect(financeTax({ fromState: 'West Bengal', toState: 'west  bengal', gst: 5, poValue: 105, chargedQty: 1 }))
      .toMatchObject({ igst: 0, cgst: 2.5, sgst: 2.5, puWithoutTax: 100 });
  });
  it('a missing state or GST leaves the split empty and says why', () => {
    const r = financeTax({ fromState: null, toState: 'Delhi', gst: null, poValue: 100, chargedQty: 0 });
    expect(r).toMatchObject({ igst: null, cgst: null, sgst: null, puWithTax: null, poValueWithoutTax: null });
    expect(r.gaps).toEqual(['Warehouse state missing', 'GST % unknown']);
  });
});
