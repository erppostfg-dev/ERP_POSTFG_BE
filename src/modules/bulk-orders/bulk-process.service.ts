import { createHash } from 'crypto';
import { Brackets, EntityManager, In, IsNull } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import {
  BULK_BODY as F,
  BULK_EVENT,
  BULK_UNIWARE_CHANNELS,
  TABLES,
  BULK_ORDER_STATUS,
  BULK_ORDERS,
  BULK_SALE,
  BULK_SALE_ORDER_TYPE,
  BULK_DOCS,
  BulkOrderType,
  ERROR_CODES,
  errorMessage,
  PIPELINE_STEP,
  PO_ACTIVE_STATUS,
  PO_VERIFY_ACTION,
  saleOrderCode,
  SHIPMENT_LOG_ACTION,
  SHIPMENT_LOG_SOURCE,
  UNIWARE_CSV,
  UPLOAD_OCR_STATUS,
  UPLOAD_SOURCE,
  UPLOAD_STATUS,
  VALIDATION_STATUS,
  BULK_PROCESSABLE_STATUSES,
} from '../../constants';
import { CACHE_NS } from '../../constants/cache';
import { LOG_SOURCE } from '../../constants/logging';
import {
  BulkCustomer, BulkOrder, BulkOrderLine, BulkOrderReceiver, BulkTypeChannel, DetailsPurchaseOrder, MasterFacility, MasterPurchaseOrder, MasterSku, PoUpload, PoVerification, ShipmentLog,
} from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { forgetCache } from '../cache/cache.service';
import { s3UrlOfKey, writeS3Text } from '../email-intake/s3-mirror.service';
import { cachedPepSkus } from '../masters/masters.cache';
import { flushChanges } from '../po-overview/po-overview.live';
import { csvOf, poRows, takeSerial } from '../po-pipeline/po-save.service';
import { ProcessedPo } from '../po-processing/common/processed-po';
import { bumpReview } from '../po-review/po-review.live';
import { punchCodeOf, todayIst, ValidatedLine, ValidationResult } from '../po-validation/validate-po';
import { addEvent, Checker, channelForType, isId, teamBulkOrder, totalsOf } from './bulk-orders.service';

/*
 * Bulk Orders step 3b (2026-11-12, user; constants/bulk-orders.ts BULK_SALE): our team (PO review EDITOR) turns an
 * APPROVED order into a sale order in POST_FG.
 *   GET  process-options: active warehouses + customers saved earlier that match this order (GSTIN, or name + billing
 *        pincode) with their Uniware channel / customer code.
 *   POST process { facilityCode, uniwareChannel, customerCode }: ONE transaction (order row locked, so two clicks never
 *        make two sale orders): erp_ code (the same counter as every PO) + master / details_purchase_orders (as the
 *        chain fills them) + a po_uploads row (source bulk, completed: Processed tab, Uniware hand-off; NO Verify step,
 *        user: typed by hand, no OCR; the CSV is unlocked at once) + the
 *        customer book + order -> processing + timeline; the S3 files (order.json = the "PO file", processed.json, the
 *        Uniware CSV) are written last inside it, so a failure leaves nothing half-made.
 *   Optional "Send back" (Verify panel; po-verify sendBack -> bulkSendBack), to undo a wrong one: that sale order cancelled (Inactive, kept), the upload
 *        rejected (kept), the order approved again with the sale order cleared (kept on the timeline) to be processed again.
 * Payment is shown but NEVER blocks (user). Selling Price = the approved unit price (MRP less discount %, with GST); a
 * fixed-price type (Marketing / Head office: MARKETING_UNIT_PRICE, ₹0.01 since v2 2026-11-23; ₹1 from 2026-11-13) always at that price, also an order approved before the rule (its
 * lines are set to it here, in the same transaction). Marketing has no institution: no customer book row (auto-fill later).
 */

export interface ProcessActor { id: number; email: string }

const normName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const loadOrder = async (id: string): Promise<BulkOrder> => {
  const o = isId(id) ? await AppDataSource.getRepository(BulkOrder).findOneBy({ id }) : null;
  if (!o) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, String(id));
  return o;
};

/**
 * The delivery address as a key of the customer book: sha1 of the pincode + the line in lower case without punctuation /
 * extra spaces ("Flat 12, MG Road" = "flat 12 mg road"). The migration BulkCustomerAddresses keeps a copy: change both.
 */
export const addressKey = (pincode: string, line: string): string =>
  createHash('sha1').update(`${pincode.trim()}|${normName(line)}`).digest('hex');

type MatchedBy = 'address' | 'gstin' | 'name';
const customerOut = (c: BulkCustomer, matchedBy: MatchedBy) => ({
  id: String(c.id), name: c.name, gstin: c.gstin, receiverName: c.receiverName,
  address: { line: c.addressLine, city: c.city, state: c.state, pincode: c.pincode },
  deliveryAddress: c.shipAddressLine ? { line: c.shipAddressLine, city: c.shipCity, state: c.shipState, pincode: c.shipPincode } : null,
  uniwareChannel: c.uniwareChannel, customerCode: c.customerCode, usedCount: c.usedCount, lastUsedAt: c.updatedAt, matchedBy,
});

/**
 * Saved addresses / customers of the same order type that match the order (not hidden), best first: same delivery address
 * (newest first: the panel FILLS the first one), then same GSTIN, then same name (institution or receiver) + pincode
 * (delivery or billing); most used first inside the last two. 1 query.
 */
const matchesFor = async (o: BulkOrder) => {
  const key = addressKey(o.pincode, o.addressLine);
  const pins = [...new Set([o.pincode, o.billingPincode].filter((p): p is string => !!p))];
  const found = await AppDataSource.getRepository(BulkCustomer).createQueryBuilder('c')
    .where('c.orderType = :type AND c.hiddenAt IS NULL', { type: o.orderType })
    .andWhere(new Brackets((w) => {
      w.where('c.addressKey = :key', { key }).orWhere('c.shipPincode IN (:...pins)', { pins }).orWhere('c.pincode IN (:...pins)', { pins });
      if (o.gstin) w.orWhere('c.gstin = :gstin', { gstin: o.gstin });
    }))
    .orderBy('c.usedCount', 'DESC').addOrderBy('c.updatedAt', 'DESC').take(50).getMany();
  const names = new Set([o.institutionName, o.receiverName].filter((n): n is string => !!n).map(normName));
  const byAddress = found.filter((c) => c.addressKey === key).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  const byGstin = found.filter((c) => !byAddress.includes(c) && !!o.gstin && c.gstin === o.gstin);
  const byName = found.filter((c) => !byAddress.includes(c) && !byGstin.includes(c)
    && (names.has(normName(c.name)) || (!!c.receiverName && names.has(normName(c.receiverName))))
    && pins.some((p) => p === c.pincode || p === c.shipPincode));
  return [
    ...byAddress.map((c) => customerOut(c, 'address')), ...byGstin.map((c) => customerOut(c, 'gstin')), ...byName.map((c) => customerOut(c, 'name')),
  ].slice(0, BULK_SALE.CUSTOMERS_MAX);
};

