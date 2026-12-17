import { REPUNCH_REASON_MAX, REPUNCH_SOURCE, REPUNCH_TARGETS } from '../../constants/d2c-repunch';
import { parseTimestamp } from './rules';

/*
 * Pure helpers of the night copy and the history import (2026-12-17): ports of his etl.py clean_code /
 * looks_like_reason / split_reason_email, backfill_from_sheet.py read_sheet / parse_date, and the `main` flattening.
 * Tested in test/flows/d2c-repunch-copy.test.ts.
 */

/** 25 warehouse rows carry a padded code (' 8191147'): an untrimmed code is a different order to every guard. */
export const cleanCode = (v: unknown): string => {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'bigint') return v.toString();
  return '';
};

/**
 * A Gift Message that is a repunch reason (Intransit_delay, NDR_delay ...), not Shopify cart metadata riding in the same
 * field (`_gk_line_key:...`, `bundle_offer:,bundle_price:249`). A shape rule, so a reason added tomorrow still counts.
 */
export const looksLikeReason = (s: string | null | undefined): boolean => {
  if (!s || s.length > REPUNCH_REASON_MAX) return false;
  const low = s.toLowerCase();
  if (s.includes('@') || low.includes('_gk_line_key') || low.includes('<:es#>')) return false;
  return !s.includes(':') && !s.includes(',');
};

export interface ReasonEmail { reason: string | null; email: string | null; source: string; wasInverted: boolean }

/** Gift Message / Voucher Code -> reason, email. An old script copy wrote them swapped (email in Gift Message): put back. */
export const splitReasonEmail = (gift: string | null | undefined, voucher: string | null | undefined): ReasonEmail => {
  const g = (gift ?? '').trim();
  const v = (voucher ?? '').trim();
  const gMail = g.includes('@');
  const vMail = v.includes('@');
  let reason: string;
  let email: string;
  if (gMail && !vMail) { reason = v; email = g; } else { reason = g; email = vMail ? v : ''; }
  const r = looksLikeReason(reason) ? reason : null;
  return { reason: r, email: email || null, source: r || email ? REPUNCH_SOURCE.PIPELINE : REPUNCH_SOURCE.OTHER, wasInverted: gMail && !vMail && !!r };
};

/** A warehouse date (Date, text, number) as MySQL DATETIME text in the same wall clock; NULL when unreadable. */
export const toDbDate = (v: unknown): string | null => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 19).replace('T', ' ');
  const ms = parseTimestamp(v);
  return ms === null ? null : new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
};

export const isTargetChannel = (ch: unknown): boolean => REPUNCH_TARGETS.some((t) => t.toUpperCase() === cleanCode(ch).toUpperCase());

/** The sheet's dates are DD.MM.YYYY: -> YYYY-MM-DD, or null (never a guess). */
export const parseSheetDate = (raw: string | null | undefined): string | null => {
  const m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec((raw ?? '').trim());
  if (!m) return null;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return t.toISOString().slice(0, 10);
};

export interface SheetEntry {
  displayOrderCode: string; reason: string | null; requestedBy: string | null; refundAlready: string | null;
  outcome: string | null; statusDetail: string | null; requestedOn: string | null; rawDate: string | null;
}

/**
 * The "Repunch Order Backup" tab (exported as CSV / Excel) -> one entry per row with a code. Columns by header name, with
 * his fallbacks by position; two columns are both called "Status": the long pipeline text and the short verdict (the
 * LAST one).
 */
