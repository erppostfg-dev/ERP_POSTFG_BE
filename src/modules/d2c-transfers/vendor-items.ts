import { AppDataSource } from '../../config/data-source';
import { env, PROD_DATABASE } from '../../config/env';
import {
  D2C_INWARD_PO, D2C_PACKAGE_STATUS, D2C_REQUEST_STATE, D2C_STAGE, D2C_SYNC, D2C_VENDOR_ITEMS, d2cVendorItemsRemark, ERROR_CODES, TABLES,
} from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { PoInvoiceSkuQty } from '../../entities';
import { AppError, appError } from '../../utils/AppError';
import { logError } from '../../utils/classify-error';
import { log } from '../../utils/logger';
import { withLock } from '../intransit/s3/lock';
import { HttpError, sleep as realSleep } from '../intransit/sources/http';
import { HandPoLookup } from './hand-po';
import { createInwardFor, InwardResult, inwardItemsOf } from './inward-po.service';
import { addDays, todayIst } from './reference';
import { D2cSettings, jsonOf, readSettings } from './settings';
import { resetAlertsMemo, routeVendorSql } from './setup-check';
import { testScopeSql } from './test-mode';
import { Actor } from './transfers.service';
import { errorText, refusalOf, uniwareClient, UniwarePoster, upsertVendorItem, vendorsAt } from './uniware-transfers';
import { parseVendorCatalog, uniwareVendorCatalogFetcher, VendorCatalog, VendorCatalogFetcher } from './vendor-catalog';
import { parseRefusals, refusalKindOf } from './vendor-refusal';
import {
  currentVendorItemsMode, dailyOf, pairKey, readVendorItemsRecord, saveVendorItemsRecord, VendorItemsMode, VendorItemsRecord, VendorPair, VendorPairState,
} from './vendor-items-state';

/*
 * Supplier lists auto-fix (user, 2026-12-15; plan d2c-vendor-autosetup v2). Uniware refuses an inward PO with "Item
 * not configured to purchase from vendor sku:X" when a product is not on the vendor's list at the receiving warehouse,
 * and names ONE product per refusal. This step, after the automatic inward PO in each sync run (and on Fix now):
 *   1. failed inward POs with that refusal, grouped by (route vendor, receiving warehouse); at most MAX_PAIRS_PER_RUN
 *      pairs, those with new failures first; a pair is read when it has a new failure or was checked RECHECK_MS ago;
 *   2. the vendor's list at that warehouse, read FRESH (Vendor Item Master export); unreadable -> nothing written, the
 *      warehouse waits EXPORT_BACKOFF_MS;
 *   3. live only: every PO product COMPLETELY ABSENT from the list is added (price 1, enabled; never inventory /
 *      priority; a row there already, switched off too, is never sent), at most DAILY_CAP calls a day (IST);
 *   4. live only: the pair's failed invoices whose every product is now on the list (and not switched off) are retried
 *      once through createInwardFor (same code, same warehouse); the same refusal again = stuck, no more automatic tries.
 * Vendor-code refusals ("Vendor [X] is not configured for the facility [Y]") are REPORT ONLY: the warehouse's vendor
 * list is read (read only, dry run too) for the "did you mean" hint of the alerts. Vendors are never created or edited.
 * Live only when currentVendorItemsMode allows; anything else is a dry run that writes only its own record.
 * Own MySQL lock (d2c-vendor-items, no wait): the sync step and Fix now never run together.
 */

const LOG = '[d2c-vendor-items]';
const R = D2C_REQUEST_STATE;
const V = D2C_VENDOR_ITEMS;
const low = (s: string) => s.trim().toLowerCase();
const cut = (s: string, n: number = V.TEXT_MAX) => (s.length > n ? s.slice(0, n) : s);
const msg = (err: unknown) => cut(err instanceof AppError ? err.message : errorText(err));

// ---- candidates ------------------------------------------------------------------------------------------------------

export interface VendorCandidate {
  id: string;
  error: string;
  /** The PO's products (dispatched > 0). */
  skus: string[];
  sender: string | null;
  /** Where the inward PO was asked for (receiving_facility_code), else the location's receiving warehouse now. */
  facility: string | null;
  /** The route's vendor code now. */
  vendor: string | null;
  requestedAt: string | null;
}