/**
 * "Don't suggest again" on a saved address (PO review EDITOR; route checks): hidden, never deleted; typing the same code
 * for that address again shows it again. 200 { id, hidden: true } (also when already hidden); 404 unknown id.
 */
export const hideBulkCustomer = async (actorId: number, customerId: string) => {
  const repo = AppDataSource.getRepository(BulkCustomer);
  const c = isId(customerId) ? await repo.findOne({ select: { id: true, hiddenAt: true }, where: { id: customerId } }) : null;
  if (!c) throw appError(ERROR_CODES.BULK_CUSTOMER_NOT_FOUND, String(customerId));
  if (!c.hiddenAt) await repo.update({ id: String(c.id), hiddenAt: IsNull() }, { hiddenAt: new Date(), hiddenBy: actorId });
  return { id: String(c.id), hidden: true };
};

/** The warehouses a bulk order ships from (BULK_SALE.WAREHOUSE_TYPES, 2026-11-25): active MWH (mothers + their children) and D2C. */
const SHIP_FROM_WHERE = { isActive: true, intransitType: In([...BULK_SALE.WAREHOUSE_TYPES]) };
/** mother = MWH without a parent; anything else offered (D2C, MWH under a mother) = child. */
const groupOf = (f: Pick<MasterFacility, 'intransitType' | 'parentFacilityId'>) =>
  f.intransitType === BULK_SALE.MOTHER_TYPE && f.parentFacilityId === null ? BULK_SALE.GROUP.MOTHER : BULK_SALE.GROUP.CHILD;

/** Is this warehouse a mother (B2B sale order: customer code, no address)? Create in Uniware asks it per bulk PO. */
export const isMotherWarehouse = async (code: string): Promise<boolean> => {
  const f = await AppDataSource.getRepository(MasterFacility).findOne({ select: { id: true, intransitType: true, parentFacilityId: true }, where: { code } });
  return !!f && groupOf(f) === BULK_SALE.GROUP.MOTHER;
};

/** The order's saved address rows (same type + delivery address), newest first. */
const bookRowsFor = (o: Pick<BulkOrder, 'orderType' | 'pincode' | 'addressLine'>) =>
  AppDataSource.getRepository(BulkCustomer).find({
    select: { id: true, customerCode: true, usedCount: true },
    where: { orderType: o.orderType, addressKey: addressKey(o.pincode, o.addressLine) }, order: { updatedAt: 'DESC' }, take: 20,
  });

/**
 * What the Process panel needs: the warehouses, each with its `group` (mother / child: the panel shows them in two
 * groups, user 2026-11-25) and parentCode (its mother's code when it has one), + matching saved customers + the
 * department's Uniware channel (2026-12-02).
 */
export const bulkProcessOptions = async (id: string) => {
  const o = await loadOrder(id);
  const facilities = await AppDataSource.getRepository(MasterFacility).find({
    select: { id: true, code: true, name: true, intransitType: true, parentFacilityId: true }, where: SHIP_FROM_WHERE, order: { code: 'ASC' }, take: BULK_SALE.FACILITIES_MAX,
  });
  const codeOf = new Map(facilities.map((f) => [f.id, f.code]));
  return {
    facilities: facilities.map((f) => ({ code: f.code, name: f.name, group: groupOf(f), parentCode: (f.parentFacilityId !== null && codeOf.get(f.parentFacilityId)) || null })),
    customers: await matchesFor(o),
    // 2026-12-02: the Uniware channel of the order's department + use + brand (bulk_uniware_channels), null = none
    typeChannel: await channelForType(o),
    // 2026-12-31: the dropdown (a wrong name typed by hand = Uniware refuses the order)
    channels: await bulkUniwareChannels(),
    // 2026-12-03: several receivers = one sale order each: every receiver with its address + the code saved for that
    // address (fills its code box); [] for a one-receiver order (the panel uses `customers`). 1 query per receiver.
    receivers: await receiverOptions(o),
  };
};

/** Each receiver of a several-receivers order with the code / channel saved for its delivery address (newest with a code). */
const receiverOptions = async (o: BulkOrder) => {
  const receivers = await AppDataSource.getRepository(BulkOrderReceiver).find({
    select: { receiverNo: true, receiverName: true, receiverPhone: true, addressLine: true, city: true, state: true, pincode: true, totalUnits: true },
    where: { orderId: String(o.id) }, order: { receiverNo: 'ASC' },
  });
  if (receivers.length < 2) return [];
  const inBook = BULK_SALE.CUSTOMER_BOOK_TYPES.includes(o.orderType as BulkOrderType);
  return Promise.all(receivers.map(async (r) => {
    const saved = inBook ? (await AppDataSource.getRepository(BulkCustomer).find({
      select: { id: true, customerCode: true, uniwareChannel: true },
      where: { orderType: o.orderType, addressKey: addressKey(r.pincode, r.addressLine) }, order: { updatedAt: 'DESC' }, take: 20,
    })).find((b) => !!b.customerCode) ?? null : null;
    return {
      receiverNo: r.receiverNo, name: r.receiverName, phone: r.receiverPhone, units: r.totalUnits,
      address: { line: r.addressLine, city: r.city, state: r.state, pincode: r.pincode },
      savedCode: saved?.customerCode ?? null, savedChannel: saved?.uniwareChannel ?? null,
    };
  }));
};

/** One address as a line of text. */
const addressText = (line: string | null, city: string | null, state: string | null, pin: string | null): string =>
  [line, city, state, pin].filter(Boolean).join(', ');

/** Lines at a type's fixed unit price (Marketing / Head office: MARKETING_UNIT_PRICE), else as approved. */
const atFixedPrice = (type: BulkOrderType, lines: BulkOrderLine[]): BulkOrderLine[] => {
  const p = BULK_ORDERS.FIXED_UNIT_PRICE[type];
  return p === undefined ? lines : lines.map((l) => ({ ...l, discountPct: 0, unitPrice: p, lineTotal: Math.round(p * l.qty * 100) / 100 }));
};

type ReceiverRow = Pick<BulkOrderReceiver, 'receiverNo' | 'receiverName' | 'receiverPhone' | 'addressLine' | 'city' | 'state' | 'pincode' | 'totalUnits'>;

/**
 * The order as the "PO file" of the sale order (order.json): what was approved, by whom, for whom. Several receivers
 * (2026-12-03, user: "like the D2C order"): one sale order PER receiver, so its order.json lists only that receiver
 * (the whole order's receivers on a one-sale-order order).
 */
