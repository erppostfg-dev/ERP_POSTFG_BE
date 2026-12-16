import { AppDataSource } from '../../config/data-source';
import { D2C_PACKAGE_STATUS, D2C_REQUEST_STATE, D2C_SETUP, D2C_STAGE, TABLES } from '../../constants';
import { DupCase, isConfirmedOpen, readDupRecord } from './po-duplicates';
import { readSettings } from './settings';
import { testScopeSql } from './test-mode';
import { currentVendorItemsMode, readVendorItemsRecord, VendorItemsRecord, vendorItemsView, VendorItemsView } from './vendor-items-state';
import { parseRefusals, refusalKindOf, vendorHintOf } from './vendor-refusal';

/*
 * The setup check of D2C Transfers (user, 2026-12-14): what in Masters stops packages that wait for an inward PO, so
 * the page can say what to fix: location without a receiving warehouse, warehouse without a city, route without a
 * vendor code, and inward POs Uniware refused for the vendor. GET /d2c-transfers/alerts also lists the packages with
 * two live inward POs in Uniware (po-duplicates.ts). Read only.
 * 2026-12-15 (supplier lists): the refusals are split - vendorRefused = the vendor code is not set up at the warehouse
 * (report only, with a "did you mean" hint from the vendor lists the supplier-list step keeps), skuNotInCatalog = a
 * product is not on the vendor's list there (the step adds it: vendor-items.ts); + that step's record (vendorItems).
 */

const RT = TABLES.D2C_TRANSFER_ROUTES;
const R = D2C_REQUEST_STATE;

/**
 * The route's vendor code of transfer `p` (same rule as so.service routeOf): the chosen route only, else the only
 * active route of the sender + location; blank = null.
 */
export const routeVendorSql = `NULLIF(TRIM(CASE WHEN p.transferRouteId IS NOT NULL
    THEN (SELECT r1.vendor_code FROM ${RT} r1 WHERE r1.id = p.transferRouteId)
    ELSE (SELECT CASE WHEN COUNT(*) = 1 THEN MAX(r2.vendor_code) END FROM ${RT} r2
           WHERE r2.dispatch_facility_id = p.facilityId AND r2.location_id = p.locationId AND r2.is_active = 1) END), '')`;

export interface SetupRow {
  uid: string | number; transferCode: string | null; sender: string | null; scity: string | null; receiving: string | null; rcity: string | null;
  channel: string | null; location: string | null; route_id: number | string | null; vendor: string | null; active_routes: number | string | null;
  inward_po_state: string | null; inward_po_error: string | null; created_at: Date | string | null;
  /** po_invoices.receiving_facility_code: where the inward PO was asked for (null = never asked). */
  inward_receiving?: string | null;
}

export interface SetupList<T> { items: T[]; total: number }
export interface NoReceivingItem { channel: string | null; location: string | null; packages: number; transfers: number; oldest: string | null }
export interface MissingCityItem { code: string; role: 'sender' | 'receiving'; packages: number }
export interface MissingVendorItem {
  sender: string | null; receiving: string; routeId: number | null; packages: number; transfers: number; oldest: string | null; why: string;
}
export interface VendorRefusedItem {
  sender: string | null; receiving: string; vendor: string | null; facility: string; packages: number; error: string; hint: string | null;
}
export interface SkuNotInCatalogItem { vendor: string; facility: string; packages: number; transfers: number; skus: string[]; oldest: string | null }
export interface SetupIssues {
  noReceiving: SetupList<NoReceivingItem>; missingCity: SetupList<MissingCityItem>; missingVendor: SetupList<MissingVendorItem>; vendorRefused: SetupList<VendorRefusedItem>;
  skuNotInCatalog: SetupList<SkuNotInCatalogItem>;
}

/** The hint of a refused vendor code (null = none). */
export type VendorHint = (refused: string, routeNow: string | null, facility: string) => string | null;

const blank = (s: string | null | undefined) => !(s ?? '').trim();
const isoOf = (v: Date | string | null): string | null => (v ? new Date(v).toISOString() : null);
const older = (a: string | null, b: string | null) => (!a ? b : !b ? a : a < b ? a : b);
const listOf = <T extends { packages: number }>(m: Map<string, T>): SetupList<T> => ({
  items: [...m.values()].sort((a, b) => b.packages - a.packages).slice(0, D2C_SETUP.LIST_MAX), total: m.size,
});

