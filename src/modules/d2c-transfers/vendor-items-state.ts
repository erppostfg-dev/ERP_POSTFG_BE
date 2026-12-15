import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { D2C_STATE_KEY, D2C_VENDOR_ITEMS, TABLES } from '../../constants';
import { currentLiveMode, facilityAllowed, LiveMode } from './auto-mode';
import { todayIst } from './reference';
import { D2cSettings, jsonOf } from './settings';

/*
 * The record of the supplier lists auto-fix (app_state d2c:vendor-items, 2026-12-15; bounded, no migration) + its mode
 * and the view GET /d2c-transfers/alerts shows. The step itself is vendor-items.ts; the alerts (setup-check.ts) read
 * this record only and never call Uniware.
 */

export type VendorPairState =
  | 'mapped' | 'would_map' | 'nothing_missing' | 'disabled_rows' | 'capped' | 'catalog_unreadable' | 'not_allowed' | 'stuck' | 'error';

export interface VendorPair {
  vendor: string; facility: string; state: VendorPairState; reason: string | null;
  /** When the vendor's list was last read (or tried). */
  checkedAt: string | null;
  vendorRows: number;
  /** PO SKUs absent from the list at the last check (<= LIST_MAX). */
  missing: string[];
  /** Added by the last run (<= LIST_MAX); mappedTotal = every run. */
  mapped: string[];
  mappedTotal: number;
  /** PO SKUs whose rows are switched off in Uniware (left alone, reported). */
  disabled: string[];
  errors: { sku: string; error: string }[];
  /** Failed inward POs retried by the last run, made, still failed. */
  retried: number; created: number; stillFailed: number;
  /** users.id of a Fix now, null = the sync. */
  by: number | string | null;
  at: string;
}

export interface VendorRun {
  at: string; mode: 'live' | 'dry_run'; reason: string | null; pairs: number; calls: number; mapped: number; wouldMap: number;
  retried: number; created: number; error: string | null;
}

export interface VendorItemsRecord {
  /** Product additions sent today (IST); refused ones count too. */
  daily: { day: string; calls: number };
  /** 'vendor|facility' (lower case). */
  pairs: Record<string, VendorPair>;
  /** Invoices retried, with the error they had then (same error again = stuck, no more automatic retries). */
  tried: Record<string, { at: string; error: string }>;
  /** Vendor lists per warehouse (the "did you mean" hint). */
  vendorsAt: Record<string, { at: string; vendors: { code: string; enabled: boolean }[]; error: string | null }>;
  lastRun: VendorRun | null;
}

export const emptyVendorItemsRecord = (): VendorItemsRecord => ({ daily: { day: todayIst(), calls: 0 }, pairs: {}, tried: {}, vendorsAt: {}, lastRun: null });

export const pairKey = (vendor: string, facility: string): string => `${vendor.trim().toLowerCase()}|${facility.trim().toLowerCase()}`;

export const readVendorItemsRecord = async (): Promise<VendorItemsRecord> => {
  const [row] = await AppDataSource.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [D2C_STATE_KEY.VENDOR_ITEMS]);
  const r = jsonOf<Partial<VendorItemsRecord>>(row?.value, {});
  const e = emptyVendorItemsRecord();
  return {
    daily: r.daily && typeof r.daily.day === 'string' ? { day: r.daily.day, calls: Number(r.daily.calls) || 0 } : e.daily,
    pairs: r.pairs && typeof r.pairs === 'object' ? r.pairs : {},
    tried: r.tried && typeof r.tried === 'object' ? r.tried : {},
    vendorsAt: r.vendorsAt && typeof r.vendorsAt === 'object' ? r.vendorsAt : {},
    lastRun: r.lastRun ?? null,
  };
};

export const saveVendorItemsRecord = (r: VendorItemsRecord) => AppDataSource.query(
  `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), NOW())
   ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
  [D2C_STATE_KEY.VENDOR_ITEMS, JSON.stringify(r)],
);

/** Today's count (a new IST day starts at 0). */
export const dailyOf = (r: Pick<VendorItemsRecord, 'daily'>, today = todayIst()): { day: string; calls: number } =>
  r.daily?.day === today ? { day: today, calls: r.daily.calls } : { day: today, calls: 0 };

// ---- mode ----------------------------------------------------------------------------------------------------------

export interface VendorItemsMode extends LiveMode {
  /** The warehouse is not in D2C_AUTO_INWARD_FACILITIES (reported as "would add"). */
  notAllowed?: boolean;
}

/**
 * Writes only when the shared guard allows (prod DB + D2C_VENDOR_ITEMS_LIVE, not laptop / all facilities / test-only /
 * a dry run asked), Uniware writes are on (env + d2c:settings live) and the warehouse is on the auto inward list.
 * `facilityAllowed` null = no warehouse yet (the view): only a non-empty list is needed.
 */
export const vendorItemsModeOf = (
  base: LiveMode, f: { envWrites: boolean; settingsLive: boolean; facilities: string[]; facilityAllowed: boolean | null },
): VendorItemsMode => {
  if (!base.live) return base;
  if (!f.envWrites) return { live: false, reason: 'D2C_UNIWARE_WRITES is not true' };
  if (!f.settingsLive) return { live: false, reason: 'd2c:settings live is off' };
  if (!f.facilities.length) return { live: false, reason: 'D2C_AUTO_INWARD_FACILITIES is empty', notAllowed: true };
  if (f.facilityAllowed === false) return { live: false, reason: 'warehouse not in D2C_AUTO_INWARD_FACILITIES', notAllowed: true };
  return base;
};

export const currentVendorItemsMode = (settings: Pick<D2cSettings, 'live'>, facility: string | null, dryRunAsked = false): VendorItemsMode => {
  const facilities = env.d2c.autoInward.facilities;
  return vendorItemsModeOf(currentLiveMode('D2C_VENDOR_ITEMS_LIVE', env.d2c.vendorItems.liveFlag, dryRunAsked), {
    envWrites: env.d2c.uniwareWrites, settingsLive: settings.live === true, facilities,
    facilityAllowed: facility === null ? null : facilityAllowed(facility, facilities),
  });
};

// ---- the view (GET /d2c-transfers/alerts) --------------------------------------------------------------------------

export interface VendorItemsView {
  live: boolean; reason: string | null;
  daily: { day: string; calls: number; cap: number };
  lastRun: VendorRun | null;
  pairs: (Omit<VendorPair, 'by' | 'vendorRows'> & { key: string })[];
}

/** Pairs newest first. */
export const vendorItemsView = (r: VendorItemsRecord, mode: LiveMode, today = todayIst()): VendorItemsView => ({
  live: mode.live, reason: mode.reason,
  daily: { ...dailyOf(r, today), cap: D2C_VENDOR_ITEMS.DAILY_CAP },
  lastRun: r.lastRun,
  pairs: Object.entries(r.pairs)
    .map(([key, p]) => ({
      key, vendor: p.vendor, facility: p.facility, state: p.state, reason: p.reason ?? null, checkedAt: p.checkedAt ?? null,
      missing: p.missing ?? [], mapped: p.mapped ?? [], mappedTotal: p.mappedTotal ?? 0, disabled: p.disabled ?? [], errors: p.errors ?? [],
      retried: p.retried ?? 0, created: p.created ?? 0, stillFailed: p.stillFailed ?? 0, at: p.at,
    }))
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '')),
});