/** The Uniware channels to pick from: ours, the ones set per type + brand, and any that already took a bulk order. */
export const bulkUniwareChannels = async (): Promise<string[]> => {
  const [typed, used] = await Promise.all([
    AppDataSource.getRepository(BulkTypeChannel).find({ select: { id: true, uniwareChannel: true }, where: { isActive: true } }),
    AppDataSource.query<{ ch: string }[]>(
      `SELECT DISTINCT o.uniware_channel ch FROM ${TABLES.BULK_ORDERS} o JOIN ${TABLES.PO_UPLOADS} u ON u.id = o.upload_id
         JOIN ${TABLES.PO_UNIWARE_STATE} s ON s.po_uid = u.po_uid WHERE o.uniware_channel IS NOT NULL AND s.so_status IS NOT NULL`,
    ),
  ]);
  const out = new Map<string, string>();
  for (const ch of [...BULK_UNIWARE_CHANNELS, ...typed.map((t) => t.uniwareChannel), ...used.map((u) => u.ch)]) if (!out.has(ch.toLowerCase())) out.set(ch.toLowerCase(), ch);
  return [...out.values()];
};
/** Uniware minds upper / lower case: a known channel typed as "other_b2b" is saved as "OTHER_B2B"; another one stays as typed. */
export const knownSpelling = (channels: string[], typed: string): string => channels.find((c) => c.toLowerCase() === typed.trim().toLowerCase()) ?? typed.trim();

/** The Uniware channel of a one-receiver bulk sale order (null = several receivers: one channel for all, not changed one by one). */
export const bulkChannelOf = async (poUid: string): Promise<string | null> => {
  const sale = await saleOf(AppDataSource.manager, poUid);
  return sale && !sale.several ? sale.order.uniwareChannel : null;
};

/** Re-punch with another Uniware channel (2026-12-31): the order + its saved address row follow; the caller changes the CSV. */
export const applyBulkChannel = async (m: EntityManager, uploadId: string, poUid: string, ch: { from: string; to: string }): Promise<void> => {
  const sale = await saleOf(m, poUid);
  if (!sale || sale.several || sale.order.uniwareChannel !== ch.from) throw appError(ERROR_CODES.REPUNCH_NOT_READY, uploadId, 'its Uniware channel changed meanwhile');
  await m.getRepository(BulkOrder).update({ id: String(sale.order.id) }, { uniwareChannel: ch.to, updatedAt: new Date() });
  if (sale.order.customerId) await m.getRepository(BulkCustomer).update({ id: String(sale.order.customerId), uniwareChannel: ch.from }, { uniwareChannel: ch.to });
};

const orderJson = (o: BulkOrder, lines: BulkOrderLine[], code: string, f: { facilityCode: string; uniwareChannel: string; customerCode: string | null }, receivers: ReceiverRow[] = []) => ({
  poNumber: o.poNumber, orderId: String(o.id), type: o.orderType, saleOrderCode: code,
  institution: { name: o.institutionName, gstin: o.gstin, email: o.contactEmail, billingAddress: addressText(o.billingAddressLine, o.billingCity, o.billingState, o.billingPincode) },
  orderedBy: o.orderedBy, receiver: { name: o.receiverName, phone: o.receiverPhone },
  deliveryAddress: addressText(o.addressLine, o.city, o.state, o.pincode), neededBy: o.neededBy, priority: o.priority, note: o.note, fastTrackRemarks: o.fastTrackRemarks, purpose: o.purpose,
  approved: { at: o.decidedAt, note: o.decisionNote }, payment: o.paymentStatus,
  uniware: f,
  lines: lines.map((l) => ({ lineNo: l.lineNo, receiverNo: l.receiverNo, pepCode: l.pepCode, name: l.productName, mrp: l.mrp, discountPct: l.discountPct, unitPrice: l.unitPrice, qty: l.qty, lineTotal: l.lineTotal })),
  receivers: receivers.map((r) => ({
    receiverNo: r.receiverNo, name: r.receiverName, phone: r.receiverPhone, address: addressText(r.addressLine, r.city, r.state, r.pincode), units: r.totalUnits,
    lines: lines.filter((l) => l.receiverNo === r.receiverNo).map((l) => ({ pepCode: l.pepCode, qty: l.qty })),
  })),
  totals: { lines: o.lineCount, units: o.totalUnits, mrp: o.totalMrp, value: o.totalValue },
});

/** processed.json in the common format, so the Verify panel / file viewer read it like any PO (price = landing_rate with GST). */
const processedJson = (o: BulkOrder, lines: BulkOrderLine[], orderUrl: string, poDate: string, now: Date): ProcessedPo => ({
  'subject line if email': '',
  channel_name: BULK_SALE.CHANNEL_NAME[o.orderType as BulkOrderType],
  input_type: 'bulk_order',
  ref_file_urls: [orderUrl],
  po_number: o.poNumber,
  po_date: poDate,
  type_delivery_facility: '',
  delivery_facility_code: o.institutionName ?? o.receiverName,
  'shipping address': addressText(o.addressLine, o.city, o.state, o.pincode),
  delivery_pincode: o.pincode,
  total_line_items: lines.length,
  total_qty: lines.reduce((s, l) => s + l.qty, 0),
  po_value: o.totalValue,
  expected_date: o.neededBy ?? '',
  appointment_date: '',
  expiry_date: '',
  delivery_gstin: o.gstin ?? '',
  vendor_gstin: '',
  cart_discount: 0,
  net_amount: o.totalValue,
  po_type: o.orderType,
  revised: false,
  revision_of: '',
  line_items: lines.map((l) => ({
    line_no: l.lineNo, pep_sku_code: l.pepCode, listing_sku_code: '', channel_sku_code: l.pepCode, ean: '', description: l.productName ?? '',
    qty: l.qty, free_qty: '', pep_mrp: l.mrp, channel_mrp: l.mrp, landing_rate: l.unitPrice, unit_cost: '', line_total: l.lineTotal,
    margin: '', hsn: '', gst: '', unmapped: { discount_pct: String(l.discountPct) },
  })),
  unmapped: { bulk_order_id: String(o.id), receiver: `${o.receiverName} ${o.receiverPhone}`, receivers: String(o.receiverCount), billing_address: addressText(o.billingAddressLine, o.billingCity, o.billingState, o.billingPincode) },
  field_sources: {},
  cross_checks: [],
  warnings: [],
  processed_at: now.toISOString(),
});

