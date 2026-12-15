import { describe, expect, it } from 'vitest';
import { D2C_UNIWARE } from '../../../constants';
import { errorText } from '../uniware-transfers';
import { normCode, parseRefusals, refusalKindOf, vendorHintOf } from '../vendor-refusal';

/* Inward PO refusals about the vendor (2026-12-15): the two prod texts, as po_invoices.inward_po_error stores them. */

const SKU_TEXT = 'ITEM_NOT_CONFIGURED_TO_PURCHASE_FROM_VENDOR: Item not configured to purchase from vendor sku:MCFMUWB0401F0600';
const VENDOR_TEXT = 'INVALID_VENDOR_CODE: Vendor [HYP_B2B_MUM2] is not configured for the facility [KOL_WAREHOUSE]';
const refused = (items: Record<string, unknown>[]) => new Error(`${D2C_UNIWARE.CREATE_PO} refused: ${JSON.stringify(items)}`);

describe('parseRefusals / refusalKindOf', () => {
  it('the prod SKU text', () => {
    expect(parseRefusals(SKU_TEXT)).toEqual({ vendorCodes: [], skus: ['MCFMUWB0401F0600'] });
    expect(refusalKindOf(SKU_TEXT)).toBe('sku_catalog');
  });
  it('the prod vendor-code text', () => {
    expect(parseRefusals(VENDOR_TEXT)).toEqual({ vendorCodes: [{ vendor: 'HYP_B2B_MUM2', facility: 'KOL_WAREHOUSE' }], skus: [] });
    expect(refusalKindOf(VENDOR_TEXT)).toBe('vendor_code');
  });
  it('the same texts built the way the tool stores them (errorText of a refused create)', () => {
    const sku = errorText(refused([{ code: 1, message: 'ITEM_NOT_CONFIGURED_TO_PURCHASE_FROM_VENDOR', description: 'Item not configured to purchase from vendor sku:15MCaf225' }]));
    expect(sku).toBe('ITEM_NOT_CONFIGURED_TO_PURCHASE_FROM_VENDOR: Item not configured to purchase from vendor sku:15MCaf225');
    expect(parseRefusals(sku).skus).toEqual(['15MCaf225']);
    const vendor = errorText(refused([{ code: 2, message: 'INVALID_VENDOR_CODE', description: 'Vendor [HYP_B2B_MUM2] is not configured for the facility [KOL_WAREHOUSE]' }]));
    expect(vendor).toBe(VENDOR_TEXT);
    expect(refusalKindOf(vendor)).toBe('vendor_code');
  });
  it('message equal to description (X: X): counted once', () => {
    const t = 'Item not configured to purchase from vendor sku:A1: Item not configured to purchase from vendor sku:A1';
    expect(parseRefusals(t).skus).toEqual(['A1']);
  });
  it('two items joined by "; ", any case, underscores kept, duplicates (any case) dropped', () => {
    const t = `${SKU_TEXT}; ITEM: item NOT configured to purchase from VENDOR SKU: 15SMCaf369_WB; x: Item not configured to purchase from vendor sku:mcfmuwb0401f0600`;
    expect(parseRefusals(t).skus).toEqual(['MCFMUWB0401F0600', '15SMCaf369_WB']);
  });
  it('a vendor-code refusal wins over a SKU one in the same text', () => {
    expect(refusalKindOf(`${VENDOR_TEXT}; ${SKU_TEXT}`)).toBe('vendor_code');
  });
  it('other vendor texts / unrelated texts', () => {
    expect(refusalKindOf('INVALID_VENDOR: something else')).toBe('other_vendor');
    expect(refusalKindOf('no answer from Uniware: timeout')).toBeNull();
    expect(refusalKindOf(null)).toBeNull();
    expect(parseRefusals('')).toEqual({ vendorCodes: [], skus: [] });
  });
});

describe('vendorHintOf', () => {
  const list = [{ code: 'HYP_B2B_MUM2_', enabled: true }, { code: 'HYP_B2B_GGN_', enabled: true }, { code: 'OLD_V', enabled: false }, { code: 'REVE', enabled: true }];
  it('normCode drops case and non-alphanumerics', () => {
    expect(normCode('HYP_B2B_MUM2_')).toBe('hypb2bmum2');
  });
  it('MUM2 vs MUM2_: did you mean', () => {
    expect(vendorHintOf('HYP_B2B_MUM2', 'HYP_B2B_MUM2', list, 'KOL_WAREHOUSE')).toBe('route says HYP_B2B_MUM2, did you mean HYP_B2B_MUM2_?');
  });
  it('exact (any case) and enabled: now set up', () => {
    expect(vendorHintOf('reve', 'reve', list, 'KOL_WAREHOUSE')).toBe('REVE is now set up at KOL_WAREHOUSE: press Create again');
  });
  it('exact but disabled', () => {
    expect(vendorHintOf('OLD_V', 'OLD_V', list, 'KOL_WAREHOUSE')).toBe('OLD_V is disabled at KOL_WAREHOUSE: enable it in Uniware');
  });
  it('the route was changed to a code the warehouse has', () => {
    expect(vendorHintOf('WRONG_CODE_X', 'HYP_B2B_GGN_', list, 'KOL_WAREHOUSE')).toBe('route now says HYP_B2B_GGN_ (set up at KOL_WAREHOUSE): press Create again');
  });
  it('no list read yet', () => {
    expect(vendorHintOf('X1', 'X1', null, 'KOL_WAREHOUSE')).toBe("add X1 at KOL_WAREHOUSE in Uniware by hand, or fix the route's vendor code");
  });
  it('no near match', () => {
    expect(vendorHintOf('COMPLETELY_OTHER', 'COMPLETELY_OTHER', list, 'KOL_WAREHOUSE')).toBe('COMPLETELY_OTHER is not a supplier at KOL_WAREHOUSE: add it in Uniware by hand');
  });
});
