import { describe, expect, it } from 'vitest';
import { UNIWARE_CSV } from '../../../constants';
import { buildCreateRequest } from '../payload';

/* The saleOrder/create request from a sale order CSV (2026-11-09): B2B or with the address (2026-12-02), one item per line, nothing sent when something is missing. */
const csv = (rows: string[][]) => [UNIWARE_CSV.HEADERS.join(','), ...rows.map((r) => r.join(','))].join('\r\n');
const row = (o: Partial<Record<string, string>> = {}) => {
  const base: Record<string, string> = {
    'Sales Order Code': 'erp_20261109001', 'Display Sales Order Code': '"PO,1"', COD: '0', Channel: 'B2C_STN_FLIPKART',
    'Sale Order Item Code': 'MCaf41', 'Shipping Method': 'STD', 'Item SKU Code': 'MCaf41', 'Channel Product Id': 'FSN1',
    'Selling Price': '100.50', 'On Hold': 'FALSE', Quantity: '2', 'Customer Code': 'FLIPKART_X', 'Facility Code': 'MUM_WAREHOUSE2', 'PO Date': '2026-11-06',
  };
  return UNIWARE_CSV.HEADERS.map((h) => o[h] ?? base[h]);
};
const ADDRESS = { name: 'Ravi', line1: 'Plot 1, Bhiwandi', city: 'Bhiwandi', state: 'Maharashtra', pincode: '421302', gstin: null, phone: '9999999999' };

