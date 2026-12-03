import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { BULK_EVENT, BULK_ORDER_STATUS, BULK_TRACKING } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { BulkOrder, BulkOrderReceiver } from '../../entities';
import { log } from '../../utils/logger';
import type { SoDetail } from '../po-uniware-sync/sale-order';
import { addEvent } from './bulk-orders.service';

/*
 * Courier tracking of bulk orders (Bulk Orders Portal v2 piece 4, 2026-11-24; constants BULK_TRACKING). READ-ONLY on
 * Uniware: the channel PO sync already reads every uploaded sale order (saleorder/get); for the sale orders that belong
 * to a bulk order, that same answer also fills the order's tracking (AWB, courier, courier status, link, dispatched /
 * delivered dates, invoice) and moves its status Order placed -> Dispatched -> Delivered (never back, never by hand).
 * Load: one query per sync pass to find which read POs are bulk orders; one UPDATE (+ a timeline row when the status
 * moves) only when something changed.
 * 2026-12-03: a several-receivers order has one sale order per receiver: each receiver gets its own tracking + status,
 * the order shows them together (status = the least advanced receiver).
 */

export interface BulkTracking {
  awb: string | null; courier: string | null; courierStatus: string | null; trackingLink: string | null;
  dispatchedAt: Date | null; deliveredAt: Date | null; invoiceCode: string | null;
  /** The status the shipments say (null = not dispatched yet). */
  status: string | null;
}

const joined = (vals: (string | null)[]): string | null => {
  const out = [...new Set(vals.filter((v): v is string => !!v && v.trim() !== ''))];
  return out.length ? out.join(', ').slice(0, BULK_TRACKING.TEXT_MAX) : null;
};
const earliest = (ds: (Date | null)[]): Date | null => ds.filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
const latest = (ds: (Date | null)[]): Date | null => ds.filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;

/** What Uniware's shipping packages say (cancelled packages ignored; several packages = joined values). */
export const trackingOf = (so: SoDetail): BulkTracking => {
  const live = so.packages.filter((p) => !BULK_TRACKING.CANCELLED.includes(p.status));
  const delivered = live.length > 0 && live.every((p) => BULK_TRACKING.DELIVERED.includes(p.status) || p.deliveredAt !== null);
  const dispatched = live.some((p) => BULK_TRACKING.DISPATCHED.includes(p.status) || BULK_TRACKING.DELIVERED.includes(p.status) || p.dispatchedAt !== null);
  return {
    awb: joined(live.map((p) => p.awb)),
    courier: joined(live.map((p) => p.courier)),
    courierStatus: joined(live.map((p) => p.courierStatus)),
    trackingLink: live.map((p) => p.trackingLink).find((l) => !!l) ?? null,
    dispatchedAt: earliest(live.map((p) => p.dispatchedAt)),
    deliveredAt: delivered ? latest(live.map((p) => p.deliveredAt)) : null,
    invoiceCode: joined(live.map((p) => p.invoiceDisplayCode ?? p.invoiceCode)),
    status: delivered ? BULK_ORDER_STATUS.DELIVERED : dispatched ? BULK_ORDER_STATUS.DISPATCHED : null,
  };
};

/**
 * Which bulk order (and receiver) a read sale order belongs to. receiverNo null = the whole order has this one sale order
 * (one receiver, or an older several-receivers order made as one); a number = one sale order per receiver (2026-12-03).
 */
export interface BulkTarget { order: BulkOrder; receiverNo: number | null }

const ORDER_FIELDS = { id: true, poUid: true, poNumber: true, status: true, awb: true, courier: true, courierStatus: true, trackingLink: true, dispatchedAt: true, deliveredAt: true, invoiceCode: true } as const;

