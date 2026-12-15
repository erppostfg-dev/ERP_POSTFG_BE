import { describe, expect, it } from 'vitest';
import { fillEmpty, type FillView } from '../fill-empty';

const out: FillView = { fullyDispatched: 1, soStatus: 'COMPLETE', dispatchDate: '2026-12-05', invoiceCodes: 'GM/2627/SI/1', invoiceDate: '2026-12-04', invoiceValue: '1234.50', deliveredDate: null };

describe('fillEmpty (2026-12-09: fill-only-empty from Uniware)', () => {
  it('fills only empty columns once the PO is fully out; typed values kept; nothing for a missing Uniware value', () => {
    const r = fillEmpty({ dispatchDate: null, invoiceChallanNumber: '  ', invoiceDate: '2026-12-01', invoiceValue: null, deliveryDate: null }, out);
    expect(r.set).toEqual({ dispatchDate: '2026-12-05', invoiceChallanNumber: 'GM/2627/SI/1', invoiceValue: 1234.5 });
    expect(r.logs.map((l) => l.field)).toEqual(['dispatchDate', 'invoiceChallanNumber', 'invoiceValue']);
  });
  it('a partly sent PO (not fully dispatched, not COMPLETE) fills nothing', () => {
    expect(fillEmpty({}, { ...out, fullyDispatched: 0, soStatus: 'PROCESSING' })).toEqual({ set: {}, logs: [] });
  });
  it('COMPLETE alone counts as out; a bad invoice value is skipped', () => {
    expect(fillEmpty({}, { ...out, fullyDispatched: 0, invoiceValue: 'x' }).set).toEqual({ dispatchDate: '2026-12-05', invoiceChallanNumber: 'GM/2627/SI/1', invoiceDate: '2026-12-04' });
  });
});
