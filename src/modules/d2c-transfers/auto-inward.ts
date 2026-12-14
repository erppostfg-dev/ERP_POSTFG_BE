import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { D2C_INWARD_PO, D2C_PACKAGE_STATUS, D2C_REQUEST_STATE, D2C_STAGE, D2C_SYNC, TABLES } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { log } from '../../utils/logger';
import { sleep } from '../intransit/sources/http';
import { currentLiveMode, LiveMode } from './auto-mode';
import { HandPoLookup } from './hand-po';
import { createInwardFor } from './inward-po.service';
import { addDays, todayIst } from './reference';
import { D2cSettings } from './settings';
import { routeVendorSql } from './setup-check';
import { UniwarePoster } from './uniware-transfers';

/*
 * Same-city automatic inward PO (user, 2026-12-09; plan open-sale-r2-plan-v2 s.4): once the picklist of a same-city
 * transfer's package is made in Uniware (package status PICKING or later), the sync creates its inward PO by itself,
 * for the package qty, through the usual reserve -> call -> confirm path (log source system, no user). Runs inside the
 * sync's lock, one invoice at a time with the sync's gap, at most AUTO_MAX_PER_RUN per run.
 * Live only when the shared guard allows (prod DB + D2C_AUTO_INWARD_LIVE) AND Uniware writes are on (env + d2c:settings
 * live) AND D2C_AUTO_INWARD_SINCE is set; only for receiving facilities in D2C_AUTO_INWARD_FACILITIES; only packages
 * first seen after SINCE of transfers whose SO was requested after SINCE. Anything else: a dry run, counted only.
 * Not automatic: a failed request (Ops press Create, same code), a transfer whose earlier package was cancelled with an
 * inward PO (re-pick: cancel that PO in Uniware first).
 * Blocked by setup (2026-12-14): a package whose route has no vendor code is not a candidate (no Uniware call, no note
 * each run; the automation report shows it as blocked); it comes back by itself at the first sync after the vendor code
 * is filled in Masters > Transfer routes.
 */

const R = D2C_REQUEST_STATE;
export const AUTO_NEVER: readonly string[] = ['RETURN_EXPECTED', 'RETURNED'];
const LOG = '[d2c-auto-inward]';

export interface AutoInwardCounts {
  mode: 'live' | 'dry_run';
  reason: string | null;
  candidates: number;
  created: number;
  /** An inward PO made by hand in Uniware found and linked instead (2026-12-11). */
  linked?: number;
  failed: number;
  unknown: number;
  blocked: number;
  wouldCreate: number;
  /** One line per invoice tried (code / why), at most 20. */
  notes: string[];
}

/** Is this receiving facility allowed ('*' = all)? */
export const facilityAllowed = (code: string | null, allowed: string[]): boolean =>
  !!code && (allowed.includes('*') || allowed.some((a) => a.toLowerCase() === code.toLowerCase()));

/** The mode of the automatic step: the shared guard, then the Uniware write switches, SINCE and the allow-list. */
export const autoInwardModeOf = (
  base: LiveMode, f: { envWrites: boolean; settingsLive: boolean; since: string | null; facilities: string[] },
): LiveMode => {
  if (!base.live) return base;
  if (!f.envWrites) return { live: false, reason: 'D2C_UNIWARE_WRITES is not true' };
  if (!f.settingsLive) return { live: false, reason: 'd2c:settings live is off' };
  if (!f.since || Number.isNaN(Date.parse(f.since))) return { live: false, reason: 'D2C_AUTO_INWARD_SINCE is not set' };
  if (!f.facilities.length) return { live: false, reason: 'D2C_AUTO_INWARD_FACILITIES is empty' };
  return base;
};

export const currentAutoInwardMode = (settings: Pick<D2cSettings, 'live'>): LiveMode => autoInwardModeOf(
  currentLiveMode('D2C_AUTO_INWARD_LIVE', env.d2c.autoInward.liveFlag),
  { envWrites: env.d2c.uniwareWrites, settingsLive: settings.live === true, since: env.d2c.autoInward.since, facilities: env.d2c.autoInward.facilities },
);

/** Picklist made or later, but never a returned package (2026-12-11: a return is not a transfer to receive). */
const PICKLIST = (D2C_PACKAGE_STATUS.PICKLIST as string[]).filter((s) => !AUTO_NEVER.includes(s));
const cityEq = `(LOWER(TRIM(COALESCE(sf.pickup_location, ''))) <> '' AND LOWER(TRIM(sf.pickup_location)) = LOWER(TRIM(COALESCE(rf.pickup_location, ''))))`;

export interface AutoCandidate { id: string; receiving: string | null }

/**
 * Invoices for an automatic inward PO: no inward PO yet, picklist made (not returned), same city, route vendor code set,
 * SO created and not CANCELLED in Uniware, transfer not cancelled /
 * closed, no earlier cancelled package holding an inward PO; first seen after `since` (when given). Oldest first.
 */