/** The bulk orders (+ receiver) of the POs a sync pass reads: 3 small queries. */
export const bulkOrdersOfPos = async (poUids: string[]): Promise<Map<string, BulkTarget>> => {
  if (!poUids.length) return new Map();
  const recs = AppDataSource.getRepository(BulkOrderReceiver);
  const mine = await recs.find({ select: { orderId: true, receiverNo: true, poUid: true }, where: { poUid: In(poUids) } });
  const orderIds = [...new Set(mine.map((r) => String(r.orderId)))];
  const orders = await AppDataSource.getRepository(BulkOrder).find({
    select: ORDER_FIELDS,
    where: [
      { poUid: In(poUids), status: In([...BULK_TRACKING.TRACKED_STATUSES]) },
      ...(orderIds.length ? [{ id: In(orderIds), status: In([...BULK_TRACKING.TRACKED_STATUSES]) }] : []),
    ],
  });
  // orders whose receivers carry different sale orders = tracked per receiver
  const all = orders.length ? await recs.find({ select: { orderId: true, poUid: true }, where: { orderId: In(orders.map((o) => String(o.id))) } }) : [];
  const perReceiver = new Set(orders.filter((o) => new Set(all.filter((r) => String(r.orderId) === String(o.id) && r.poUid).map((r) => String(r.poUid))).size > 1).map((o) => String(o.id)));
  const out = new Map<string, BulkTarget>();
  for (const o of orders) if (!perReceiver.has(String(o.id)) && o.poUid) out.set(String(o.poUid), { order: o, receiverNo: null });
  for (const r of mine) {
    const o = orders.find((x) => String(x.id) === String(r.orderId));
    if (o && perReceiver.has(String(o.id))) out.set(String(r.poUid), { order: o, receiverNo: r.receiverNo });
  }
  return out;
};

const same = (a: unknown, b: unknown) => (a instanceof Date || b instanceof Date ? (a as Date | null)?.getTime?.() === (b as Date | null)?.getTime?.() : (a ?? null) === (b ?? null));
const RANK: Record<string, number> = { [BULK_ORDER_STATUS.PROCESSING]: 0, [BULK_ORDER_STATUS.DISPATCHED]: 1, [BULK_ORDER_STATUS.DELIVERED]: 2 };
type TrackFields = Pick<BulkTracking, 'awb' | 'courier' | 'courierStatus' | 'trackingLink' | 'dispatchedAt' | 'deliveredAt' | 'invoiceCode'>;
const TRACK_KEYS: (keyof TrackFields)[] = ['awb', 'courier', 'courierStatus', 'trackingLink', 'dispatchedAt', 'deliveredAt', 'invoiceCode'];
const fieldsOf = (t: TrackFields): TrackFields => Object.fromEntries(TRACK_KEYS.map((k) => [k, t[k]])) as unknown as TrackFields;
const changedKeys = (was: Partial<Record<keyof TrackFields, unknown>>, now: TrackFields) => TRACK_KEYS.filter((k) => !same(was[k], now[k]));

