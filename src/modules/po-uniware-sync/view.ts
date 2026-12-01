import { createHash } from 'crypto';
import { IST_OFFSET_MS, UNIWARE_PACKAGE_STEP, UNIWARE_WAREHOUSE_LADDER } from '../../constants';
import { fullyDispatched, warehouseStepOf } from './plan';
import type { SoDetail } from './sale-order';

/*
 * What Uniware says about a channel PO, for its read-only "Uniware" columns (2026-12-01, constants/po-uniware-sync.ts):
 * one saleorder/get answer -> one po_uniware_state row. Pure: no database. The team's own columns are never touched.
 */

export interface UniwareView {
  soCode: string;
  soStatus: string | null;
  warehouseStep: string | null;
  fullyDispatched: number;
  qtyOrdered: number;
  qtyCancelled: number;
  qtyDispatched: number;
  rtsSeenAt: Date | null;
  dispatchDate: string | null;
  deliveredDate: string | null;
  invoiceCodes: string | null;
  invoiceDate: string | null;
  invoiceValue: string | null;
  couriers: string | null;
  awbs: string | null;
  courierStatus: string | null;
  trackingLink: string | null;
  packagesText: string | null;
  viewHash: string;
}

const istDay = (d: Date): string => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const rank = (s: string | null | undefined): number => (UNIWARE_WAREHOUSE_LADDER as readonly string[]).indexOf((s ?? '').trim());
const earliest = (ds: (Date | null)[]): Date | null => ds.filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
const latest = (ds: (Date | null)[]): Date | null => ds.filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
/** Distinct non-empty values joined ("A, B"), cut to `max` characters; none = null. */
const joined = (vs: (string | null | undefined)[], max: number): string | null => {
  const s = [...new Set(vs.map((v) => (v ?? '').trim()).filter(Boolean))].join(', ');
  return s ? s.slice(0, max) : null;
};

/**
 * The row for one answer. `prevRtsSeenAt` keeps the first time a package was seen at RTS or later (Uniware gives no
 * RTS time). Cancelled packages are left out of dates, courier and invoice.
 */
export const uniwareViewOf = (so: SoDetail, now: Date, prevRtsSeenAt: Date | null = null): UniwareView => {
  const live = so.packages.filter((p) => p.status !== 'CANCELLED');
  const atLeastRts = live.some((p) => rank(UNIWARE_PACKAGE_STEP[p.status] ?? null) >= rank('RTS'));
  const counted = so.items.filter((i) => i.counted);
  const sum = (f: (i: (typeof counted)[number]) => number) => counted.reduce((a, i) => a + f(i), 0);
  const dispatched = live.filter((p) => p.dispatchedAt);
  const delivered = live.filter((p) => p.deliveredAt);
  const invoiced = live.filter((p) => p.invoiceDisplayCode || p.invoiceCode);
  const values = invoiced.map((p) => p.value);
  const allDelivered = live.length > 0 && delivered.length === live.length;
  const base = {
    soCode: so.code,
    soStatus: so.status || null,
    warehouseStep: warehouseStepOf(so),
    fullyDispatched: fullyDispatched(so) ? 1 : 0,
    qtyOrdered: sum((i) => i.total),
    qtyCancelled: sum((i) => i.cancelled),
    qtyDispatched: sum((i) => i.completed),
    dispatchDate: dispatched.length ? istDay(earliest(dispatched.map((p) => p.dispatchedAt))!) : null,
    // delivered only when every live package is (the last one's day)
    deliveredDate: allDelivered ? istDay(latest(delivered.map((p) => p.deliveredAt))!) : null,
    invoiceCodes: joined(invoiced.map((p) => p.invoiceDisplayCode ?? p.invoiceCode), 255),
    invoiceDate: invoiced.length && earliest(invoiced.map((p) => p.invoiceDate)) ? istDay(earliest(invoiced.map((p) => p.invoiceDate))!) : null,
    invoiceValue: invoiced.length && values.every((v): v is number => v !== null)
      ? (Math.round(values.reduce((a, v) => a + v, 0) * 100) / 100).toFixed(2) : null,
    couriers: joined(live.map((p) => p.courier), 255),
    awbs: joined(live.map((p) => p.awb), 500),
    courierStatus: joined(live.map((p) => p.courierStatus), 100),
    trackingLink: live.map((p) => p.trackingLink).find((l) => !!l)?.slice(0, 1000) ?? null,
    packagesText: [so.status, so.packages.map((p) => `${p.code} ${p.status}`).join(', ')].filter(Boolean).join(' | ').slice(0, 255) || null,
  };
  // the hash leaves rtsSeenAt out: it only matters the first time RTS is seen (then it moves with the step anyway)
  const viewHash = createHash('sha1').update(JSON.stringify(base)).digest('hex');
  return { ...base, rtsSeenAt: prevRtsSeenAt ?? (atLeastRts ? now : null), viewHash };
};
