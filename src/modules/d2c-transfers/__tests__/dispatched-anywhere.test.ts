import { describe, expect, it } from 'vitest';
import { isPepimsDispatched, pepimsDispatchedSql, pepimsReadyInvoiceSql } from '../../../constants';
import { InwardReserveFacts, inwardReserveBlock, pepimsReady } from '../inward-po.service';

/*
 * Dispatched anywhere goes to Create inward PO (user, 2026-12-15): dispatched in Uniware as before, or the transfer's
 * PEPIMS warehouse status says Dispatched / Inward Done while Uniware still says READY_TO_SHIP (the Guwahati P0 case).
 */

// Kolkata -> Guwahati 2: across cities, invoiced, Uniware READY_TO_SHIP
const kolToGuwahati: InwardReserveFacts = {
  soState: 'created', soCode: 'erp_int_20261209125', reference: 'mCaffGuwahati|09Dec|Delby13-14Dec-P0Urge', sender: 'KOL_WAREHOUSE', receiving: 'mCaff_Guwahati2',
  senderCity: 'Kolkata', receivingCity: 'Guwahati', route: { vendorCode: 'V_KOL' }, pepimsStatus: 'Confirmed',
  invoice: {
    dispatchedAt: null, packageStatus: 'READY_TO_SHIP', inwardPoState: null, inwardPoCode: null, skuQty: { MCaf302: { dispatched: 98, inward: 0, received: 0 } },
    invoiceDisplayCode: 'KW/SI/270154', invoiceCode: 'KW/SI/270154',
  },
};
const withInv = (o: Partial<InwardReserveFacts['invoice']>, f: Partial<InwardReserveFacts> = {}) => ({ ...kolToGuwahati, ...f, invoice: { ...kolToGuwahati.invoice, ...o } });

describe('dispatched in PEPIMS', () => {
  it('Dispatched / Inward Done count (case and spaces ignored); RTS / Confirmed do not', () => {
    expect(isPepimsDispatched('Dispatched')).toBe(true);
    expect(isPepimsDispatched(' inward done ')).toBe(true);
    expect(isPepimsDispatched('RTS')).toBe(false);
    expect(isPepimsDispatched('Confirmed')).toBe(false);
    expect(isPepimsDispatched(null)).toBe(false);
  });

  it('not dispatched anywhere: still waits', () => {
    expect(inwardReserveBlock(kolToGuwahati)).toBe('the invoice is not dispatched');
  });

  it('PEPIMS says Dispatched, Uniware READY_TO_SHIP: the inward PO may be made', () => {
    const f = { ...kolToGuwahati, pepimsStatus: 'Dispatched' };
    expect(pepimsReady(f)).toBe(true);
    expect(inwardReserveBlock(f)).toBeNull();
  });

  it('on PEPIMS\'s word only an invoiced, not cancelled package', () => {
    expect(inwardReserveBlock(withInv({ invoiceCode: null, invoiceDisplayCode: null }, { pepimsStatus: 'Dispatched' }))).toBe('the invoice is not dispatched');
    expect(inwardReserveBlock(withInv({ packageStatus: 'CANCELLED' }, { pepimsStatus: 'Dispatched' }))).toBe('the invoice is not dispatched');
  });

  it('dispatched in Uniware works as before, whatever PEPIMS says', () => {
    expect(inwardReserveBlock(withInv({ dispatchedAt: new Date(), packageStatus: 'DISPATCHED' }))).toBeNull();
  });

  it('the other checks still apply (an inward PO already made)', () => {
    expect(inwardReserveBlock(withInv({ inwardPoState: 'created', inwardPoCode: 'erp_int_20261209125-1' }, { pepimsStatus: 'Dispatched' }))).toMatch(/already has inward PO/);
  });

  it('SQL pieces', () => {
    expect(pepimsDispatchedSql('p')).toBe("LOWER(TRIM(COALESCE(p.statusWarehouse, ''))) IN ('dispatched', 'inward done')");
    expect(pepimsReadyInvoiceSql('i')).toBe("(COALESCE(i.package_status, '') <> 'CANCELLED' AND (i.invoice_code IS NOT NULL OR i.invoice_display_code IS NOT NULL))");
  });
});