export const autoInwardCandidates = async (o: { since: string | null; ids?: string[]; scope: { sql: string; args: unknown[] }; limit: number }): Promise<AutoCandidate[]> => {
  const since = o.since ? new Date(o.since) : null;
  const ids = o.ids?.length ? o.ids : null;
  const rows = await AppDataSource.query<{ id: string | number; receiving: string | null }[]>(
    `SELECT i.id, rf.code receiving
       FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
       LEFT JOIN ${TABLES.DETAILS_CHANNELS} d ON d.id = p.locationId
       LEFT JOIN ${TABLES.MASTER_FACILITIES} rf ON rf.id = d.transfer_facility_id
       LEFT JOIN ${TABLES.MASTER_FACILITIES} sf ON sf.id = p.facilityId
      WHERE p.transferCode IS NOT NULL AND p.soState = ? AND p.transferStage NOT IN (?, ?)
        AND UPPER(TRIM(COALESCE(p.uniwareStatus, ''))) <> ?
        AND i.inward_po_state IS NULL AND i.package_status IN (?) AND ${cityEq} AND ${routeVendorSql} IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM ${TABLES.PO_INVOICES} o WHERE o.po_uid = i.po_uid AND o.id <> i.id AND o.package_status = ? AND o.inward_po_state IN (?, ?, ?))
        ${since ? 'AND i.created_at >= ? AND p.soRequestedAt >= ?' : ''}${ids ? ' AND p.uid IN (?)' : ''}${o.scope.sql}
      ORDER BY i.id LIMIT ?`,
    [R.CREATED, D2C_STAGE.CANCELLED, D2C_STAGE.CLOSED, D2C_PACKAGE_STATUS.CANCELLED, PICKLIST, D2C_PACKAGE_STATUS.CANCELLED, R.CREATED, R.REQUESTED, R.UNKNOWN,
      ...(since ? [since, since] : []), ...(ids ? [ids] : []), ...o.scope.args, o.limit],
  );
  return rows.map((r) => ({ id: String(r.id), receiving: r.receiving }));
};

/** The automatic step of one sync run. `throttled` = stop the rest of the run (a 429 / no answer). */
export const runAutoInward = async (
  settings: D2cSettings, o: { ids?: string[]; scope: { sql: string; args: unknown[] }; api: UniwarePoster; held?: Set<string> },
): Promise<{ counts: AutoInwardCounts; throttled: boolean }> => {
  const mode = currentAutoInwardMode(settings);
  const counts: AutoInwardCounts = { mode: mode.live ? 'live' : 'dry_run', reason: mode.reason, candidates: 0, created: 0, linked: 0, failed: 0, unknown: 0, blocked: 0, wouldCreate: 0, notes: [] };
  const note = (s: string) => { if (counts.notes.length < 20) counts.notes.push(s.slice(0, 300)); };
  const allowed = env.d2c.autoInward.facilities;
  const all = await autoInwardCandidates({ since: env.d2c.autoInward.since, ids: o.ids, scope: o.scope, limit: D2C_INWARD_PO.AUTO_MAX_PER_RUN * 3 });
  // a dry run lists what any facility would get; live only the allowed receiving facilities
  // held by an inward PO made by hand in Uniware (hand-po-step): not picked, so they do not take the run's slots
  const free = all.filter((c) => !o.held?.has(c.id));
  const todo = (mode.live ? free.filter((c) => facilityAllowed(c.receiving, allowed)) : free).slice(0, D2C_INWARD_PO.AUTO_MAX_PER_RUN);
  counts.candidates = todo.length;
  if (!mode.live) {
    counts.wouldCreate = todo.length;
    for (const c of todo) note(`would create for invoice ${c.id} (${c.receiving ?? '-'})${facilityAllowed(c.receiving, allowed) ? '' : ': not in D2C_AUTO_INWARD_FACILITIES'}`);
    return { counts, throttled: false };
  }
  const today = todayIst();
  const dates = { receiveBy: addDays(today, D2C_INWARD_PO.AUTO_RECEIVE_BY_DAYS), expiry: addDays(today, D2C_INWARD_PO.EXPIRY_DAYS) };
  let throttled = false;
  const lookup = new HandPoLookup(o.api, () => sleep(D2C_SYNC.CALL_GAP_MS));
  for (const [n, c] of todo.entries()) {
    if (n > 0) await sleep(D2C_SYNC.CALL_GAP_MS);
    const r = await createInwardFor(c.id, null, dates, o.api, lookup);
    if (r.outcome === 'created') counts.created++;
    else if (r.outcome === 'linked') counts.linked = (counts.linked ?? 0) + 1;
    else if (r.outcome === 'failed') counts.failed++;
    else if (r.outcome === 'skipped') counts.blocked++;
    else counts.unknown++;
    note(`${r.transferCode ?? '-'} ${r.invoiceNo ?? c.id}: ${r.outcome}${r.inwardPoCode ? ` ${r.inwardPoCode}` : ''}${r.error ? ` (${r.error})` : ''}`);
    // a 429 / timeout ends as unknown (classifyPo): stop here, the reconcile and the next run carry on
    if (r.outcome === 'unknown') {
      throttled = true;
      break;
    }
  }
  if (counts.created || counts.linked || counts.failed || counts.unknown) log.info(LOG_SOURCE.APP, `${LOG} ${JSON.stringify({ ...counts, notes: undefined })}`);
  return { counts, throttled };
};
