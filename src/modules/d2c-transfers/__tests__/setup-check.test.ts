import { describe, expect, it } from 'vitest';
import { D2C_SETUP } from '../../../constants';
import { SetupRow, setupIssuesOf } from '../setup-check';

/* The setup check of D2C Transfers (2026-12-14): what in Masters stops packages waiting for an inward PO. */

const row = (o: Partial<SetupRow> = {}): SetupRow => ({
  uid: 1, transferCode: 'IT-1', sender: 'SEND', scity: 'Mumbai', receiving: 'RECV', rcity: 'Pune', channel: 'McaffeineB2C', location: 'LOC1',
  route_id: null, vendor: 'V1', active_routes: 1, inward_po_state: null, inward_po_error: null, created_at: '2026-12-10T00:00:00Z', ...o,
});

describe('setupIssuesOf', () => {
  it('nothing to fix: four empty lists', () => {
    const r = setupIssuesOf([row()]);
    for (const l of [r.noReceiving, r.missingCity, r.missingVendor, r.vendorRefused]) expect(l).toEqual({ items: [], total: 0 });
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
  it('Uniware refused for the vendor: by sender + receiving, a sample error', () => {
    const r = setupIssuesOf([row({ inward_po_state: 'failed', inward_po_error: 'INVALID_VENDOR_CODE: x' }), row({ inward_po_state: 'failed', inward_po_error: 'other' })]);
    expect(r.vendorRefused.items).toEqual([{ sender: 'SEND', receiving: 'RECV', packages: 1, error: 'INVALID_VENDOR_CODE: x' }]);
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