interface CandidateRow {
  id: string | number; err: string | null; sku_qty: unknown; sender: string | null; facility: string | null; vendor: string | null; requested_at: Date | string | null;
}

/** FAILED inward POs of live transfers refused about the vendor (either kind), oldest first. */
export const vendorItemCandidates = async (scope: { sql: string; args: unknown[] }): Promise<VendorCandidate[]> => {
  const rows = await AppDataSource.query<CandidateRow[]>(
    `SELECT i.id, i.inward_po_error err, i.sku_qty, p.facility sender, COALESCE(i.receiving_facility_code, rf.code) facility, ${routeVendorSql} vendor,
            i.inward_po_requested_at requested_at
       FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
       LEFT JOIN ${TABLES.DETAILS_CHANNELS} d ON d.id = p.locationId
       LEFT JOIN ${TABLES.MASTER_FACILITIES} rf ON rf.id = d.transfer_facility_id
      WHERE p.transferCode IS NOT NULL AND p.soState = ? AND p.transferStage NOT IN (?, ?) AND UPPER(TRIM(COALESCE(p.uniwareStatus, ''))) <> ?
        AND COALESCE(i.package_status, '') <> ? AND i.inward_po_state = ?
        AND (i.inward_po_error LIKE ? OR i.inward_po_error LIKE ?)${scope.sql}
      ORDER BY i.id DESC LIMIT ?`,
    [R.CREATED, D2C_STAGE.CANCELLED, D2C_STAGE.CLOSED, D2C_PACKAGE_STATUS.CANCELLED, D2C_PACKAGE_STATUS.CANCELLED, R.FAILED,
      '%not configured to purchase from vendor%', '%is not configured for the facility%', ...scope.args, V.CANDIDATES_MAX],
  );
  return rows.map((r) => ({
    id: String(r.id), error: r.err ?? '', skus: inwardItemsOf(jsonOf<PoInvoiceSkuQty | null>(r.sku_qty, null)).map((x) => x.sku),
    sender: r.sender, facility: r.facility?.trim() || null, vendor: r.vendor?.trim() || null,
    requestedAt: r.requested_at ? new Date(r.requested_at).toISOString() : null,
  }));
};

// ---- pure rules (unit-tested) ----------------------------------------------------------------------------------------

export interface SkuPair { key: string; vendor: string; facility: string; invoices: VendorCandidate[] }

/** The SKU-refusal candidates by (route vendor, warehouse); rows without either are left (the setup check lists them). */
export const skuPairsOf = (rows: VendorCandidate[]): Map<string, SkuPair> => {
  const m = new Map<string, SkuPair>();
  for (const r of rows) {
    if (refusalKindOf(r.error) !== 'sku_catalog' || !r.vendor || !r.facility) continue;
    const key = pairKey(r.vendor, r.facility);
    const g = m.get(key) ?? { key, vendor: r.vendor, facility: r.facility, invoices: [] };
    g.invoices.push(r);
    m.set(key, g);
  }
  return m;
};

/** Warehouses named by the vendor-code refusals (the parsed facility, else the row's). */
export const vendorCodeFacilitiesOf = (rows: VendorCandidate[]): string[] => {
  const m = new Map<string, string>();
  for (const r of rows) {
    if (refusalKindOf(r.error) !== 'vendor_code') continue;
    const named = parseRefusals(r.error).vendorCodes.map((v) => v.facility);
    for (const f of named.length ? named : r.facility ? [r.facility] : []) if (!m.has(low(f))) m.set(low(f), f);
  }
  return [...m.values()];
};

type Tried = VendorItemsRecord['tried'];

/** Retried before with this same refusal = stuck (only a changed error, or Fix now, tries again). */
export const isStuck = (inv: Pick<VendorCandidate, 'id' | 'error'>, tried: Tried): boolean => tried[inv.id]?.error === cut(inv.error);
export const isEligible = (inv: Pick<VendorCandidate, 'id' | 'error'>, tried: Tried): boolean => !isStuck(inv, tried);