describe('buildCreateRequest', () => {
  it('B2B (2026-12-02): customer code + channel, NO address; one item per line with its quantity + facility', () => {
    const r = buildCreateRequest(csv([row(), row({ 'Item SKU Code': 'MCaf42', 'Sale Order Item Code': 'MCaf42', Quantity: '1', 'Selling Price': '50' })]), null);
    expect(r.missing).toEqual([]);
    const so = r.request!.payload.saleOrder;
    expect(so).toMatchObject({ code: 'erp_20261109001', displayOrderCode: 'PO,1', displayOrderDateTime: '2026-11-06T00:00:00.000+05:30', channel: 'B2C_STN_FLIPKART', customerCode: 'FLIPKART_X', cashOnDelivery: false });
    expect(so).not.toHaveProperty('addresses');
    expect(so).not.toHaveProperty('shippingAddress');
    expect(so.saleOrderItems).toEqual([
      { code: 'MCaf41', itemSku: 'MCaf41', channelProductId: 'FSN1', quantity: 2, shippingMethodCode: 'STD', sellingPrice: 100.5, totalPrice: 100.5, facilityCode: 'MUM_WAREHOUSE2' },
      { code: 'MCaf42', itemSku: 'MCaf42', channelProductId: 'FSN1', quantity: 1, shippingMethodCode: 'STD', sellingPrice: 50, totalPrice: 50, facilityCode: 'MUM_WAREHOUSE2' },
    ]);
    expect(r.request).toMatchObject({ facility: 'MUM_WAREHOUSE2', items: 3, value: 251, kind: 'b2b' });
    expect(so).not.toHaveProperty('customerGSTIN');
  });

  it('2026-12-03: item code = our SKU code, -2 only for a SKU repeated in the order; prices per unit (erp_ins_20261203074)', () => {
    const r = buildCreateRequest(csv([row({ Quantity: '24', 'Selling Price': '305.32' }), row({ Quantity: '1', 'Selling Price': '305.32' })]), null);
    expect(r.request!.payload.saleOrder.saleOrderItems).toEqual([
      expect.objectContaining({ code: 'MCaf41', quantity: 24, sellingPrice: 305.32, totalPrice: 305.32 }),
      expect.objectContaining({ code: 'MCaf41-2', quantity: 1, sellingPrice: 305.32, totalPrice: 305.32 }),
    ]);
    expect(r.request).toMatchObject({ items: 25, value: 7633 });
  });

  it('2026-12-14: the channel SKU goes as channelProductId (itemSku stays ours); empty Channel Product Id = not sent', () => {
    const r = buildCreateRequest(csv([row({ 'Item SKU Code': 'MCFGKIT0088F0003_S', 'Sale Order Item Code': 'MCFGKIT0088F0003_S', 'Channel Product Id': ' MCAFF00000721 ' }), row({ 'Channel Product Id': '' })]), null);
    const [a, b] = r.request!.payload.saleOrder.saleOrderItems as Record<string, unknown>[];
    expect(a).toMatchObject({ itemSku: 'MCFGKIT0088F0003_S', channelProductId: 'MCAFF00000721' });
    expect(b).not.toHaveProperty('channelProductId');
  });

  it('B2B without a customer code: not sent', () => {
    const r = buildCreateRequest(csv([row({ 'Customer Code': '' })]), null);
    expect(r.request).toBeUndefined();
    expect(r.missing).toEqual([expect.stringContaining('customer code')]);
  });

  it('with the address (bulk from a child warehouse): address + phone, customer code only when there is one', () => {
    const r = buildCreateRequest(csv([row({ 'Customer Code': '' })]), { ...ADDRESS, gstin: '27AAACI1234A1Z5' });
    expect(r.missing).toEqual([]);
    const so = r.request!.payload.saleOrder;
    expect(so).not.toHaveProperty('customerCode');
    expect(so).toMatchObject({
      customerGSTIN: '27AAACI1234A1Z5',
      addresses: [{ id: '1', name: 'Ravi', addressLine1: 'Plot 1, Bhiwandi', city: 'Bhiwandi', state: 'Maharashtra', pincode: '421302', country: 'IN', phone: '9999999999' }],
      billingAddress: { referenceId: '1' }, shippingAddress: { referenceId: '1' },
    });
    expect(r.request!.kind).toBe('address');
  });

  it('2026-12-14 (MKT-2026-0224): with the address = ONE ITEM PER UNIT (Uniware ignored quantity); B2B keeps one line + quantity', () => {
    const rows = [row({ 'Customer Code': '', 'Sale Order Item Code': 'DNDMERCH001', 'Item SKU Code': 'DNDMERCH001', Quantity: '3', 'Selling Price': '0.01', 'Channel Product Id': '' }),
      row({ 'Customer Code': '', 'Sale Order Item Code': 'DNDMERCH003', 'Item SKU Code': 'DNDMERCH003', Quantity: '2', 'Selling Price': '0.01', 'Channel Product Id': '' })];
    const r = buildCreateRequest(csv(rows), ADDRESS);
    expect(r.missing).toEqual([]);
    const items = r.request!.payload.saleOrder.saleOrderItems as Record<string, unknown>[];
    expect(items.map((i) => [i.code, i.itemSku, i.quantity, i.totalPrice])).toEqual([
      ['DNDMERCH001', 'DNDMERCH001', 1, 0.01], ['DNDMERCH001-2', 'DNDMERCH001', 1, 0.01], ['DNDMERCH001-3', 'DNDMERCH001', 1, 0.01],
      ['DNDMERCH003', 'DNDMERCH003', 1, 0.01], ['DNDMERCH003-2', 'DNDMERCH003', 1, 0.01],
    ]);
    expect(r.request).toMatchObject({ items: 5, value: 0.05, kind: 'address' });
    // the same lines as B2B (customer code, no address): one item per line with its quantity
    const b2b = buildCreateRequest(csv(rows.map((x) => { const c = [...x]; c[UNIWARE_CSV.HEADERS.indexOf('Customer Code')] = 'MKT_X'; return c; })), null);
    expect((b2b.request!.payload.saleOrder.saleOrderItems as Record<string, unknown>[]).map((i) => [i.code, i.quantity])).toEqual([['DNDMERCH001', 3], ['DNDMERCH003', 2]]);
  });

  it('2026-12-18 (erp_mkt_20261218080 / 082): a bulk order from a mother warehouse = one item per unit too; cap applies', () => {
    const r = buildCreateRequest(csv([row({ 'Customer Code': 'Marketing_MUM_MH_400072', 'Sale Order Item Code': 'HYPMUBX038F050', 'Item SKU Code': 'HYPMUBX038F050', Quantity: '400', 'Selling Price': '0.01', 'Channel Product Id': '' })]), null, { perUnit: true });
    expect(r.missing).toEqual([]);
    const items = r.request!.payload.saleOrder.saleOrderItems as Record<string, unknown>[];
    expect(items).toHaveLength(400);
    expect(items.every((i) => i.quantity === 1 && i.itemSku === 'HYPMUBX038F050')).toBe(true);
    expect([items[0].code, items[1].code, items[399].code]).toEqual(['HYPMUBX038F050', 'HYPMUBX038F050-2', 'HYPMUBX038F050-400']);
    expect(r.request).toMatchObject({ items: 400, value: 4, kind: 'b2b' });
    expect(r.request!.payload.saleOrder).toMatchObject({ customerCode: 'Marketing_MUM_MH_400072' });
    expect(r.request!.payload.saleOrder.addresses).toBeUndefined();
    const big = buildCreateRequest(csv([row({ 'Customer Code': 'MKT_X', Quantity: '1001' })]), null, { perUnit: true });
    expect(big.missing.join(' ')).toMatch(/1001 units: more than 1000 for one bulk order/);
  });

  it('2026-12-31: a bulk order on a channel that keeps the quantity = one line + quantity, no cap; other channels per unit', () => {
    const big = (channel: string, customer: string) => csv([row({ Channel: channel, 'Customer Code': customer, Quantity: '8000', 'Selling Price': '0.01' })]);
    const itemsOf = (r: ReturnType<typeof buildCreateRequest>) => (r.request!.payload.saleOrder.saleOrderItems as Record<string, unknown>[]).map((i) => [i.code, i.quantity, i.totalPrice]);
    for (const channel of ['OTHER_B2B', 'HYP_Marketing_B2B', 'DND_MARKETING_B2B', 'dnd_marketing_b2b']) {
      const mother = buildCreateRequest(big(channel, 'MKT_X'), null, { perUnit: true });
      const child = buildCreateRequest(big(channel, ''), ADDRESS);
      expect(itemsOf(mother)).toEqual([['MCaf41', 8000, 0.01]]);
      expect(itemsOf(child)).toEqual([['MCaf41', 8000, 0.01]]);
      expect(mother.request).toMatchObject({ items: 8000, value: 80, kind: 'b2b', checkUnits: true });
      expect(child.request).toMatchObject({ items: 8000, kind: 'address', checkUnits: true });
    }
    for (const channel of ['Marketing', 'HYP_Marketing', 'DND_MARKETING']) {
      expect(buildCreateRequest(big(channel, 'MKT_X'), null, { perUnit: true }).missing.join(' ')).toMatch(/8000 units: more than 1000/);
    }
    // a channel PO (not bulk) is as before, also on OTHER_B2B: no read-back
    expect(buildCreateRequest(big('OTHER_B2B', 'POP_X'), null).request).toMatchObject({ items: 8000, checkUnits: false });
  });

  it('2026-12-14: an address order above ADDRESS_MAX_UNITS is not sent (punch by CSV)', () => {
    const r = buildCreateRequest(csv([row({ 'Customer Code': '', Quantity: '1001' })]), ADDRESS);
    expect(r.request).toBeUndefined();
    expect(r.missing.join(' ')).toMatch(/1001 units: more than 1000/);
  });

  it('anything missing: no request, every gap named', () => {
    const r = buildCreateRequest(csv([row({ Quantity: '0' }), row({ 'Facility Code': 'GGN_WAREHOUSE' })]), { ...ADDRESS, city: ' ', state: null, pincode: '4213', phone: '' });
    expect(r.request).toBeUndefined();
    expect(r.missing).toEqual(expect.arrayContaining([
      expect.stringContaining('Facility Code differs'), 'city', 'state', 'pincode "4213"', 'phone (receiver phone or UNIWARE_ORDER_PHONE)', 'line 1: quantity "0"',
    ]));
  });

  it('a CSV with other columns is refused', () => {
    expect(() => buildCreateRequest('a,b' + String.fromCharCode(13, 10) + '1,2', null)).toThrow('expected columns');
  });
});