/** The lists from the waiting packages (pure, tested): grouped, most packages first, at most LIST_MAX each. */
export const setupIssuesOf = (rows: SetupRow[], hintOf: VendorHint = () => null): SetupIssues => {
  const noReceiving = new Map<string, NoReceivingItem & { uids: Set<string> }>();
  const missingCity = new Map<string, MissingCityItem>();
  const missingVendor = new Map<string, MissingVendorItem & { uids: Set<string> }>();
  const vendorRefused = new Map<string, VendorRefusedItem>();
  const skuNotInCatalog = new Map<string, SkuNotInCatalogItem & { uids: Set<string>; skuKeys: Set<string> }>();
  for (const r of rows) {
    const uid = String(r.uid);
    const at = isoOf(r.created_at);
    if (!r.receiving) {
      const k = `${r.channel ?? ''}|${r.location ?? ''}`;
      const g = noReceiving.get(k) ?? { channel: r.channel, location: r.location, packages: 0, transfers: 0, oldest: null, uids: new Set<string>() };
      g.packages++;
      g.uids.add(uid);
      g.transfers = g.uids.size;
      g.oldest = older(g.oldest, at);
      noReceiving.set(k, g);
      continue;
    }
    const cities: [string | null, string | null, 'sender' | 'receiving'][] = [[r.sender, r.scity, 'sender'], [r.receiving, r.rcity, 'receiving']];
    for (const [code, city, role] of cities) {
      if (!code || !blank(city)) continue;
      const k = `${code}|${role}`;
      const g = missingCity.get(k) ?? { code, role, packages: 0 };
      g.packages++;
      missingCity.set(k, g);
    }
    if (!r.vendor) {
      const routeId = r.route_id === null || r.route_id === undefined ? null : Number(r.route_id);
      const k = `${r.sender ?? ''}|${r.receiving}|${routeId ?? ''}`;
      const why = routeId !== null ? 'vendor code empty on the chosen route'
        : Number(r.active_routes ?? 0) !== 1 ? 'no route chosen and not exactly one active route'
        : 'vendor code empty on the only active route';
      const g = missingVendor.get(k) ?? { sender: r.sender, receiving: r.receiving, routeId, packages: 0, transfers: 0, oldest: null, why, uids: new Set<string>() };
      g.packages++;
      g.uids.add(uid);
      g.transfers = g.uids.size;
      g.oldest = older(g.oldest, at);
      missingVendor.set(k, g);
    }
    const kind = r.inward_po_state === R.FAILED ? refusalKindOf(r.inward_po_error) : null;
    const facility = r.inward_receiving?.trim() || r.receiving;
    if (kind === 'sku_catalog' && r.vendor) {
      // a product not on the vendor's list at the warehouse: grouped by (route vendor, warehouse)
      const k = `${r.vendor.toLowerCase()}|${facility.toLowerCase()}`;
      const g = skuNotInCatalog.get(k) ?? { vendor: r.vendor, facility, packages: 0, transfers: 0, skus: [], oldest: null, uids: new Set<string>(), skuKeys: new Set<string>() };
      g.packages++;
      g.uids.add(uid);
      g.transfers = g.uids.size;
      g.oldest = older(g.oldest, at);
      for (const s of parseRefusals(r.inward_po_error).skus) {
        if (g.skuKeys.has(s.toLowerCase()) || g.skus.length >= D2C_SETUP.SKUS_MAX) continue;
        g.skuKeys.add(s.toLowerCase());
        g.skus.push(s);
      }
      skuNotInCatalog.set(k, g);
    } else if (kind) {
      // the vendor code is not set up at the warehouse (or another vendor refusal: no hint)
      const named = kind === 'vendor_code' ? parseRefusals(r.inward_po_error).vendorCodes[0] : undefined;
      const vendor = named?.vendor ?? r.vendor;
      const where = named?.facility ?? facility;
      const k = `${r.sender ?? ''}|${r.receiving}|${(vendor ?? '').toLowerCase()}|${where.toLowerCase()}`;
      const g = vendorRefused.get(k) ?? {
        sender: r.sender, receiving: r.receiving, vendor, facility: where, packages: 0, error: (r.inward_po_error ?? '').slice(0, 200),
        hint: named ? hintOf(named.vendor, r.vendor, where) : null,
      };
      g.packages++;
      vendorRefused.set(k, g);
    }
  }
  const strip = <T extends { uids: Set<string> }>(m: Map<string, T>) => new Map([...m].map(([k, { uids: _uids, ...v }]) => [k, v] as const));
  const skuList = new Map([...skuNotInCatalog].map(([k, { uids: _uids, skuKeys: _keys, ...v }]) => [k, v] as const));
  return {
    noReceiving: listOf(strip(noReceiving)), missingCity: listOf(missingCity), missingVendor: listOf(strip(missingVendor)), vendorRefused: listOf(vendorRefused),
    skuNotInCatalog: listOf(skuList),
  };
};

