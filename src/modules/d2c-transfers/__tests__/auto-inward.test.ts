import { describe, expect, it } from 'vitest';
import { AUTO_NEVER, autoInwardModeOf, facilityAllowed } from '../auto-inward';
import { InwardReserveFacts, inwardReserveBlock, isSameCity, isSoCancelled, picklistReady, repickHold, SO_CANCELLED_BLOCK } from '../inward-po.service';
import { cancelBlock, inwardLeftWarning } from '../so.service';
import { tabsOf } from '../stage';

/*
 * Same-city inward PO at picklist (user, 2026-12-09): the reserve rule, the re-pick hold, the cancel guard, the tab and
 * the automatic step's mode.
 */

const sameCity: InwardReserveFacts = {
  soState: 'created', soCode: 'erp_int_20261209001', reference: 'mCaff_Mumbai2|09Dec2026|01|Op', sender: 'MUM_WAREHOUSE2', receiving: 'mCaff_Mumbai2',
  senderCity: 'Mumbai', receivingCity: ' mumbai ', route: { vendorCode: 'V_MUM' },
  invoice: {
    dispatchedAt: null, packageStatus: 'PICKING', inwardPoState: null, inwardPoCode: null, skuQty: { A: { dispatched: 5, inward: 0, received: 0 } },
    invoiceDisplayCode: null, invoiceCode: null,
  },
};
const inv = (f: InwardReserveFacts, o: Partial<InwardReserveFacts['invoice']>) => ({ ...f, invoice: { ...f.invoice, ...o } });

describe('same city', () => {
  it('both cities filled and equal (case / spaces ignored)', () => {
    expect(isSameCity('Mumbai', ' MUMBAI ')).toBe(true);
    expect(isSameCity('Bhiwandi', 'Mumbai')).toBe(false);
    expect(isSameCity('', '')).toBe(false);
    expect(isSameCity(null, 'Mumbai')).toBe(false);
  });
});

describe('inward PO at picklist', () => {
  it('same city: allowed from PICKING on, no invoice number needed (ReferenceNo = SO code)', () => {
    expect(inwardReserveBlock(sameCity)).toBeNull();
    expect(inwardReserveBlock(inv(sameCity, { packageStatus: 'PACKED' }))).toBeNull();
    expect(picklistReady(sameCity)).toBe(true);
  });
  it('same city but no picklist yet (CREATED) waits', () => {
    expect(inwardReserveBlock(inv(sameCity, { packageStatus: 'CREATED' }))).toBe('no picklist yet in Uniware');
  });
  it('across cities: still only once dispatched', () => {
    expect(inwardReserveBlock({ ...sameCity, receivingCity: 'Pune' })).toBe('the invoice is not dispatched');
  });
  it('a cancelled package is never ready', () => {
    expect(inwardReserveBlock(inv(sameCity, { packageStatus: 'CANCELLED' }))).toBe('the invoice is not dispatched');
  });
});

describe('re-pick', () => {
  it('an earlier cancelled package with an inward PO holds the new one (manual and auto)', () => {
    const others = [{ shippingPackageCode: 'PKG1', packageStatus: 'CANCELLED', inwardPoState: 'created', inwardPoCode: 'erp_int_20261209001-1' }];
    expect(repickHold(others)).toBe('earlier package PKG1 was cancelled and has inward PO erp_int_20261209001-1: cancel it in Uniware first, then create this one');
    expect(inwardReserveBlock({ ...sameCity, others })).toContain('cancel it in Uniware first');
    expect(repickHold([{ ...others[0], inwardPoState: 'failed' }])).toBeNull();
    expect(repickHold([{ ...others[0], packageStatus: 'PICKING' }])).toBeNull();
  });
});

describe('cancel with an inward PO', () => {
  const po = { transferStage: 'sale_order', soState: 'created' };
  it('a request in flight blocks; a made inward PO only warns', () => {
    expect(cancelBlock(po, 0, 0, 1)).toContain('inward PO request is in flight');
    expect(cancelBlock(po, 0, 0, 0)).toBeNull();
    expect(inwardLeftWarning(['erp_int_1-1'])).toBe('inward PO erp_int_1-1 exists in Uniware: cancel it there');
    expect(inwardLeftWarning([])).toBeNull();
  });
});

describe('tab', () => {
  it('a same-city package at picklist shows in Create inward PO before dispatch', () => {
    expect(tabsOf({ stage: 'sale_order', soState: 'created', openBalance: 5, invoices: [{ dispatched: false, inwardPoState: null, ready: true }] })).toContain('create_inward_po');
    expect(tabsOf({ stage: 'sale_order', soState: 'created', openBalance: 5, invoices: [{ dispatched: false, inwardPoState: null }] })).not.toContain('create_inward_po');
  });
});

describe('automatic step mode', () => {
  const live = { live: true, reason: null };
  const f = { envWrites: true, settingsLive: true, since: '2026-12-10T00:00:00+05:30', facilities: ['mCaff_Mumbai2'] };
  it('needs Uniware writes, settings live, SINCE and an allow-list on top of the shared guard', () => {
    expect(autoInwardModeOf(live, f)).toEqual(live);
    expect(autoInwardModeOf({ live: false, reason: 'not the prod database (x)' }, f).reason).toBe('not the prod database (x)');
    expect(autoInwardModeOf(live, { ...f, envWrites: false }).reason).toBe('D2C_UNIWARE_WRITES is not true');
    expect(autoInwardModeOf(live, { ...f, settingsLive: false }).live).toBe(false);
    expect(autoInwardModeOf(live, { ...f, since: null }).reason).toBe('D2C_AUTO_INWARD_SINCE is not set');
    expect(autoInwardModeOf(live, { ...f, since: 'soon' }).live).toBe(false);
    expect(autoInwardModeOf(live, { ...f, facilities: [] }).reason).toBe('D2C_AUTO_INWARD_FACILITIES is empty');
  });
  it('allow-list: exact codes (any case) or *', () => {
    expect(facilityAllowed('mcaff_mumbai2', ['mCaff_Mumbai2'])).toBe(true);
    expect(facilityAllowed('mCaff_Gurgaon3', ['mCaff_Mumbai2'])).toBe(false);
    expect(facilityAllowed('mCaff_Gurgaon3', ['*'])).toBe(true);
    expect(facilityAllowed(null, ['*'])).toBe(false);
  });
});

describe('sale order cancelled in Uniware (2026-12-11): no inward PO from the tool', () => {
  it('blocks Create (and so the automatic step) with the made-by-hand reason', () => {
    expect(isSoCancelled('CANCELLED')).toBe(true);
    expect(isSoCancelled(' cancelled ')).toBe(true);
    expect(isSoCancelled('PROCESSING')).toBe(false);
    expect(isSoCancelled(null)).toBe(false);
    expect(inwardReserveBlock({ ...sameCity, soUniwareStatus: 'CANCELLED' })).toBe(SO_CANCELLED_BLOCK);
    expect(inwardReserveBlock({ ...sameCity, soUniwareStatus: 'COMPLETE' })).toBeNull();
  });
  it('a returned package is never an automatic candidate', () => {
    expect(AUTO_NEVER).toEqual(['RETURN_EXPECTED', 'RETURNED']);
  });
});
