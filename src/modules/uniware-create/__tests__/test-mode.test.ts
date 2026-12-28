import { afterEach, describe, expect, it } from 'vitest';
import { env, uniwareTestAllowed } from '../../../config/env';
import { UNIWARE_CSV } from '../../../constants';
import { buildCreateRequest } from '../payload';
import { sentUnits, testCodeOf, testReport, toTestPayload, uniwareUnits } from '../test-mode';

/* Dev-only Uniware test mode (2026-12-22, branch dev-uniware-test): test facility / channel, TEST- codes, both shapes, unit read-back. */
const csv = (rows: Record<string, string>[]) => [UNIWARE_CSV.HEADERS.join(','), ...rows.map((o) => UNIWARE_CSV.HEADERS.map((h) => o[h] ?? '').join(','))].join('\r\n');
const line = (sku: string, qty: number) => ({
  'Sales Order Code': 'erp_ins_20261221113', 'Display Sales Order Code': 'INST-2026-0007', Channel: 'OTHER_B2B', 'Sale Order Item Code': sku,
  'Shipping Method': 'STD', 'Item SKU Code': sku, 'Selling Price': '319.20', Quantity: String(qty), 'Customer Code': 'Beautiful_410210_MH',
  'Facility Code': 'MUM_WAREHOUSE2', 'PO Date': '2026-12-21',
});
const ORDER = csv([line('HYPMUBX023F010', 6), line('HYPMUBX012F100', 2), line('HYPMUBX005F010', 4)]);
const was = { ...env.uniwareTest };

afterEach(() => { Object.assign(env.uniwareTest, was); });

describe('Uniware test mode', () => {
  it('can never be on with the prod database', () => {
    expect(['mcaff_postfg_prod', 'MCAFF_POSTFG_PROD'].map(uniwareTestAllowed)).toEqual([false, false]);
    expect(uniwareTestAllowed('mcaff_postfg_dev')).toBe(true);
  });

  it('both shapes carry every unit: SKU + qty (3 rows) and one row per unit (12 rows)', () => {
    const qty = buildCreateRequest(ORDER, null, { perUnit: true, shape: 'quantity' }).request!.payload;
    const per = buildCreateRequest(ORDER, null, { shape: 'perUnit' }).request!.payload;
    expect((qty.saleOrder.saleOrderItems as unknown[]).length).toBe(3);
    expect((per.saleOrder.saleOrderItems as unknown[]).length).toBe(12);
    expect([...sentUnits(qty)]).toEqual([['HYPMUBX023F010', 6], ['HYPMUBX012F100', 2], ['HYPMUBX005F010', 4]]);
    expect([...sentUnits(per)]).toEqual([...sentUnits(qty)]);
  });

  it('moves the order to the test facility / channel under a TEST- code; the customer only when one is set', () => {
    Object.assign(env.uniwareTest, { facility: 'TEST_FACILITY', channel: 'TEST_B2B', customerCode: '' });
    const code = testCodeOf('erp_ins_20261221113', 42);
    expect(code).toBe('TEST-erp_ins_20261221113-42');
    const p = toTestPayload(buildCreateRequest(ORDER, null).request!.payload, code);
    expect(p.saleOrder).toMatchObject({ code, displayOrderCode: code, channel: 'TEST_B2B', customerCode: 'Beautiful_410210_MH' });
    expect((p.saleOrder as { saleOrderItems: { facilityCode: string }[] }).saleOrderItems.every((i) => i.facilityCode === 'TEST_FACILITY')).toBe(true);
    env.uniwareTest.customerCode = 'TEST_CUSTOMER';
    expect(toTestPayload(buildCreateRequest(ORDER, null).request!.payload, code).saleOrder).toMatchObject({ customerCode: 'TEST_CUSTOMER' });
  });

  it('read-back: all units = OK; Uniware making 1 of 6 = short, naming the SKU', () => {
    const sent = new Map([['A', 6], ['B', 2]]);
    const so = (items: { itemSku: string; total: number }[]) => ({ code: 'x', status: 'CREATED', packages: [],
      items: items.map((i) => ({ code: i.itemSku, itemSku: i.itemSku, statusCode: 'CREATED', counted: true, total: i.total, cancelled: 0, completed: 0, sellingPrice: 1 })) });
    expect(testReport('T', 'SKU + qty', sent, uniwareUnits(so([{ itemSku: 'A', total: 6 }, { itemSku: 'B', total: 2 }])))).toMatchObject({ ok: true });
    const short = testReport('T', 'SKU + qty', sent, uniwareUnits(so([{ itemSku: 'A', total: 1 }, { itemSku: 'B', total: 2 }])));
    expect(short.ok).toBe(false);
    expect(short.text).toContain('Uniware has 3 of 8 units');
    expect(short.text).toContain('A 1/6');
    expect(testReport('T', 'as prod', sent, null).ok).toBe(false);
  });
});