/** Does the pair need a read of its list in this run? */
export const pairNeedsWork = (
  pair: SkuPair, rec: VendorItemsRecord, mode: Pick<VendorItemsMode, 'live'>, now: number, force = false,
): boolean => {
  if (force) return true;
  const busyFacility = Object.values(rec.pairs).some((x) => low(x.facility) === low(pair.facility) && x.state === 'catalog_unreadable'
    && !!x.checkedAt && now - Date.parse(x.checkedAt) < V.EXPORT_BACKOFF_MS);
  if (busyFacility) return false;
  const p = rec.pairs[pair.key];
  const checked = p?.checkedAt ? Date.parse(p.checkedAt) : 0;
  const stale = !p?.checkedAt || now - checked >= V.RECHECK_MS;
  if (!mode.live) return stale;
  if (p?.state === 'capped' && dailyOf(rec, todayIst(new Date(now))).calls >= V.DAILY_CAP) return false;
  const fresh = pair.invoices.some((i) => isEligible(i, rec.tried) && (!p?.checkedAt || !i.requestedAt || Date.parse(i.requestedAt) > checked));
  return fresh || stale;
};

export interface PairPlan {
  /** PO products absent from the list (first spelling, sorted). */
  missing: string[];
  /** PO products whose rows are switched off. */
  disabledHit: string[];
  /** What may be added now (the day's cap). */
  toMap: string[];
  capped: boolean;
}

