import { AppDataSource } from '../../config/data-source';
import {
  D2C_HAND_PO, D2C_PACKAGE_STATUS, D2C_PO_STATUS, D2C_REQUEST_STATE, D2C_STAGE, D2C_SYNC, isOwnD2cCode, pepimsDispatchedSql, pepimsReadyInvoiceSql, TABLES,
} from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { log } from '../../utils/logger';
import { sleep } from '../intransit/sources/http';
import {
  HandIndex, handPoDecisions, HandPo, HandTransfer, matchingPos, mergePos, readHandIndex, recheckPos, refKey, refreshHandIndex, RefreshBudget,
  saveHandIndex,
} from './hand-po';
import { linkHandPo } from './inward-po.service';
import { errorText, UniwarePoster } from './uniware-transfers';

/*
 * The sync's step for inward POs made by hand in Uniware (2026-12-11, hand-po.ts), before the automatic inward PO and
 * the GRN reads: refresh the index of every receiving facility with a package waiting for an inward PO, read matched
 * POs again when their status is old, link the found ones to their (ready) package, and tell the automatic step which
 * packages are held (so they do not take its slots).
 * 2026-12-14: the facilities where the tool made an inward PO in the last DUP.WATCH_DAYS are refreshed too (after the
 * waiting ones), so the two-live-POs check (po-duplicates.ts) sees the POs made there by hand.
 */

const R = D2C_REQUEST_STATE;
const LOG = '[d2c-hand-po]';

export interface HandPoCounts {
  facilities: number; detailsRead: number; linked: number; held: number;
  /** Facilities whose index does not reach back LOOK_BACK_DAYS yet: Create waits for them. */
  notReady: string[];
  error: string | null;
}

interface Row {
  uid: string | number; poNumber: string | null; orderNo1: string | null; receiving: string | null; id: string | number;
  invoice_display_code: string | null; invoice_code: string | null; package_status: string | null; inward_po_state: string | null;
  inward_po_code: string | null; ready: number | string;
}

interface Waiting { uid: string; receiving: string; t: HandTransfer; ready: Set<string> }

const cityEq = `(LOWER(TRIM(COALESCE(sf.pickup_location, ''))) <> '' AND LOWER(TRIM(sf.pickup_location)) = LOWER(TRIM(COALESCE(rf.pickup_location, ''))))`;

/** Transfers (SO made, not cancelled / closed) with a package waiting for an inward PO, all their packages. */
export const waitingTransfers = async (o: { ids?: string[]; scope: { sql: string; args: unknown[] } }): Promise<Waiting[]> => {
  const ids = o.ids?.length ? o.ids : null;
  const rows = await AppDataSource.query<Row[]>(
    `SELECT p.uid, p.poNumber, p.orderNo1, rf.code receiving, i.id, i.invoice_display_code, i.invoice_code, i.package_status, i.inward_po_state, i.inward_po_code,
            (i.dispatched_at IS NOT NULL OR (${pepimsDispatchedSql('p')} AND ${pepimsReadyInvoiceSql('i')}) OR (${cityEq} AND i.package_status IN (?))) ready
       FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
       LEFT JOIN ${TABLES.DETAILS_CHANNELS} d ON d.id = p.locationId
       LEFT JOIN ${TABLES.MASTER_FACILITIES} rf ON rf.id = d.transfer_facility_id
       LEFT JOIN ${TABLES.MASTER_FACILITIES} sf ON sf.id = p.facilityId
      WHERE p.transferCode IS NOT NULL AND p.soState = ? AND p.transferStage NOT IN (?, ?) AND rf.code IS NOT NULL
        AND EXISTS (SELECT 1 FROM ${TABLES.PO_INVOICES} w WHERE w.po_uid = p.uid AND COALESCE(w.package_status, '') <> ?
                      AND (w.inward_po_state IS NULL OR w.inward_po_state = ?))${ids ? ' AND p.uid IN (?)' : ''}${o.scope.sql}
      ORDER BY p.uid, i.id`,
    [D2C_PACKAGE_STATUS.PICKLIST, R.CREATED, D2C_STAGE.CANCELLED, D2C_STAGE.CLOSED, D2C_PACKAGE_STATUS.CANCELLED, R.FAILED, ...(ids ? [ids] : []), ...o.scope.args],
  );
  const by = new Map<string, Waiting>();
  for (const r of rows) {
    const uid = String(r.uid);
    let w = by.get(uid);
    if (!w) {
      w = { uid, receiving: r.receiving as string, t: { reference: r.poNumber, soCode: r.orderNo1, invoices: [] }, ready: new Set() };
      by.set(uid, w);
    }
    w.t.invoices.push({
      id: String(r.id), nos: [r.invoice_display_code, r.invoice_code], packageStatus: r.package_status, inwardPoState: r.inward_po_state, inwardPoCode: r.inward_po_code,
    });
    if (Number(r.ready)) w.ready.add(String(r.id));
  }
  return [...by.values()];
};

