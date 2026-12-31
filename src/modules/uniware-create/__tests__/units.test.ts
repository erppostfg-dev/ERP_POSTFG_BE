import { describe, expect, it } from 'vitest';
import { soDetailOf } from '../../po-uniware-sync/sale-order';
import { shortUnits } from '../units';

/* Units check after a create (2026-12-31): fewer units in Uniware than sent is said, anything else is quiet. */
const so = (...items: Record<string, unknown>[]) => soDetailOf({ code: 'erp_mkt_1', status: 'CREATED', saleOrderItems: items });

describe('shortUnits', () => {
  it('one line of 400: 400 kept = quiet, 1 kept = said', () => {
    expect(shortUnits(400, so({ itemSku: 'A', totalQuantity: 400 }))).toBeNull();
    expect(shortUnits(400, so({ itemSku: 'A', totalQuantity: 1 }))).toBe('Uniware has 1 of 400 units');
  });
  it('no counts given: one unit per item; no answer / no items: quiet', () => {
    expect(shortUnits(2, so({ itemSku: 'A' }, { itemSku: 'A' }))).toBeNull();
    expect(shortUnits(3, so({ itemSku: 'A' }, { itemSku: 'A' }))).toBe('Uniware has 2 of 3 units');
    expect(shortUnits(3, null)).toBeNull();
    expect(shortUnits(3, so())).toBeNull();
  });
});