/** Saves one sale order's tracking when it changed; statuses only move forward. Returns whether anything changed. */
export const applyBulkTracking = async (target: BulkTarget, so: SoDetail, now = new Date()): Promise<boolean> => {
  const o = target.order;
  const t = trackingOf(so);
  const fields = fieldsOf(t);
  if (target.receiverNo === null) {
    const changed = changedKeys(o, fields);
    const nextStatus = t.status && (RANK[t.status] ?? 0) > (RANK[o.status] ?? 0) ? t.status : null;
    if (!changed.length && !nextStatus) {
      await AppDataSource.getRepository(BulkOrder).update({ id: o.id }, { trackingCheckedAt: now });
      return false;
    }
    await AppDataSource.transaction(async (m) => {
      await m.getRepository(BulkOrder).update({ id: o.id }, { ...fields, trackingCheckedAt: now, ...(nextStatus ? { status: nextStatus, updatedAt: now } : {}) });
      // one sale order for every receiver: they show the same tracking (Uniware joins several shipments' AWBs)
      await m.getRepository(BulkOrderReceiver).update({ orderId: String(o.id) }, { ...fields, trackingCheckedAt: now, ...(nextStatus ? { receiverStatus: nextStatus } : {}) });
      if (nextStatus) await addEvent(m, String(o.id), BULK_EVENT.TRACKING, BULK_TRACKING.SYSTEM_USER, null, { status: [o.status, nextStatus], awb: t.awb, courier: t.courier });
    });
    if (nextStatus) log.info(LOG_SOURCE.APP, `[bulk-orders] ${o.poNumber} ${nextStatus} (Uniware: AWB ${t.awb ?? '-'}, ${t.courier ?? '-'})`);
    return true;
  }

  // one sale order per receiver (2026-12-03): that receiver's tracking; the order = all its receivers together (its status
  // = the least advanced receiver's, AWBs / couriers / invoices joined). Order row locked: two receivers read at once
  // never overwrite each other.
  let moved: string | null = null;
  const any = await AppDataSource.transaction(async (m) => {
    const order = await m.getRepository(BulkOrder).findOne({ select: { ...ORDER_FIELDS }, where: { id: String(o.id) }, lock: { mode: 'pessimistic_write' } });
    const receivers = await m.getRepository(BulkOrderReceiver).find({ where: { orderId: String(o.id) }, order: { receiverNo: 'ASC' } });
    const r = receivers.find((x) => x.receiverNo === target.receiverNo);
    if (!order || !r) return false;
    const rChanged = changedKeys(r, fields);
    const rNext = t.status && (RANK[t.status] ?? 0) > (RANK[r.receiverStatus ?? ''] ?? 0) ? t.status : null;
    if (!rChanged.length && !rNext) {
      await m.getRepository(BulkOrderReceiver).update({ id: r.id }, { trackingCheckedAt: now });
      return false;
    }
    const was = r.receiverStatus;
    await m.getRepository(BulkOrderReceiver).update({ id: r.id }, { ...fields, trackingCheckedAt: now, ...(rNext ? { receiverStatus: rNext } : {}) });
    Object.assign(r, fields, rNext ? { receiverStatus: rNext } : {});
    if (rNext) await addEvent(m, String(o.id), BULK_EVENT.TRACKING, BULK_TRACKING.SYSTEM_USER, null, { receiverNo: r.receiverNo, status: [was, rNext], awb: t.awb, courier: t.courier });
    // the order as all its receivers with a sale order
    const live = receivers.filter((x) => x.saleOrderCode);
    const least = live.reduce((lo, x) => Math.min(lo, RANK[x.receiverStatus ?? ''] ?? 0), Number.MAX_SAFE_INTEGER);
    const orderStatus = Object.keys(RANK).find((k) => RANK[k] === least) ?? null;
    const allDelivered = live.length > 0 && live.every((x) => x.deliveredAt);
    const whole: TrackFields = {
      awb: joined(live.map((x) => x.awb)), courier: joined(live.map((x) => x.courier)), courierStatus: joined(live.map((x) => x.courierStatus)),
      trackingLink: live.map((x) => x.trackingLink).find((l) => !!l) ?? null, dispatchedAt: earliest(live.map((x) => x.dispatchedAt)),
      deliveredAt: allDelivered ? latest(live.map((x) => x.deliveredAt)) : null, invoiceCode: joined(live.map((x) => x.invoiceCode)),
    };
    const oNext = orderStatus && (RANK[orderStatus] ?? 0) > (RANK[order.status] ?? 0) ? orderStatus : null;
    await m.getRepository(BulkOrder).update({ id: order.id }, { ...whole, trackingCheckedAt: now, ...(oNext ? { status: oNext, updatedAt: now } : {}) });
    if (oNext) {
      await addEvent(m, String(o.id), BULK_EVENT.TRACKING, BULK_TRACKING.SYSTEM_USER, null, { status: [order.status, oNext], awb: whole.awb, courier: whole.courier });
      moved = oNext;
    }
    return true;
  });
  if (moved) log.info(LOG_SOURCE.APP, `[bulk-orders] ${o.poNumber} ${moved} (every receiver's sale order in Uniware)`);
  return any;
};