/** Packages waiting for an inward PO (none made, or the request failed) of transfers with an SO, dispatched or not. */
const setupRows = async (scope: { sql: string; args: unknown[] }): Promise<SetupRow[]> => AppDataSource.query<SetupRow[]>(
  `SELECT p.uid, p.transferCode, p.facility sender, sf.pickup_location scity, rf.code receiving, rf.pickup_location rcity, d.channel_name channel,
          d.channel_location_code location, p.transferRouteId route_id, ${routeVendorSql} vendor,
          (SELECT COUNT(*) FROM ${RT} r3 WHERE r3.dispatch_facility_id = p.facilityId AND r3.location_id = p.locationId AND r3.is_active = 1) active_routes,
          i.inward_po_state, i.inward_po_error, i.created_at, i.receiving_facility_code inward_receiving
     FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
     LEFT JOIN ${TABLES.DETAILS_CHANNELS} d ON d.id = p.locationId
     LEFT JOIN ${TABLES.MASTER_FACILITIES} rf ON rf.id = d.transfer_facility_id
     LEFT JOIN ${TABLES.MASTER_FACILITIES} sf ON sf.id = p.facilityId
    WHERE p.transferCode IS NOT NULL AND p.soState = ? AND p.transferStage NOT IN (?, ?) AND UPPER(TRIM(COALESCE(p.uniwareStatus, ''))) <> ?
      AND COALESCE(i.package_status, '') <> ? AND (i.inward_po_state IS NULL OR i.inward_po_state = ?)${scope.sql}
    ORDER BY i.id LIMIT ?`,
  [R.CREATED, D2C_STAGE.CANCELLED, D2C_STAGE.CLOSED, D2C_PACKAGE_STATUS.CANCELLED, D2C_PACKAGE_STATUS.CANCELLED, R.FAILED, ...scope.args, D2C_SETUP.MAX_ROWS],
);

export interface D2cAlerts { duplicates: DupCase[]; setup: SetupIssues; checkedAt: string; capped: boolean; vendorItems: VendorItemsView }

/** The hint from the vendor lists the supplier-list step keeps (read only: never a Uniware call here). */
export const hintFromRecord = (rec: Pick<VendorItemsRecord, 'vendorsAt'>): VendorHint => (refused, routeNow, facility) => {
  const c = rec.vendorsAt[facility.trim().toLowerCase()];
  return vendorHintOf(refused, routeNow, c && !c.error ? c.vendors : null, facility);
};

let memo: { at: number; p: Promise<D2cAlerts> } | null = null;

const loadAlerts = async (): Promise<D2cAlerts> => {
  const settings = await readSettings();
  const scope = testScopeSql(settings);
  const [rec, rows, vendorRec] = await Promise.all([readDupRecord(), setupRows(scope), readVendorItemsRecord()]);
  const duplicates = Object.values(rec.cases).filter(isConfirmedOpen).sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt));
  return {
    duplicates, setup: setupIssuesOf(rows, hintFromRecord(vendorRec)), checkedAt: new Date().toISOString(), capped: rows.length >= D2C_SETUP.MAX_ROWS,
    vendorItems: vendorItemsView(vendorRec, currentVendorItemsMode(settings, null)),
  };
};

/**
 * GET /d2c-transfers/alerts: open two-live-POs cases confirmed by a fresh read (same ReferenceNo and ReferenceOrder;
 * old-rule cases stay hidden until the sync reads them again) + the setup check; one answer per CACHE_MS.
 */
export const d2cAlerts = (): Promise<D2cAlerts> => {
  const now = Date.now();
  if (memo && now - memo.at < D2C_SETUP.CACHE_MS) return memo.p;
  const p = loadAlerts();
  memo = { at: now, p };
  p.catch(() => {
    if (memo?.p === p) memo = null;
  });
  return p;
};

/** Forget the memo (API tests change the data between calls). */
export const resetAlertsMemo = (): void => {
  memo = null;
};