/** The approved lines as a validated PO (so poRows / csvOf build the rows and CSV exactly as for every channel). */
const asValidated = (
  o: BulkOrder, lines: BulkOrderLine[], skus: Map<string, MasterSku>, f: { facilityCode: string; facilityId: number; uniwareChannel: string; customerCode: string | null },
): ValidationResult => ({
  channel: BULK_SALE.CHANNEL_NAME[o.orderType as BulkOrderType] as ValidationResult['channel'],
  channelDisplayName: BULK_SALE.CHANNEL[o.orderType as BulkOrderType],
  poNumber: o.poNumber,
  status: VALIDATION_STATUS.VALID,
  issues: [],
  location: { locationId: '', locationCode: '', customerCode: f.customerCode ?? '', facilityCode: f.facilityCode, facilityId: f.facilityId, uniwareChannel: f.uniwareChannel, matchedBy: 'reviewer' },
  lines: lines.map((l): ValidatedLine => {
    const sku = skus.get(l.pepCode.toUpperCase());
    return {
      lineNo: l.lineNo, channelSkuCode: l.pepCode, pepCode: l.pepCode, punchCode: punchCodeOf(l.pepCode, sku, skus), skuName: l.productName ?? '',
      brandName: sku?.brandName ?? '', qty: l.qty, chargedQty: l.qty, ourMrp: l.mrp, poMrp: l.mrp, ourRate: l.unitPrice, masterRate: l.unitPrice,
      masterMrp: l.mrp, priceFrom: '', mrpFrom: '', channelSkuId: '', poUnitPrice: l.unitPrice, poLineValue: l.lineTotal,
    };
  }),
  totals: { poValue: o.totalValue, ourValue: o.totalValue, difference: 0 },
  validatedAt: new Date().toISOString(),
});

type ShipFrom = Pick<MasterFacility, 'id' | 'code' | 'intransitType' | 'parentFacilityId'>;

/** One sale order to make: the whole order (one receiver), or one receiver of a several-receivers order (2026-12-03). */
interface SaleGroup {
  /** null = the whole order (one receiver). */
  receiverNo: number | null;
  /** The order as this sale order sees it: the receiver's name / phone / address, its lines' totals. */
  view: BulkOrder;
  lines: BulkOrderLine[];
  receiver: ReceiverRow | null;
  customerCode: string | null;
  /** 2026-12-04: the warehouse this sale order ships from (a receiver's own, else the order's). */
  facility: ShipFrom;
  /** Its saved address rows (same type + delivery address), newest first. */
  book: { id: string; customerCode: string | null; usedCount: number }[];
}

/**
 * Creates the sale order(s) of an approved order (PO review EDITOR; route checks). 400 every wrong field / unknown warehouse,
 * 409 not approved (also a second click) / type not processable yet / a saved address has another customer code.
 * 2026-12-03 (user: "like the D2C order"): several receivers = ONE sale order PER RECEIVER (its own address, lines, erp_
 * code, PO number <PO>-R<n>, CSV, po_uploads row); body `receivers: [{ receiverNo, customerCode }]` gives each receiver's
 * code (a mother warehouse needs one per receiver; none typed = the code saved for that receiver's address).
 * 2026-12-04 (user: "each address can go from a separate warehouse"; every receiver gets ALL its own lines, nothing is
 * split): `receivers[].facilityCode` = that receiver's warehouse (none = the order's facilityCode); mother / child, the
 * customer code rule and the CSV / Uniware facility follow each receiver's own warehouse.
 */