/** Receiving facilities with an inward PO the tool made (own code) in the last DUP.WATCH_DAYS days, package not cancelled. */
export const watchFacilities = async (scope: { sql: string; args: unknown[] }): Promise<string[]> => {
  const rows = await AppDataSource.query<{ f: string; code: string }[]>(
    `SELECT DISTINCT i.receiving_facility_code f, i.inward_po_code code
       FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
      WHERE p.transferCode IS NOT NULL AND i.inward_po_state = ? AND i.inward_po_code IS NOT NULL
        AND i.inward_po_requested_at >= NOW() - INTERVAL ? DAY AND COALESCE(i.package_status, '') <> ? AND i.receiving_facility_code IS NOT NULL${scope.sql}`,
    [R.CREATED, D2C_HAND_PO.DUP.WATCH_DAYS, D2C_PACKAGE_STATUS.CANCELLED, ...scope.args],
  );
  return [...new Set(rows.filter((r) => isOwnD2cCode(r.code)).map((r) => r.f))];
};

/** The facilities to refresh (pure, tested): the waiting ones first, then the watched-only ones, no repeats. */
export const facilityOrder = (waiting: string[], watch: string[]): string[] => [...new Set([...waiting, ...watch])];

const stale = (p: HandPo, now: Date) => p.status !== D2C_PO_STATUS.CANCELLED && now.getTime() - Date.parse(p.checkedAt) > D2C_HAND_PO.RECHECK_MIN * 60_000;

export const runHandPoStep = async (
  api: UniwarePoster, o: { ids?: string[]; scope: { sql: string; args: unknown[] } },
): Promise<{ counts: HandPoCounts; held: Set<string>; index: Map<string, HandIndex>; watched: string[] }> => {
  const counts: HandPoCounts = { facilities: 0, detailsRead: 0, linked: 0, held: 0, notReady: [], error: null };
  const held = new Set<string>();
  const index = new Map<string, HandIndex>();
  const todo = await waitingTransfers(o);
  // Sync now on some rows: only their facilities (the two-live-POs check runs on full runs only)
  const watch = o.ids?.length ? [] : await watchFacilities(o.scope);
  if (!todo.length && !watch.length) return { counts, held, index, watched: watch };
  const now = new Date();
  const pause = () => sleep(D2C_SYNC.CALL_GAP_MS);
  const waitingFacilities = [...new Set(todo.map((w) => w.receiving))];
  const facilities = facilityOrder(waitingFacilities, watch);
  counts.facilities = facilities.length;
  const budget: RefreshBudget = { left: D2C_HAND_PO.MAX_DETAILS_PER_RUN, read: 0 };
  for (const f of facilities) {
    if (counts.error) break;
    try {
      index.set(f, await refreshHandIndex(api, f, budget, now, pause));
    } catch (err) {
      // a 429 / no answer: stop reading (progress saved); the other facilities use what they have
      counts.error = `${f}: ${errorText(err)}`.slice(0, 300);
    }
  }
  counts.detailsRead = budget.read;
  for (const f of facilities) {
    if (!index.has(f)) {
      const idx = await readHandIndex(f);
      if (idx) index.set(f, idx);
    }
    if (waitingFacilities.includes(f) && !index.get(f)?.done) counts.notReady.push(f);
  }
  const dirty = new Set<string>();
  for (const w of todo) {
    const idx = index.get(w.receiving);
    if (!idx) continue;
    let matched = matchingPos(w.t, idx.pos);
    if (!matched.length) continue;
    try {
      if (counts.error) {
        // Uniware not answering: hold what matches, link nothing this run
        for (const d of handPoDecisions(w.t, matched, new Set()).keys()) {
          held.add(d);
          counts.held++;
        }
        continue;
      }
      const old = matched.filter((p) => stale(p, now));
      if (old.length) {
        const { fresh, gone } = await recheckPos(api, w.receiving, old, now, pause);
        idx.pos = mergePos(idx.pos.filter((p) => !gone.includes(p.code)), fresh, now);
        dirty.add(w.receiving);
        matched = matchingPos(w.t, idx.pos);
      }
      const taken = await AppDataSource.query<{ c: string }[]>(`SELECT inward_po_code c FROM ${TABLES.PO_INVOICES} WHERE inward_po_code IN (?)`, [matched.map((p) => p.code)]);
      const takenSet = new Set(taken.map((r) => refKey(r.c)));
      let decisions = handPoDecisions(w.t, matched, takenSet);
      // a PO about to be linked is always read again first (it may have been cancelled since)
      const toLink = new Set([...decisions.values()].flatMap((d) => (d.kind === 'link' ? [d.code] : [])));
      const unread = matched.filter((p) => toLink.has(p.code) && p.checkedAt !== now.toISOString());
      if (unread.length) {
        const { fresh, gone } = await recheckPos(api, w.receiving, unread, now, pause);
        idx.pos = mergePos(idx.pos.filter((p) => !gone.includes(p.code)), fresh, now);
        dirty.add(w.receiving);
        matched = matchingPos(w.t, idx.pos);
        decisions = handPoDecisions(w.t, matched, takenSet);
      }
      for (const [id, d] of decisions) {
        // linked under the row lock (decided again there with fresh invoices)
        if (d.kind === 'link' && w.ready.has(id) && await linkHandPo(w.uid, id, matched)) counts.linked++;
        else {
          held.add(id);
          counts.held++;
        }
      }
    } catch (err) {
      counts.error = counts.error ?? `${w.uid}: ${errorText(err)}`.slice(0, 300);
      log.error(LOG_SOURCE.APP, `${LOG} transfer ${w.uid}`, { error: errorText(err) });
    }
  }
  for (const f of dirty) await saveHandIndex(f, index.get(f) as HandIndex);
  if (counts.linked || counts.error) log.info(LOG_SOURCE.APP, `${LOG} ${JSON.stringify(counts)}`);
  return { counts, held, index, watched: watch };
};
