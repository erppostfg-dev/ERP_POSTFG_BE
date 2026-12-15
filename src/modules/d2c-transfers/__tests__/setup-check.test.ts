import { describe, expect, it } from 'vitest';
import { D2C_SETUP } from '../../../constants';
import { hintFromRecord, SetupRow, setupIssuesOf } from '../setup-check';
import { emptyVendorItemsRecord } from '../vendor-items-state';

/* The setup check of D2C Transfers (2026-12-14): what in Masters stops packages waiting for an inward PO. */

const row = (o: Partial<SetupRow> = {}): SetupRow => ({
  uid: 1, transferCode: 'IT-1', sender: 'SEND', scity: 'Mumbai', receiving: 'RECV', rcity: 'Pune', channel: 'McaffeineB2C', location: 'LOC1',
  route_id: null, vendor: 'V1', active_routes: 1, inward_po_state: null, inward_po_error: null, created_at: '2026-12-10T00:00:00Z', ...o,
});

describe('setupIssuesOf', () => {
  it('nothing to fix: five empty lists', () => {
    const r = setupIssuesOf([row()]);
    for (const l of [r.noReceiving, r.missingCity, r.missingVendor, r.vendorRefused, r.skuNotInCatalog]) expect(l).toEqual({ items: [], total: 0 });
  });
  it('location without a receiving warehouse: by channel + location, packages, transfers, oldest', () => {
    const r = setupIssuesOf([row({ receiving: null }), row({ receiving: null, created_at: '2026-12-01T00:00:00Z' }), row({ uid: 2, receiving: null })]);
    expect(r.noReceiving.items).toEqual([{ channel: 'McaffeineB2C', location: 'LOC1', packages: 3, transfers: 2, oldest: '2026-12-01T00:00:00.000Z' }]);
    expect(r.missingVendor.total).toBe(0);
  });
  it('warehouse without a city: by code + role', () => {
    const r = setupIssuesOf([row({ scity: ' ' }), row({ rcity: null }), row({ rcity: null })]);
    expect(r.missingCity.items).toEqual([{ code: 'RECV', role: 'receiving', packages: 2 }, { code: 'SEND', role: 'sender', packages: 1 }]);
  });
  it('route without a vendor code: the three reasons', () => {
    const r = setupIssuesOf([
      row({ vendor: null, route_id: 5 }),
      row({ vendor: null, active_routes: 2, sender: 'S2' }),
      row({ vendor: null, active_routes: 1, sender: 'S3' }),
      row({ vendor: null, active_routes: 0, sender: 'S4' }),
    ]);
    const why = Object.fromEntries(r.missingVendor.items.map((i) => [i.sender, i.why]));
    expect(why).toEqual({
      SEND: 'vendor code empty on the chosen route', S2: 'no route chosen and not exactly one active route',
      S3: 'vendor code empty on the only active route', S4: 'no route chosen and not exactly one active route',
    });
    expect(r.missingVendor.items.find((i) => i.sender === 'SEND')).toMatchObject({ receiving: 'RECV', routeId: 5, packages: 1, transfers: 1 });
  });
  it('another vendor refusal: listed without a hint (route vendor, receiving warehouse)', () => {
    const r = setupIssuesOf([row({ inward_po_state: 'failed', inward_po_error: 'INVALID_VENDOR_CODE: x' }), row({ inward_po_state: 'failed', inward_po_error: 'other' })]);
    expect(r.vendorRefused.items).toEqual([{ sender: 'SEND', receiving: 'RECV', vendor: 'V1', facility: 'RECV', packages: 1, error: 'INVALID_VENDOR_CODE: x', hint: null }]);
    expect(r.skuNotInCatalog.total).toBe(0);
  });
  it('2026-12-15 split: vendor code not at the warehouse (with the hint) vs product not on the vendor list', () => {
    const VENDOR = 'INVALID_VENDOR_CODE: Vendor [HYP_B2B_MUM2] is not configured for the facility [KOL_WAREHOUSE]';
    const sku = (s: string) => `ITEM_NOT_CONFIGURED_TO_PURCHASE_FROM_VENDOR: Item not configured to purchase from vendor sku:${s}`;
    const rec = emptyVendorItemsRecord();
    rec.vendorsAt.kol_warehouse = { at: '2026-12-15T00:00:00.000Z', vendors: [{ code: 'HYP_B2B_MUM2_', enabled: true }], error: null };
    const r = setupIssuesOf([
      row({ inward_po_state: 'failed', inward_po_error: VENDOR, vendor: 'HYP_B2B_MUM2', receiving: 'KOL_WAREHOUSE' }),
      row({ inward_po_state: 'failed', inward_po_error: sku('15MCaf225'), vendor: 'HYP_B2B_GGN_', receiving: 'KOL_WAREHOUSE', created_at: '2026-12-01T00:00:00Z' }),
      row({ uid: 2, inward_po_state: 'failed', inward_po_error: sku('MCaf234_WB'), vendor: 'hyp_b2b_ggn_', receiving: 'MUM_NOW', inward_receiving: 'KOL_WAREHOUSE' }),
      row({ uid: 2, inward_po_state: 'failed', inward_po_error: sku('15mcaf225'), vendor: 'HYP_B2B_GGN_', receiving: 'KOL_WAREHOUSE' }),
    ], hintFromRecord(rec));
    expect(r.vendorRefused.items).toEqual([{
      sender: 'SEND', receiving: 'KOL_WAREHOUSE', vendor: 'HYP_B2B_MUM2', facility: 'KOL_WAREHOUSE', packages: 1, error: VENDOR,
      hint: 'route says HYP_B2B_MUM2, did you mean HYP_B2B_MUM2_?',
    }]);
    expect(r.skuNotInCatalog).toEqual({
      items: [{ vendor: 'HYP_B2B_GGN_', facility: 'KOL_WAREHOUSE', packages: 3, transfers: 2, skus: ['15MCaf225', 'MCaf234_WB'], oldest: '2026-12-01T00:00:00.000Z' }],
      total: 1,
    });
  });
  it('no vendor list kept for the warehouse: the "by hand" hint', () => {
    const VENDOR = 'INVALID_VENDOR_CODE: Vendor [X1] is not configured for the facility [GGN_WAREHOUSE]';
    const r = setupIssuesOf([row({ inward_po_state: 'failed', inward_po_error: VENDOR })], hintFromRecord(emptyVendorItemsRecord()));
    expect(r.vendorRefused.items[0]).toMatchObject({ vendor: 'X1', facility: 'GGN_WAREHOUSE', hint: "add X1 at GGN_WAREHOUSE in Uniware by hand, or fix the route's vendor code" });
  });
  it('most packages first, at most LIST_MAX lines; total = every group', () => {
    const rows = Array.from({ length: D2C_SETUP.LIST_MAX + 5 }, (_, n) => row({ receiving: null, location: `L${n}` }));
    rows.push(row({ receiving: null, location: 'L7' }));
    const r = setupIssuesOf(rows);
    expect(r.noReceiving.total).toBe(D2C_SETUP.LIST_MAX + 5);
    expect(r.noReceiving.items).toHaveLength(D2C_SETUP.LIST_MAX);
    expect(r.noReceiving.items[0]).toMatchObject({ location: 'L7', packages: 2 });
  });
});
