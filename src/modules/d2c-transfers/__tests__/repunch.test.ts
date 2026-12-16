import { describe, expect, it } from 'vitest';
import { d2cReferenceId, D2C_DEFAULT_SETTINGS, D2C_TRANSFER_TYPE } from '../../../constants/d2c-transfers';
import { repunchBlock, repunchQty, soCancelledInUniware } from '../so.service';

const base = {
  soState: 'created', soCode: 'erp_int_20261216001', soUniwareStatus: 'CANCELLED', stage: 'cancelled', balanceClosedReason: 'uniware_cancelled',
  invoices: [], lines: [{ qty: 10, dispatched: 0 }],
};

describe('Dry transfer type (2026-12-16)', () => {
  it('is a default type and tags the reference ID', () => {
    expect(D2C_DEFAULT_SETTINGS.types).toContain('Dry');
    expect(d2cReferenceId('MUM_WAREHOUSE2', '2026-12-16', D2C_TRANSFER_TYPE.DRY, 3)).toBe('MUM_WAREHOUSE2|16Dec2026|Dry3');
  });
});

describe('punch again rules', () => {
  it('cancelled in Uniware: by its status or by the sync closing it as cancelled there', () => {
    expect(soCancelledInUniware({ soUniwareStatus: 'cancelled', stage: 'sale_order', balanceClosedReason: null })).toBe(true);
    expect(soCancelledInUniware({ soUniwareStatus: null, stage: 'cancelled', balanceClosedReason: 'uniware_cancelled' })).toBe(true);
    expect(soCancelledInUniware({ soUniwareStatus: 'PROCESSING', stage: 'cancelled', balanceClosedReason: 'close_short' })).toBe(false);
  });
  it('allowed only for a cancelled SO with no inward PO and something left to send', () => {
    expect(repunchBlock(base)).toBeNull();
    expect(repunchBlock({ ...base, soState: null })).toContain('use Create SO');
    expect(repunchBlock({ ...base, soUniwareStatus: 'PROCESSING', stage: 'sale_order', balanceClosedReason: null })).toContain('not cancelled');
    expect(repunchBlock({ ...base, invoices: [{ inwardPoCode: 'IPO1', inwardPoState: 'created', shippingPackageCode: 'P1' }] })).toContain('IPO1');
    expect(repunchBlock({ ...base, invoices: [{ inwardPoCode: null, inwardPoState: 'requested', shippingPackageCode: 'P1' }] })).toContain('being made');
    expect(repunchBlock({ ...base, invoices: [{ inwardPoCode: null, inwardPoState: 'failed', shippingPackageCode: 'P1' }] })).toBeNull();
    expect(repunchBlock({ ...base, lines: [{ qty: 5, dispatched: 5 }] })).toContain('nothing to punch again');
  });
  it('units to send = asked - already dispatched', () => {
    expect(repunchQty({ qty: 10, dispatched: 4 })).toBe(6);
    expect(repunchQty({ qty: 3, dispatched: 5 })).toBe(0);
  });
});