export const processBulkOrder = async (actor: ProcessActor, id: string, body: Record<string, unknown>) => {
  const c = new Checker();
  const facilityCode = c.text(body[F.FACILITY], F.FACILITY, BULK_SALE.CODE_MAX);
  const uniwareChannel = knownSpelling(await bulkUniwareChannels(), c.text(body[F.UNIWARE_CHANNEL], F.UNIWARE_CHANNEL, BULK_SALE.CODE_MAX) ?? '');
  const customerCode = c.text(body[F.CUSTOMER_CODE], F.CUSTOMER_CODE, BULK_SALE.CODE_MAX, false) || null;
  const replaceCode = body[F.REPLACE_CODE] === true;
  // per receiver codes + warehouses (several receivers): [{ receiverNo, customerCode, facilityCode }]
  const rawReceivers = body[F.RECEIVERS];
  const typedFor = new Map<number, string | null>();
  const facilityFor = new Map<number, string>();
  if (rawReceivers !== undefined && rawReceivers !== null) {
    if (!Array.isArray(rawReceivers) || rawReceivers.length > BULK_ORDERS.RECEIVERS_MAX) c.add(F.RECEIVERS, `a list of at most ${BULK_ORDERS.RECEIVERS_MAX} { receiverNo, customerCode }`);
    else rawReceivers.forEach((r: unknown, i: number) => {
      const row = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
      const no = Number(row[F.RECEIVER_NO]);
      if (!Number.isInteger(no) || no < 1) return c.add(`${F.RECEIVERS}[${i}].${F.RECEIVER_NO}`, errorMessage(ERROR_CODES.FIELD_REQUIRED, F.RECEIVER_NO));
      typedFor.set(no, c.text(row[F.CUSTOMER_CODE], `${F.RECEIVERS}[${i}].${F.CUSTOMER_CODE}`, BULK_SALE.CODE_MAX, false) || null);
      const own = c.text(row[F.FACILITY], `${F.RECEIVERS}[${i}].${F.FACILITY}`, BULK_SALE.CODE_MAX, false);
      if (own) facilityFor.set(no, own);
    });
  }
  // mother or child warehouses (MWH / D2C, 2026-11-25), exactly as the facility master spells them (case matters):
  // the order's + every receiver's own, one query
  const wanted = [...new Set([facilityCode, ...facilityFor.values()].filter(Boolean))];
  const found = wanted.length
    ? await AppDataSource.getRepository(MasterFacility).find({ select: { id: true, code: true, intransitType: true, parentFacilityId: true }, where: { code: In(wanted), ...SHIP_FROM_WHERE } })
    : [];
  // MySQL may match another case: only the exact spelling counts
  const shipFrom = new Map<string, ShipFrom>(found.filter((f) => wanted.includes(f.code)).map((f) => [f.code, f]));
  const notShipFrom = (code: string) => `${code} is not an active mother or child warehouse in the facility master (bulk orders ship from MWH / D2C warehouses)`;
  if (facilityCode && !shipFrom.has(facilityCode)) c.add(F.FACILITY, notShipFrom(facilityCode));
  for (const [no, code] of facilityFor) if (!shipFrom.has(code)) c.add(`${F.RECEIVERS}[${no - 1}].${F.FACILITY}`, notShipFrom(code));
  c.fail();
  const facility = shipFrom.get(facilityCode)!;
  const first = await loadOrder(id);
  if (!BULK_SALE.TYPES.includes(first.orderType as BulkOrderType)) throw appError(ERROR_CODES.BULK_PROCESS_TYPE_LATER, first.orderType);
  if (!BULK_PROCESSABLE_STATUSES.includes(first.status)) throw appError(ERROR_CODES.BULK_ORDER_NOT_APPROVED, first.poNumber, first.status);
  const type = first.orderType as BulkOrderType;
  const approvedLines = await AppDataSource.getRepository(BulkOrderLine).find({ where: { orderId: String(first.id) }, order: { lineNo: 'ASC' } });
  const lines = atFixedPrice(type, approvedLines);
  const repriced = lines.filter((l, k) => l.unitPrice !== approvedLines[k].unitPrice || l.discountPct !== approvedLines[k].discountPct);
  const totalValue = Math.round(lines.reduce((s, l) => s + l.lineTotal, 0) * 100) / 100;
  const skus = new Map((await cachedPepSkus()).map((s) => [s.pepCode.toUpperCase(), s]));
  const receivers = await AppDataSource.getRepository(BulkOrderReceiver).find({ where: { orderId: String(first.id) }, order: { receiverNo: 'ASC' } });
  const several = receivers.length > 1;
  const inBook = BULK_SALE.CUSTOMER_BOOK_TYPES.includes(type);

  // the sale orders to make: the whole order, or one per receiver (with lines)
  const c2 = new Checker();
  if (several) for (const no of new Set([...typedFor.keys(), ...facilityFor.keys()])) if (!receivers.some((r) => r.receiverNo === no)) c2.add(F.RECEIVERS, BULK_SALE.RECEIVER_UNKNOWN(no));
  const groups: SaleGroup[] = [];
  const parts = several
    ? receivers.map((r) => ({ r, ls: lines.filter((l) => l.receiverNo === r.receiverNo) })).filter((p) => p.ls.length)
    : [{ r: null, ls: lines }];
  for (const { r, ls } of parts) {
    const sum = (k: 'lineTotal' | 'qty' | 'mrp') => ls.reduce((s, l) => s + (k === 'mrp' ? l.mrp * l.qty : l[k]), 0);
    const view: BulkOrder = r ? {
      ...first, receiverName: r.receiverName, receiverPhone: r.receiverPhone, addressLine: r.addressLine, city: r.city, state: r.state, pincode: r.pincode,
      receiverCount: 1, lineCount: ls.length, totalUnits: sum('qty'), totalMrp: Math.round(sum('mrp') * 100) / 100, totalValue: Math.round(sum('lineTotal') * 100) / 100,
    } : { ...first, totalValue };
    const book = inBook ? await bookRowsFor(view) : [];
    const savedCode = book.find((b) => !!b.customerCode)?.customerCode ?? null;
    // one order: the code typed on the panel; one receiver: its own code, else the code saved for its address (auto fill)
    const code = r ? (typedFor.get(r.receiverNo) ?? savedCode) : customerCode;
    const field = r ? `${F.RECEIVERS}[${r.receiverNo - 1}].${F.CUSTOMER_CODE}` : F.CUSTOMER_CODE;
    // 2026-12-04: the receiver's own warehouse, else the order's
    const from = (r && shipFrom.get(facilityFor.get(r.receiverNo) ?? '')) || facility;
    // 2026-12-02 (user): the warehouse decides the sale order: mother = B2B, customer code required; child = not needed
    if (groupOf(from) === BULK_SALE.GROUP.MOTHER && !code) c2.add(field, r ? `${BULK_SALE.CODE_FOR_MOTHER} (receiver ${r.receiverNo}, ${r.receiverName}, ${from.code})` : BULK_SALE.CODE_FOR_MOTHER);
    groups.push({ receiverNo: r?.receiverNo ?? null, view, lines: ls, receiver: r, customerCode: code, facility: from, book });
  }
  c2.fail();
  // one Uniware customer code per saved address (user 2026-12-02: "no duplicate customer codes"): another code only when
  // the person confirms (replaceCode); details say which receiver + the saved code
  const differs = groups.flatMap((g) => {
    const saved = g.book.find((b) => !!b.customerCode)?.customerCode ?? null;
    return g.customerCode && saved && saved.toLowerCase() !== g.customerCode.toLowerCase() ? [{ receiverNo: g.receiverNo, savedCode: saved, typedCode: g.customerCode }] : [];
  });
  if (differs.length && !replaceCode) throw appError(ERROR_CODES.BULK_CUSTOMER_CODE_DIFFERS, differs.map((d) => d.savedCode).join(', ')).withDetails(differs);

  const now = new Date();
  const today = todayIst(now);
  const made: { receiverNo: number | null; code: string; customerCode: string | null; facilityCode: string; uploadId: string; poUid: string; customerId: string | null }[] = [];
  await AppDataSource.transaction(async (m) => {
    const o = await m.getRepository(BulkOrder).findOne({ where: { id: String(first.id) }, lock: { mode: 'pessimistic_write' } });
    if (!o || !BULK_PROCESSABLE_STATUSES.includes(o.status)) throw appError(ERROR_CODES.BULK_ORDER_NOT_APPROVED, first.poNumber, o?.status ?? 'gone');
    const n = o.saleOrderCount + 1;
    // The saved PO's number: the order's own, then INST-2026-0001-2 ... after a send back (the cancelled one is kept,
    // and channel + PO number is unique on master_purchase_orders); one per receiver: ...-R1, -R2
    const salePo = BULK_SALE.SALE_PO(o.poNumber, n);
    // an order approved before its type's fixed price: its lines + total set to that price (kept on the timeline below)
    for (const l of repriced) await m.getRepository(BulkOrderLine).update({ id: l.id }, { discountPct: l.discountPct, unitPrice: l.unitPrice, lineTotal: l.lineTotal });
    const files: [string, string][] = [];
    const poDate = todayIst(o.createdAt);

    for (const g of groups) {
      const soPo = g.receiverNo === null ? salePo : BULK_SALE.RECEIVER_PO(salePo, g.receiverNo);
      const sale: BulkOrder = { ...g.view, poNumber: soPo };
      const folder = `${BULK_DOCS.S3_FOLDER}/${o.poNumber}/${BULK_SALE.S3_SUB(n)}${g.receiverNo === null ? '' : `/${BULK_SALE.RECEIVER_SUB(g.receiverNo)}`}`;
      const orderUrl = s3UrlOfKey(`${folder}/${BULK_SALE.ORDER_FILE}`);
      const processedUrl = s3UrlOfKey(`${folder}/processed.json`);
      const csvUrl = s3UrlOfKey(`${folder}/${UNIWARE_CSV.FILE_NAME(soPo, today)}`);
      const f = { facilityCode: g.facility.code, facilityId: g.facility.id, uniwareChannel, customerCode: g.customerCode };

      const code = saleOrderCode(BULK_SALE_ORDER_TYPE[type], today, await takeSerial(m, today));
      const v = asValidated(sale, g.lines, skus, f);
      const rows = poRows(v, { today, now, poDate, expiryDate: null, document: processedUrl });
      const masterRepo = m.getRepository(MasterPurchaseOrder);
      // no channel location (bulk orders have their own address): location / locationId stay empty
      const master = await masterRepo.save(masterRepo.create({ ...rows.master, location: null, locationId: null, orderNo1: code }));
      const poUid = String(master.uid);
      const details = m.getRepository(DetailsPurchaseOrder);
      await details.save(rows.details.map((d) => details.create({ ...d, shipmentOrderId: master.uid })));
      await m.getRepository(ShipmentLog).insert({ shipmentUid: poUid, userId: actor.id, action: SHIPMENT_LOG_ACTION.CREATED, source: SHIPMENT_LOG_SOURCE.REVIEW, remark: code });

      // address book (2026-12-02, user: "store every address; new customer code = store it, otherwise auto fill"): EVERY
      // processed delivery address is kept (each receiver's too), ONE row per type + address: the same address = that row
      // (one more use, shown again if hidden), its code kept when none is typed, replaced only after the person confirmed
      // (checked above); a new address = a new row, with or without a code.
      const name = sale.institutionName ?? sale.receiverName;
      let customerId: string | null = null;
      if (inBook) {
        const customers = m.getRepository(BulkCustomer);
        // MySQL compares codes without case, as Uniware codes are typed
        const same = (g.customerCode && g.book.find((b) => b.customerCode?.toLowerCase() === g.customerCode!.toLowerCase())) || g.book[0];
        const cust = {
          orderType: type, name, gstin: sale.gstin, addressLine: sale.billingAddressLine ?? sale.addressLine, city: sale.billingCity ?? sale.city, state: sale.billingState ?? sale.state,
          pincode: sale.billingPincode ?? sale.pincode, phone: sale.receiverPhone, email: sale.contactEmail, uniwareChannel, customerCode: g.customerCode ?? same?.customerCode ?? null,
          receiverName: sale.receiverName, shipAddressLine: sale.addressLine, shipCity: sale.city, shipState: sale.state, shipPincode: sale.pincode,
          addressKey: addressKey(sale.pincode, sale.addressLine), lastOrderId: String(o.id), updatedBy: actor.id, updatedAt: now, hiddenAt: null, hiddenBy: null,
        };
        if (same) {
          await customers.update({ id: String(same.id) }, { ...cust, usedCount: same.usedCount + 1 });
          customerId = String(same.id);
        } else {
          const res = await customers.insert({ ...cust, usedCount: 1, createdBy: actor.id });
          customerId = String(res.identifiers[0].id);
        }
      }

      const up = await m.getRepository(PoUpload).insert({
        source: UPLOAD_SOURCE.BULK, channel: v.channelDisplayName, fileName: BULK_SALE.ORDER_FILE, fileUrl: orderUrl, fileType: 'json',
        emailSubject: `${name} · ${sale.receiverName}`.slice(0, 500), emailReceivedAt: o.createdAt,
        sourceSystem: BULK_SALE.SOURCE_SYSTEM, externalId: soPo, uploadedBy: actor.email,
        ocrStatus: UPLOAD_OCR_STATUS.SUCCESS, ocrResult: { processed_json: processedUrl, lines: g.lines.length }, ocrAttempts: 0,
        poNumber: soPo, poUid, uniwareCsvUrl: csvUrl, poDate, status: UPLOAD_STATUS.COMPLETED, completedAt: now,
      });
      const uploadId = String(up.identifiers[0].id);
      const set = { receiverStatus: BULK_ORDER_STATUS.PROCESSING, saleOrderCode: code, uploadId, poUid, facilityCode: g.facility.code, customerCode: g.customerCode, customerId, processedBy: actor.id, processedAt: now, saleOrderCount: n };
      // its receiver (one per sale order), or the order's receiver row(s) for a one-receiver order
      await m.getRepository(BulkOrderReceiver).update(g.receiverNo === null ? { orderId: String(o.id) } : { orderId: String(o.id), receiverNo: g.receiverNo }, set);
      made.push({ receiverNo: g.receiverNo, code, customerCode: g.customerCode, facilityCode: g.facility.code, uploadId, poUid, customerId });

      // S3 at the very end (below): a failure rolls the rows back (an unused file may stay, never a half-made sale order)
      files.push([orderUrl, `${JSON.stringify(orderJson(sale, g.lines, code, f, g.receiver ? [g.receiver] : receivers), null, 2)}\n`]);
      files.push([processedUrl, `${JSON.stringify(processedJson(sale, g.lines, orderUrl, poDate, now), null, 2)}\n`]);
      files.push([csvUrl, csvOf(v, poDate, code)]);
    }

    // the order row keeps the first sale order + its warehouse (every receiver has its own: bulk_order_receivers)
    const lead = made[0];
    await m.getRepository(BulkOrder).update({ id: String(o.id) }, {
      status: BULK_ORDER_STATUS.PROCESSING, facilityCode: lead.facilityCode, uniwareChannel, customerCode: lead.customerCode, customerId: lead.customerId,
      processedBy: actor.id, processedAt: now, uploadId: lead.uploadId, poUid: lead.poUid, saleOrderCode: lead.code, saleOrderCount: n, updatedAt: now, totalValue,
    });
    await addEvent(m, String(o.id), BULK_EVENT.PROCESSED, actor.id, null, {
      saleOrderCode: lead.code, facilityCode: lead.facilityCode, uniwareChannel, customerCode: lead.customerCode, uploadId: lead.uploadId,
      ...(several ? { saleOrders: made.map((x) => ({ receiverNo: x.receiverNo, saleOrderCode: x.code, facilityCode: x.facilityCode, customerCode: x.customerCode, uploadId: x.uploadId })) } : {}),
      ...(repriced.length ? { repricedLines: repriced.map((l) => l.lineNo), unitPrice: BULK_ORDERS.FIXED_UNIT_PRICE[type] } : {}),
    });
    for (const [url, text] of files) await writeS3Text(url, text);
  });
  log.info(LOG_SOURCE.API, `[bulk-orders] ${first.poNumber} processed by user ${actor.id}: sale order(s) ${made.map((x) => x.code).join(', ')}`);
  void forgetCache(CACHE_NS.PO_OVERVIEW_FILTERS);
  void forgetCache(CACHE_NS.PO_OVERVIEW_COUNTS);
  void flushChanges();
  bumpReview();
  return teamBulkOrder(id);
};