export const readSheetRows = (rows: string[][]): SheetEntry[] => {
  if (!rows.length) return [];
  const hdr = rows[0].map((h) => (h ?? '').trim().toLowerCase());
  const col = (names: string[], fallback: number) => {
    for (const n of names) { const i = hdr.indexOf(n); if (i >= 0) return i; }
    return fallback;
  };
  const lastStatus = hdr.lastIndexOf('status');
  const ix = {
    doc: col(['display_order_code', 'display order code'], 0),
    reason: col(['reason', 'comments/reasoning'], 1),
    refund: col(['refund_already'], 2),
    detail: col(['status'], 3),
    email: col(['email id', 'email_id', 'email'], 4),
    outcome: lastStatus >= 0 ? lastStatus : 5,
    date: col(['date'], 6),
  };
  const cell = (r: string[], i: number) => (r[i] ?? '').trim();
  const out: SheetEntry[] = [];
  for (const r of rows.slice(1)) {
    const doc = cell(r, ix.doc);
    if (!doc) continue;
    const rawDate = cell(r, ix.date);
    out.push({
      displayOrderCode: doc, reason: cell(r, ix.reason) || null, requestedBy: cell(r, ix.email) || null, refundAlready: cell(r, ix.refund) || null,
      outcome: cell(r, ix.outcome) || null, statusDetail: cell(r, ix.detail) || null, requestedOn: parseSheetDate(rawDate), rawDate: rawDate || null,
    });
  }
  return out;
};

/** Richest sheet record per display code: one carrying both reason and email wins (his backfill rule). */
export const bestSheetByCode = (entries: readonly Pick<SheetEntry, 'displayOrderCode' | 'reason' | 'requestedBy'>[]) => {
  const best = new Map<string, { reason: string | null; requestedBy: string | null; score: number }>();
  for (const e of entries) {
    const score = (e.reason ? 1 : 0) + (e.requestedBy ? 1 : 0);
    const prev = best.get(e.displayOrderCode);
    if (!prev || score > prev.score) best.set(e.displayOrderCode, { reason: e.reason, requestedBy: e.requestedBy, score });
  }
  return best;
};

export interface TrackRow {
  awb: string | null; displayOrderCode: string; saleOrderCode: string; channel: string | null; courier: string | null;
  finalStatus: string | null; courierStatus: string | null; orderDate: string | null; dispatchDate: string | null; deliveryTime: string | null;
  returnDate: string | null; ndrAttempts: number | null; ndrReason: string | null; isRepunch: boolean; courierGroup: string | null; serviceType: string | null;
}

/** Newest first by order date (NULL last): a display code can hold several AWBs; each side keeps its latest row. */
const latest = (rows: TrackRow[]): TrackRow | null =>
  rows.reduce<TrackRow | null>((best, r) => (!best || (r.orderDate ?? '') > (best.orderDate ?? '') ? r : best), null);

/** The repunch shipment (rp_*) and the original's (orig_*) for one repunch row: his BUILD_MAIN joins. */
export const flattenShipments = (saleOrderCode: string, displayOrderCode: string, tracking: readonly TrackRow[]) => {
  const t = latest(tracking.filter((r) => r.isRepunch && r.saleOrderCode === saleOrderCode));
  const o = latest(tracking.filter((r) => !r.isRepunch && r.displayOrderCode === displayOrderCode));
  return {
    rpAwb: t?.awb ?? null, rpCourier: t?.courier ?? null, rpCourierGroup: t?.courierGroup ?? null, rpServiceType: t?.serviceType ?? null,
    rpStatus: t?.finalStatus ?? null, rpCourierStatus: t?.courierStatus ?? null, rpDispatch: t?.dispatchDate ?? null, rpDelivered: t?.deliveryTime ?? null,
    rpReturned: t?.returnDate ?? null, rpNdrAttempts: t?.ndrAttempts ?? null, rpNdrReason: t?.ndrReason ?? null,
    origSo: o?.saleOrderCode ?? null, origChannel: o?.channel ?? null, origCourier: o?.courier ?? null, origCourierGroup: o?.courierGroup ?? null,
    origServiceType: o?.serviceType ?? null, origStatus: o?.finalStatus ?? null, origCourierStatus: o?.courierStatus ?? null,
    origNdrReason: o?.ndrReason ?? null, origOrderDate: o?.orderDate ?? null, origDelivered: o?.deliveryTime ?? null,
  };
};