export const planPair = (f: { invoices: Pick<VendorCandidate, 'skus'>[]; present: Set<string>; disabled: Set<string>; capLeft: number }): PairPlan => {
  const all = new Map<string, string>();
  for (const i of f.invoices) for (const s of i.skus) if (!all.has(low(s))) all.set(low(s), s);
  const skus = [...all.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const missing = skus.filter(([k]) => !f.present.has(k)).map(([, s]) => s);
  const disabledHit = skus.filter(([k]) => f.present.has(k) && f.disabled.has(k)).map(([, s]) => s);
  const left = Math.max(0, f.capLeft);
  return { missing, disabledHit, toMap: missing.slice(0, left), capped: missing.length > left };
};

/** Invoices to retry: every product now on the list and switched on; not stuck (Fix now: force). */
export const retryable = (
  invoices: VendorCandidate[], onList: Set<string>, disabled: Set<string>, tried: Tried, force = false,
): VendorCandidate[] => invoices.filter((i) => i.skus.length > 0 && i.skus.every((s) => onList.has(low(s)) && !disabled.has(low(s))) && (force || isEligible(i, tried)));

/** Keep the record small: pairs / lists idle for a week with no failed invoice go, tried = still-failed invoices only. */
export const pruneRecord = (rec: VendorItemsRecord, live: { pairs: Set<string>; ids: Set<string>; facilities: Set<string> }, now: number): void => {
  const idle = (at: string | null | undefined) => !at || now - Date.parse(at) > V.IDLE_DROP_MS;
  rec.pairs = Object.fromEntries(Object.entries(rec.pairs)
    .filter(([k, p]) => live.pairs.has(k) || !idle(p.at))
    .sort((a, b) => (b[1].at ?? '').localeCompare(a[1].at ?? ''))
    .slice(0, V.PAIRS_MAX));
  rec.tried = Object.fromEntries(Object.entries(rec.tried)
    .filter(([id]) => live.ids.has(id))
    .sort((a, b) => b[1].at.localeCompare(a[1].at))
    .slice(0, V.TRIED_MAX));
  rec.vendorsAt = Object.fromEntries(Object.entries(rec.vendorsAt).filter(([f, v]) => live.facilities.has(f) || !idle(v.at)));
};

// ---- one run (no database of its own: tested with fakes) -------------------------------------------------------------

export interface VendorItemCounts { pairs: number; calls: number; mapped: number; wouldMap: number; retried: number; created: number; error: string | null }

export interface VendorItemsDeps {
  api: UniwarePoster;
  fetchCatalog: VendorCatalogFetcher;
  /** Retries one failed invoice (createInwardFor with the remark). */
  retry: (invoiceId: string, remark: string) => Promise<InwardResult>;
  modeOf: (facility: string) => VendorItemsMode;
  /** Saves the record (after each pair, and at the end). */
  save: (rec: VendorItemsRecord) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface VendorItemsRunInput {
  rows: VendorCandidate[];
  rec: VendorItemsRecord;
  /** Fix now: this pair only, every check skipped. */
  only?: string;
  force?: boolean;
  by: Actor | null;
  /** The run's overall mode (lastRun). */
  mode: VendorItemsMode;
}

const isThrottle = (err: unknown) => err instanceof HttpError;

const readCatalog = async (deps: VendorItemsDeps, pair: SkuPair): Promise<{ cat: VendorCatalog } | { error: string; throttled: boolean }> => {
  try {
    return { cat: parseVendorCatalog(await deps.fetchCatalog(pair.facility), pair.vendor) };
  } catch (first) {
    if (isThrottle(first)) return { error: msg(first), throttled: true };
    try {
      return { cat: parseVendorCatalog(await deps.fetchCatalog(pair.facility, true), pair.vendor) };
    } catch (err) {
      return { error: msg(err), throttled: isThrottle(err) };
    }
  }
};

/** One pair; returns throttled = stop the run (no answer / 429). */
const runPair = async (
  pair: SkuPair, rec: VendorItemsRecord, deps: VendorItemsDeps, o: { by: Actor | null; force: boolean; counts: VendorItemCounts; retriesLeft: { n: number } },
): Promise<boolean> => {
  const now = () => (deps.now ?? (() => new Date()))();
  const pause = deps.sleep ?? realSleep;
  const mode = deps.modeOf(pair.facility);
  const at = now().toISOString();
  const prev = rec.pairs[pair.key];
  const put = (p: Partial<VendorPair> & { state: VendorPairState }) => {
    rec.pairs[pair.key] = {
      vendor: pair.vendor, facility: pair.facility, reason: null, checkedAt: at, vendorRows: 0, missing: [], mapped: [], mappedTotal: prev?.mappedTotal ?? 0,
      disabled: [], errors: [], retried: 0, created: 0, stillFailed: 0, by: o.by?.id ?? null, at: now().toISOString(), ...p,
    };
  };
  o.counts.pairs++;
  const read = await readCatalog(deps, pair);
  if ('error' in read) {
    put({ state: 'catalog_unreadable', reason: `could not read the supplier list: ${read.error}` });
    return read.throttled;
  }
  const { cat } = read;
  // no row at all for this vendor: the file or the code is off; never add every product blind (2026-12-15)
  if (!cat.rows) {
    put({ state: 'catalog_unreadable', reason: `the supplier list has no row for ${pair.vendor} at ${pair.facility}: check the vendor code; nothing added` });
    return false;
  }
  const today = todayIst(now());
  rec.daily = dailyOf(rec, today);
  const plan = planPair({ invoices: pair.invoices, present: cat.present, disabled: cat.disabled, capLeft: mode.live ? V.DAILY_CAP - rec.daily.calls : Number.MAX_SAFE_INTEGER });
  const lists = { vendorRows: cat.rows, missing: plan.missing.slice(0, V.LIST_MAX), disabled: plan.disabledHit.slice(0, V.LIST_MAX) };
  if (!mode.live) {
    o.counts.wouldMap += plan.missing.length;
    const state: VendorPairState = mode.notAllowed ? 'not_allowed' : plan.missing.length ? 'would_map' : plan.disabledHit.length ? 'disabled_rows' : 'nothing_missing';
    put({ state, reason: mode.reason, ...lists });
    return false;
  }
  // live: add what is absent (never a row that is there), one call at a time
  const mapped: string[] = [];
  const errors: { sku: string; error: string }[] = [];
  let stop: string | null = null;
  for (const [n, sku] of plan.toMap.entries()) {
    if (n > 0) await pause(D2C_SYNC.CALL_GAP_MS);
    rec.daily = { day: today, calls: rec.daily.calls + 1 };
    o.counts.calls++;
    try {
      await upsertVendorItem(deps.api, { facility: pair.facility, vendor: pair.vendor, sku });
      mapped.push(sku);
    } catch (err) {
      if (refusalOf(err)) errors.push({ sku, error: msg(err) });
      else {
        stop = `no answer from Uniware adding ${sku}: ${msg(err)}`;
        break;
      }
    }
  }
  o.counts.mapped += mapped.length;
  const mappedTotal = (prev?.mappedTotal ?? 0) + mapped.length;
  const base = { ...lists, mapped: mapped.slice(0, V.LIST_MAX), mappedTotal, errors: errors.slice(0, V.ERRORS_MAX) };
  if (stop) {
    put({ state: 'error', reason: stop, ...base });
    o.counts.error = stop;
    return true;
  }
  // retry the failed inward POs whose every product is now on the list
  const onList = new Set([...cat.present, ...mapped.map(low)]);
  const stuckBefore = pair.invoices.filter((i) => isStuck(i, rec.tried) && !o.force);
  const todo = retryable(pair.invoices, onList, cat.disabled, rec.tried, o.force).slice(0, Math.max(0, o.retriesLeft.n));
  const mappedLow = new Set(mapped.map(low));
  let retried = 0;
  let created = 0;
  let stillFailed = 0;
  let stuckNow = 0;
  let throttled = false;
  for (const [n, inv] of todo.entries()) {
    if (n > 0 || plan.toMap.length) await pause(D2C_SYNC.CALL_GAP_MS);
    const r = await deps.retry(inv.id, d2cVendorItemsRemark(pair.vendor, pair.facility, inv.skus.filter((s) => mappedLow.has(low(s)))));
    o.retriesLeft.n--;
    if (r.outcome === 'skipped') continue;
    retried++;
    rec.tried[inv.id] = { at: now().toISOString(), error: cut(inv.error) };
    if (r.outcome === 'created' || r.outcome === 'linked') created++;
    else if (r.outcome === 'failed') {
      stillFailed++;
      if ((r.error ?? '') === inv.error) stuckNow++;
    } else {
      // unknown: a 429 / no answer (createInwardFor reconciles it later): stop the run
      throttled = true;
      o.counts.error = `no answer from Uniware retrying invoice ${inv.id}`;
      break;
    }
  }
  o.counts.retried += retried;
  o.counts.created += created;
  const stuck = stuckBefore.length + stuckNow;
  const state: VendorPairState = plan.capped ? 'capped' : errors.length ? 'error' : plan.disabledHit.length ? 'disabled_rows' : stuck ? 'stuck'
    : mapped.length || retried ? 'mapped' : 'nothing_missing';
  const reason = state === 'capped' ? `daily limit ${V.DAILY_CAP} reached: ${plan.missing.length - plan.toMap.length} product(s) wait for tomorrow`
    : state === 'error' ? `Uniware refused ${errors.length} product(s)`
    : state === 'disabled_rows' ? `${plan.disabledHit.length} product(s) switched off in Uniware: enable by hand`
    : state === 'stuck' ? `${stuck} inward PO(s) still refused after the fix`
    : null;
  put({ state, reason, ...base, retried, created, stillFailed });
  return throttled;
};

/** Vendor lists for the hint (read only, dry run too): warehouses of current vendor-code refusals, oldest cache first. */
const refreshVendorLists = async (facilities: string[], rec: VendorItemsRecord, deps: VendorItemsDeps): Promise<boolean> => {
  const now = (deps.now ?? (() => new Date()))();
  const due = facilities.filter((f) => {
    const c = rec.vendorsAt[low(f)];
    return !c || now.getTime() - Date.parse(c.at) >= (c.error ? V.EXPORT_BACKOFF_MS : V.VENDORS_TTL_MS);
  }).slice(0, V.VENDORS_PER_RUN);
  for (const [n, f] of due.entries()) {
    if (n > 0) await (deps.sleep ?? realSleep)(D2C_SYNC.CALL_GAP_MS);
    try {
      const vendors = (await vendorsAt(deps.api, f, now)).slice(0, V.VENDORS_MAX);
      rec.vendorsAt[low(f)] = { at: now.toISOString(), vendors, error: null };
    } catch (err) {
      rec.vendorsAt[low(f)] = { at: now.toISOString(), vendors: rec.vendorsAt[low(f)]?.vendors ?? [], error: msg(err) };
      if (isThrottle(err)) return true;
    }
  }
  return false;
};

/** One run over the candidates (the record is changed in place and saved through deps.save). */
export const runVendorItemsOnce = async (input: VendorItemsRunInput, deps: VendorItemsDeps): Promise<{ counts: VendorItemCounts; throttled: boolean }> => {
  const { rec, rows } = input;
  const now = (deps.now ?? (() => new Date()))();
  const counts: VendorItemCounts = { pairs: 0, calls: 0, mapped: 0, wouldMap: 0, retried: 0, created: 0, error: null };
  const pairs = skuPairsOf(rows);
  const facilities = vendorCodeFacilitiesOf(rows);
  pruneRecord(rec, { pairs: new Set(pairs.keys()), ids: new Set(rows.map((r) => r.id)), facilities: new Set(facilities.map(low)) }, now.getTime());
  rec.daily = dailyOf(rec, todayIst(now));
  const force = input.force === true;
  const isNew = (p: SkuPair) => p.invoices.some((i) => !rec.tried[i.id]);
  const todo = (input.only ? [pairs.get(input.only)].filter((p): p is SkuPair => !!p) : [...pairs.values()])
    .filter((p) => pairNeedsWork(p, rec, deps.modeOf(p.facility), now.getTime(), force))
    .sort((a, b) => Number(isNew(b)) - Number(isNew(a)) || Number(a.invoices[0].id) - Number(b.invoices[0].id))
    .slice(0, V.MAX_PAIRS_PER_RUN);
  let throttled = false;
  const retriesLeft = { n: V.MAX_RETRIES_PER_RUN };
  for (const pair of todo) {
    throttled = await runPair(pair, rec, deps, { by: input.by, force, counts, retriesLeft });
    await deps.save(rec);
    if (throttled) break;
  }
  if (!throttled && !input.only) throttled = await refreshVendorLists(facilities, rec, deps);
  if (throttled && !counts.error) counts.error = 'Uniware answered 429 / no answer: stopped, the next run carries on';
  rec.lastRun = { at: now.toISOString(), mode: input.mode.live ? 'live' : 'dry_run', reason: input.mode.reason, ...counts };
  await deps.save(rec);
  return { counts, throttled };
};

// ---- with the database: the sync step + Fix now ----------------------------------------------------------------------

const EMPTY_COUNTS = (error: string | null): VendorItemCounts => ({ pairs: 0, calls: 0, mapped: 0, wouldMap: 0, retried: 0, created: 0, error });

const depsOf = (
  settings: D2cSettings, api: UniwarePoster, by: Actor | null, dryRunAsked: boolean, fetchCatalog?: VendorCatalogFetcher,
): VendorItemsDeps => {
  const today = todayIst();
  const dates = { receiveBy: addDays(today, D2C_INWARD_PO.AUTO_RECEIVE_BY_DAYS), expiry: addDays(today, D2C_INWARD_PO.EXPIRY_DAYS) };
  const lookup = new HandPoLookup(api, () => realSleep(D2C_SYNC.CALL_GAP_MS));
  let fetcher = fetchCatalog;
  return {
    api,
    // the export needs the full client (jobs + download): built only when a list is read
    fetchCatalog: (facility, base) => {
      fetcher ??= uniwareVendorCatalogFetcher(uniwareClient());
      return fetcher(facility, base);
    },
    retry: (id, remark) => createInwardFor(id, by, dates, api, lookup, { remark }),
    modeOf: (facility) => currentVendorItemsMode(settings, facility, dryRunAsked),
    save: async (rec) => {
      await saveVendorItemsRecord(rec);
    },
  };
};

const runLocked = async (
  settings: D2cSettings, o: { scope: { sql: string; args: unknown[] }; api: UniwarePoster; by: Actor | null; only?: string; dryRunAsked?: boolean; fetchCatalog?: VendorCatalogFetcher },
) => {
  const rows = await vendorItemCandidates(o.scope);
  const rec = await readVendorItemsRecord();
  const r = await runVendorItemsOnce(
    { rows, rec, only: o.only, force: !!o.only, by: o.by, mode: currentVendorItemsMode(settings, null, o.dryRunAsked) },
    depsOf(settings, o.api, o.by, o.dryRunAsked === true, o.fetchCatalog),
  );
  if (r.counts.calls || r.counts.retried || r.counts.error) log.info(LOG_SOURCE.APP, `${LOG} ${JSON.stringify(r.counts)}`);
  resetAlertsMemo();
  return r;
};

/** The sync's step (after the automatic inward PO): busy elsewhere = skipped. Errors are the caller's to log. */
export const runVendorItemsStep = async (
  settings: D2cSettings, o: { scope: { sql: string; args: unknown[] }; api: UniwarePoster; fetchCatalog?: VendorCatalogFetcher },
): Promise<{ counts: VendorItemCounts; throttled: boolean }> => {
  // the timer reads Uniware's supplier lists (exports) only on the prod database, even as a dry run: dev / laptop
  // would only load the shared Uniware user. Fix now still works anywhere (2026-12-15).
  if ((env.db.name ?? '').trim() !== PROD_DATABASE) return { counts: EMPTY_COUNTS(null), throttled: false };
  try {
    return await withLock(V.LOCK, () => runLocked(settings, { ...o, by: null }), 0);
  } catch (err) {
    if (err instanceof AppError && err.code === ERROR_CODES.INTRANSIT_BUSY) return { counts: EMPTY_COUNTS('busy: another run is going on'), throttled: false };
    throw err;
  }
};

/** { vendor, facility, dryRun? } of Fix now (400 with every problem). */
export const vendorItemsRunBodyOf = (body: unknown): { vendor: string; facility: string; dryRun: boolean } => {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const problems: { field: string; code: string; message: string }[] = [];
  if (!text(b.vendor)) problems.push({ field: 'vendor', code: ERROR_CODES.FIELD_REQUIRED, message: 'vendor is required (the vendor code)' });
  if (!text(b.facility)) problems.push({ field: 'facility', code: ERROR_CODES.FIELD_REQUIRED, message: 'facility is required (the receiving warehouse code)' });
  if (b.dryRun !== undefined && typeof b.dryRun !== 'boolean') problems.push({ field: 'dryRun', code: ERROR_CODES.FIELD_NOT_BOOLEAN, message: 'dryRun must be true or false' });
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  return { vendor: text(b.vendor), facility: text(b.facility), dryRun: b.dryRun === true };
};

/**
 * POST /d2c-transfers/vendor-items/run (Fix now): the pair must have failed inward POs refused for its list (else 400);
 * the run takes the step's lock (busy = 409 INTRANSIT_BUSY) and goes on in the background -> 202 { state: 'started' }.
 * Same guards as the sync's step: a dry run unless live.
 */
export const startVendorItemsRun = async (body: unknown, by: Actor, o: { api?: UniwarePoster; fetchCatalog?: VendorCatalogFetcher } = {}): Promise<{ state: 'started' }> => {
  const b = vendorItemsRunBodyOf(body);
  const settings = await readSettings();
  const scope = testScopeSql(settings);
  const key = pairKey(b.vendor, b.facility);
  if (!skuPairsOf(await vendorItemCandidates(scope)).has(key)) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{
      field: 'vendor', code: ERROR_CODES.FIELD_NOT_ONE_OF,
      message: `no failed inward PO waits for ${b.vendor}'s supplier list at ${b.facility}`,
    }]);
  }
  const api = o.api ?? uniwareClient();
  await new Promise<void>((resolve, reject) => {
    let started = false;
    withLock(V.LOCK, async () => {
      started = true;
      resolve();
      await runLocked(settings, { scope, api, by, only: key, dryRunAsked: b.dryRun, fetchCatalog: o.fetchCatalog });
    }, 0).catch((err) => {
      if (!started) reject(err instanceof Error ? err : new Error(String(err)));
      else logError(LOG_SOURCE.APP, `${LOG} Fix now ${key} failed`, err);
    });
  });
  return { state: 'started' };
};