/** A sale order made from a bulk order (its po_uploads row). */
export const isBulkUpload = (u: Pick<PoUpload, 'source'>): boolean => u.source === UPLOAD_SOURCE.BULK;

/** The Verify switch: always OFF for bulk orders (user 2026-11-12: "everything is manual, no OCR": no Verify step). */
export const isBulkChannel = (channel: string | null): boolean =>
  channel !== null && Object.values(BULK_SALE.CHANNEL).some((c) => c.toLowerCase() === channel.trim().toLowerCase());

/**
 * Verify "Send back" of a bulk order's sale order: the saved PO Inactive (kept) + po_verifications sent_back, the upload
 * rejected (kept, cannot be reopened: BULK_UPLOAD_NOT_REOPENABLE), the order approved again (sale order fields cleared,
 * kept on the timeline) for our team to process again. 409 when already in Uniware (undo the mark first).
 * 2026-12-03: a several-receivers order has one sale order per receiver: sending back ONE sends back the whole order
 * (every receiver's sale order cancelled the same way; 409 when any of them is already in Uniware).
 */
export const bulkSendBack = async (uploadId: string, remark: string, by: ProcessActor): Promise<{ status: string; issues: number }> => {
  await AppDataSource.transaction(async (m) => {
    const ups = m.getRepository(PoUpload);
    const u = await ups.findOne({ where: { id: uploadId }, lock: { mode: 'pessimistic_write' } });
    if (!u) throw appError(ERROR_CODES.UPLOAD_NOT_FOUND, uploadId);
    if (u.status !== UPLOAD_STATUS.COMPLETED || !u.poUid) throw appError(ERROR_CODES.VERIFY_NOT_READY, uploadId, u.status);
    if (u.uniwareUploadedAt) throw appError(ERROR_CODES.ALREADY_IN_UNIWARE, uploadId);
    // its order: by the order row (one sale order) or by its receiver (one sale order per receiver)
    const orderId = (await m.getRepository(BulkOrder).findOne({ select: { id: true }, where: { uploadId: String(u.id) } }))?.id
      ?? (await m.getRepository(BulkOrderReceiver).findOne({ select: { orderId: true }, where: { uploadId: String(u.id) } }))?.orderId ?? null;
    const o = orderId ? await m.getRepository(BulkOrder).findOne({ where: { id: String(orderId) }, lock: { mode: 'pessimistic_write' } }) : null;
    // the order's other sale orders (other receivers), still live
    const otherIds = o ? [...new Set((await m.getRepository(BulkOrderReceiver).find({ select: { uploadId: true }, where: { orderId: String(o.id) } }))
      .map((r) => r.uploadId).filter((x): x is string => !!x && String(x) !== String(u.id)))] : [];
    const others = otherIds.length
      ? (await ups.find({ where: { id: In(otherIds) }, lock: { mode: 'pessimistic_write' } })).filter((x) => x.status === UPLOAD_STATUS.COMPLETED && !!x.poUid)
      : [];
    const inUniware = others.find((x) => x.uniwareUploadedAt);
    if (inUniware) throw appError(ERROR_CODES.ALREADY_IN_UNIWARE, String(inUniware.id));
    const orders = m.getRepository(MasterPurchaseOrder);
    const codes: string[] = [];
    for (const x of [u, ...others]) {
      const so = (await orders.findOne({ select: ['orderNo1'], where: { uid: x.poUid! } }))?.orderNo1 ?? null;
      if (so) codes.push(so);
      await orders.update({ uid: x.poUid! }, { statusActive: PO_ACTIVE_STATUS.INACTIVE });
      await m.getRepository(PoVerification).insert({
        uploadId: x.id, poUid: x.poUid!, saleOrderCode: so, action: PO_VERIFY_ACTION.SENT_BACK, remark, doneBy: by.id, doneAt: new Date(),
      });
      await ups.update({ id: x.id }, {
        status: UPLOAD_STATUS.REJECTED, errorDetails: { step: PIPELINE_STEP.SAVE_PO, message: errorMessage(ERROR_CODES.BULK_UPLOAD_NOT_REOPENABLE, x.poNumber ?? ''), remark },
      });
    }
    if (o) {
      await m.getRepository(BulkOrder).update({ id: String(o.id) }, {
        // back to where it was: approved by someone, or submitted (v2 1c: no approval was needed)
        status: o.decidedBy ? BULK_ORDER_STATUS.APPROVED : BULK_ORDER_STATUS.SUBMITTED, facilityCode: null, uniwareChannel: null, customerCode: null, customerId: null,
        processedBy: null, processedAt: null, uploadId: null, poUid: null, saleOrderCode: null, updatedAt: new Date(),
      });
      await m.getRepository(BulkOrderReceiver).update({ orderId: String(o.id) }, { receiverStatus: null, saleOrderCode: null, uploadId: null, poUid: null, facilityCode: null, customerCode: null, customerId: null, processedBy: null, processedAt: null });
      await addEvent(m, String(o.id), BULK_EVENT.SENT_BACK, by.id, remark, {
        saleOrderCode: codes[0] ?? null, uploadId: String(u.id), ...(others.length ? { saleOrderCodes: codes, uploadIds: [u, ...others].map((x) => String(x.id)) } : {}),
      });
    }
  });
  log.info(LOG_SOURCE.API, `[bulk-orders] upload ${uploadId} sent back by user ${by.id}: order approved again`);
  void flushChanges();
  bumpReview();
  return { status: UPLOAD_STATUS.REJECTED, issues: 0 };
};

// ---- re-punch v2 step 2 (2026-12-23): change a placed bulk sale order (lower qty / remove lines) --------------------------

/** One line change of a bulk sale order: `qty` null = remove the line. */
export interface BulkLineChange { lineNo: number; qty: number | null }
export interface BulkChangeLine { lineNo: number; pepCode: string; from: number; to: number | null }

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The receiver + order + lines of a bulk sale order (its saved PO uid). */
const saleOf = async (m: EntityManager, poUid: string) => {
  const rec = await m.getRepository(BulkOrderReceiver).findOne({ where: { poUid } });
  const order = rec ? await m.getRepository(BulkOrder).findOneBy({ id: String(rec.orderId) }) : await m.getRepository(BulkOrder).findOneBy({ poUid });
  if (!order) return null;
  const receivers = await m.getRepository(BulkOrderReceiver).find({ where: { orderId: String(order.id) }, order: { receiverNo: 'ASC' } });
  const several = receivers.length > 1;
  const all = await m.getRepository(BulkOrderLine).find({ where: { orderId: String(order.id) }, order: { lineNo: 'ASC' } });
  const lines = several && rec ? all.filter((l) => l.receiverNo === rec.receiverNo) : all;
  return { order, rec, several, all, lines };
};

/**
 * PURE check of a change against the sale order's lines: lower only (1 .. now - 1), remove, one line stays; returns what
 * changes (for the request + Approvals) or why not.
 */
export const describeBulkChange = (lines: Pick<BulkOrderLine, 'lineNo' | 'pepCode' | 'qty'>[], change: BulkLineChange[]): { lines: BulkChangeLine[]; problem: string | null } => {
  const byNo = new Map(lines.map((l) => [l.lineNo, l]));
  const out: BulkChangeLine[] = [];
  const seen = new Set<number>();
  for (const c of change) {
    const l = byNo.get(c.lineNo);
    if (!l) return { lines: [], problem: `line ${c.lineNo} is not on this sale order` };
    if (seen.has(c.lineNo)) return { lines: [], problem: `line ${c.lineNo} is given twice` };
    seen.add(c.lineNo);
    if (c.qty !== null && !(Number.isInteger(c.qty) && c.qty >= 1 && c.qty < l.qty)) return { lines: [], problem: `line ${c.lineNo}: a qty from 1 to ${l.qty - 1} (lower than now), or remove it` };
    out.push({ lineNo: l.lineNo, pepCode: l.pepCode, from: l.qty, to: c.qty });
  }
  if (!out.length) return { lines: [], problem: 'nothing to change: lower a qty or remove a line' };
  if (lines.every((l) => out.some((o) => o.lineNo === l.lineNo && o.to === null))) return { lines: [], problem: 'at least one line must stay: ask to cancel instead' };
  return { lines: out.sort((a, b) => a.lineNo - b.lineNo), problem: null };
};

/** Request time: the change checked against the sale order as it is now. */
export const checkBulkChange = async (poUid: string, change: BulkLineChange[]): Promise<BulkChangeLine[]> => {
  const sale = await saleOf(AppDataSource.manager, poUid);
  if (!sale) throw appError(ERROR_CODES.SO_PORTAL_BAD_LINES, 'its bulk order was not found');
  const d = describeBulkChange(sale.lines, change);
  if (d.problem) throw appError(ERROR_CODES.SO_PORTAL_BAD_LINES, d.problem);
  return d.lines;
};

/**
 * Approval time, inside the re-punch's transaction: the bulk order's lines lowered / removed (prices as approved), the
 * receiver + order totals, the saved PO (header + lines) remade under `code`; returns the new Uniware CSV text.
 */
export const applyBulkChange = async (
  m: EntityManager, upload: PoUpload, poUid: string, change: BulkChangeLine[], code: string, by: { id: number }, now: Date,
): Promise<string> => {
  const sale = await saleOf(m, poUid);
  if (!sale) throw appError(ERROR_CODES.REPUNCH_NOT_READY, upload.id, 'its bulk order was not found');
  const d = describeBulkChange(sale.lines, change.map((c) => ({ lineNo: c.lineNo, qty: c.to })));
  if (d.problem) throw appError(ERROR_CODES.REPUNCH_NOT_READY, upload.id, d.problem);
  const { order, rec } = sale;
  const remove = d.lines.filter((c) => c.to === null).map((c) => c.lineNo);
  const lower = new Map(d.lines.filter((c) => c.to !== null).map((c) => [c.lineNo, c.to!]));
  if (remove.length) await m.getRepository(BulkOrderLine).delete({ orderId: String(order.id), lineNo: In(remove) });
  const kept = sale.lines.filter((l) => !remove.includes(l.lineNo)).map((l) => {
    const qty = lower.get(l.lineNo);
    return qty === undefined ? l : { ...l, qty, lineTotal: round2(Number(l.unitPrice) * qty) };
  });
  for (const l of kept.filter((x) => lower.has(x.lineNo))) await m.getRepository(BulkOrderLine).update({ id: l.id }, { qty: l.qty, lineTotal: l.lineTotal });
  const allNow = sale.all.filter((l) => !remove.includes(l.lineNo)).map((l) => kept.find((k) => k.id === l.id) ?? l);
  if (rec) await m.getRepository(BulkOrderReceiver).update({ id: rec.id }, { totalUnits: kept.reduce((s, l) => s + l.qty, 0) });
  await m.getRepository(BulkOrder).update({ id: String(order.id) }, { ...totalsOf(allNow.map((l) => ({ qty: l.qty, mrp: Number(l.mrp), lineTotal: Number(l.lineTotal) }))), updatedAt: now });
  await addEvent(m, String(order.id), BULK_EVENT.SO_CHANGED, by.id, null, { code, receiverNo: rec?.receiverNo ?? null, lines: d.lines });

  // the saved PO as the sale order now is (the same way processBulkOrder made it)
  const fac = await m.getRepository(MasterFacility).findOne({ select: { id: true, code: true }, where: { code: rec?.facilityCode ?? order.facilityCode ?? '' } });
  if (!fac) throw appError(ERROR_CODES.REPUNCH_NOT_READY, upload.id, 'its warehouse is not in the facility master');
  const sum = (k: 'lineTotal' | 'qty' | 'mrp') => kept.reduce((s, l) => s + (k === 'mrp' ? Number(l.mrp) * l.qty : Number(l[k])), 0);
  const view: BulkOrder = {
    ...order, poNumber: upload.poNumber ?? order.poNumber,
    ...(rec && sale.several ? { receiverName: rec.receiverName, receiverPhone: rec.receiverPhone, addressLine: rec.addressLine, city: rec.city, state: rec.state, pincode: rec.pincode, receiverCount: 1 } : {}),
    lineCount: kept.length, totalUnits: sum('qty'), totalMrp: round2(sum('mrp')), totalValue: round2(sum('lineTotal')),
  };
  const skus = new Map((await cachedPepSkus()).map((s) => [s.pepCode.toUpperCase(), s]));
  const v = asValidated(view, kept, skus, { facilityCode: fac.code, facilityId: fac.id, uniwareChannel: order.uniwareChannel ?? '', customerCode: rec?.customerCode ?? order.customerCode ?? null });
  const poDate = todayIst(order.createdAt);
  const document = String((upload.ocrResult as { processed_json?: string } | null)?.processed_json ?? '');
  const rows = poRows(v, { today: todayIst(now), now, poDate, expiryDate: null, document });
  const orders = m.getRepository(MasterPurchaseOrder);
  const was = await orders.findOneBy({ uid: poUid });
  const { createdAt: _c, entryDate: _e, statusActive: _a, statusPlanning: _p, ...header } = rows.master;
  await orders.save({ ...was, ...header, uid: poUid, location: null, locationId: null, orderNo1: code, updatedAt: now });
  const details = m.getRepository(DetailsPurchaseOrder);
  await details.delete({ shipmentOrderId: poUid });
  await details.save(rows.details.map((x) => details.create({ ...x, shipmentOrderId: poUid })));
  log.info(LOG_SOURCE.APP, `[bulk-orders] ${order.poNumber}: sale order ${code} changed (${d.lines.length} lines) by user ${by.id}`);
  return csvOf(v, poDate, code);
};
