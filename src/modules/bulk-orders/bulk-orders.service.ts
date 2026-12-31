import { randomUUID } from 'crypto';
import { pincodeInfo, stateOf } from '../pincodes/pincodes';
import { EntityManager, In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { soRecordsOf } from '../so-actions/so-state';
import { getSoSettings } from '../so-actions/so-settings';
import { SO_ACTION } from '../../constants/so-actions';
import {
  ACCESS_LEVEL,
  AccessLevel,
  BULK_BODY as F,
  BULK_HEAD_OFFICE,
  BULK_DELIVERY_MODES,
  BULK_EVENT,
  BULK_INSTITUTION,
  BulkEventAction,
  BULK_ORDER_STATUS,
  BULK_ORDER_STATUSES,
  BULK_APPROVAL,
  BULK_ACTIVE_STATUSES,
  BULK_ARCHIVE,
  BULK_EDITABLE_STATUSES,
  BULK_LIST_ACTIVE,
  BULK_NOTIFY,
  BULK_LIST_READY,
  BULK_ORDER_TYPE,
  BULK_PRIORITY,
  BULK_PROCESSABLE_STATUSES,
  BULK_SALE,
  BULK_TRIM,
  isMarketingLike,
  BULK_ORDER_TYPES,
  BULK_ORDERS,
  BULK_PAGE,
  BULK_PAYMENT_STATUS,
  BULK_PAYMENT_STATUSES,
  BULK_PO_PREFIX,
  BULK_PRIORITIES,
  BULK_TYPE_PAGE,
  BulkOrderType,
  ERROR_CODES,
  errorMessage,
  IST_OFFSET_MS,
  TABLES,
} from '../../constants';
import { AppState, BulkBuyerOrgUser, BulkInstitutionCustomer, BulkLocation, BulkOrder, BulkOrderDocument, BulkOrderEvent, BulkOrderLine, BulkOrderReceiver, BulkTypeChannel, BulkTypeSetting, MasterSku, PoUpload, UniwareCreate, User } from '../../entities';
import { env } from '../../config/env';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { LOG_SOURCE } from '../../constants/logging';
import { accessFrom, allows, loadAccess } from '../auth/access.service';
import { cachedPepSkus } from '../masters/masters.cache';
import { notifyBulk } from './bulk-notify.service';

/*
 * Bulk Orders portal step 1 (2026-11-11, constants/bulk-orders.ts): create an order, list / open orders, SKU search
 * with MRP, saved locations. Access = page access per type (BULK_TYPE_PAGE), read ONCE per request (loadAccess, cached).
 * Prices are worked out HERE from the PEP SKU master (the request sends only pep code, qty, discount %).
 * DB load: create = 1 SKU read + 1 counter upsert + 3 inserts in one transaction; list = 1 count + 1 page (no lines);
 * one order = 3 reads.
 */

export interface BulkActor { id: number; roles: string[] }

/** What a person may do per type + approve: worked out from one access load. */
export interface BulkRights {
  types: Record<BulkOrderType, AccessLevel>;
  approve: AccessLevel;
  /** 2026-11-24: the person's buyer organisation (an outside buyer sees only its orders + customers); null = ours. */
  org: string | null;
}

/** 2026-11-24: the buyer organisation a person belongs to (one primary-key read), or null. */
export const buyerOrgOf = async (userId: number): Promise<string | null> => {
  const m = await AppDataSource.getRepository(BulkBuyerOrgUser).findOne({ select: { orgId: true }, where: { userId } });
  return m ? String(m.orgId) : null;
};

export const bulkRights = async (actor: BulkActor): Promise<BulkRights> => {
  const [rows, org] = await Promise.all([loadAccess(actor.id, actor.roles), buyerOrgOf(actor.id)]);
  return {
    types: Object.fromEntries(BULK_ORDER_TYPES.map((t) => [t, accessFrom(rows, BULK_TYPE_PAGE[t])])) as Record<BulkOrderType, AccessLevel>,
    approve: accessFrom(rows, BULK_PAGE.APPROVE),
    org,
  };
};

const viewable = (r: BulkRights): BulkOrderType[] => BULK_ORDER_TYPES.filter((t) => allows(r.types[t], ACCESS_LEVEL.VIEWER));

/** 403 unless the person has `level` on the type's page. */
export const needType = (r: BulkRights, type: BulkOrderType, level: AccessLevel): void => {
  if (!allows(r.types[type], level)) throw appError(ERROR_CODES.BULK_TYPE_NOT_ALLOWED, type, level === ACCESS_LEVEL.EDITOR ? 'create' : 'see');
};

/** 403 for someone with no Bulk Orders page at all (e.g. a POST_FG-only person calling the portal API). */
export const needAnyBulk = async (actor: BulkActor): Promise<BulkRights> => {
  const r = await bulkRights(actor);
  if (!viewable(r).length && !allows(r.approve, ACCESS_LEVEL.VIEWER)) throw appError(ERROR_CODES.BULK_NO_ORDER_ACCESS);
  return r;
};

// ---- request checks ----------------------------------------------------------------------------------------------

interface Issue { field: string; code: string; message: string }

export class Checker {
  issues: Issue[] = [];
  /** v2 1g: a draft = "required" problems are dropped on fail(); wrong values (format, length, choice) still count. */
  constructor(readonly lenient = false) {}
  add(field: string, message: string): void {
    this.issues.push({ field, code: ERROR_CODES.VALIDATION_FAILED, message });
  }
  /** Required text, trimmed, at most `max`; '' when missing / wrong (issue recorded). */
  text(v: unknown, field: string, max: number, required = true): string {
    if (v === undefined || v === null || v === '') {
      if (required) this.add(field, errorMessage(ERROR_CODES.FIELD_REQUIRED, field));
      return '';
    }
    if (typeof v !== 'string') return this.add(field, errorMessage(ERROR_CODES.FIELD_NOT_TEXT, field)), '';
    const s = v.trim().replace(/\s+/g, ' ');
    if (!s && required) return this.add(field, errorMessage(ERROR_CODES.FIELD_REQUIRED, field)), '';
    if (s.length > max) return this.add(field, errorMessage(ERROR_CODES.FIELD_TOO_LONG, field, max)), '';
    return s;
  }
  oneOf<T extends string>(v: unknown, field: string, allowed: readonly T[]): T | null {
    if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T;
    if (v === undefined || v === null || v === '') this.add(field, errorMessage(ERROR_CODES.FIELD_REQUIRED, field));
    else this.add(field, errorMessage(ERROR_CODES.FIELD_NOT_ONE_OF, field, allowed.join(', ')));
    return null;
  }
  fail(): void {
    const issues = this.lenient ? this.issues.filter((i) => i.message !== errorMessage(ERROR_CODES.FIELD_REQUIRED, i.field)) : this.issues;
    if (issues.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(issues);
  }
}

/** "+91 98765-43210" / "098765 43210" -> "9876543210"; null when not 10 digits. */
export const normalPhone = (v: string): string | null => {
  let d = v.replace(/[\s\-().]/g, '');
  if (d.startsWith('+91')) d = d.slice(3);
  else if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return BULK_ORDERS.PHONE_RE.test(d) ? d : null;
};

const todayIst = (): string => new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
const istYear = (): number => new Date(Date.now() + IST_OFFSET_MS).getUTCFullYear();
const isDay = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/** Money to 2 decimals (half up). */
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
/** MRP less discount %, in whole paise (half up): MRP 100, 30% -> 70; 349, 12.5% -> 305.38. mrp x (100 - d) = paise. */
const priceAfterDiscount = (mrp: number, discountPct: number): number => Math.round(Number((mrp * (100 - discountPct)).toFixed(6))) / 100;
/** A type's fixed unit price (Marketing / Head office: MARKETING_UNIT_PRICE), or undefined = MRP less discount %. */
const fixedPrice = (type: BulkOrderType | null): number | undefined => (type ? BULK_ORDERS.FIXED_UNIT_PRICE[type] : undefined);
/** A priced line (not a fixed-price type) whose total is under ₹LINE_TOTAL_MIN (v2, 2026-11-23). '' = OK. */
const lineTotalProblem = (type: BulkOrderType, lineTotal: number): string =>
  fixedPrice(type) === undefined && lineTotal < BULK_ORDERS.LINE_TOTAL_MIN
    ? `the line comes to ₹${lineTotal.toFixed(2)}: each line must be at least ₹${BULK_ORDERS.LINE_TOTAL_MIN} (lower the discount or raise the qty)` : '';
/** The unit price of a line of this type. */
const unitPriceOf = (type: BulkOrderType, mrp: number, discountPct: number): number => fixedPrice(type) ?? priceAfterDiscount(mrp, discountPct);
/** A discount % from a request: 0 to below 100 (v2: 100% refused), 2 decimals; a fixed-price type takes none (0 or left out). '' = OK. */
const discountProblem = (d: unknown, type: BulkOrderType | null): string =>
  !(typeof d === 'number' && Number.isFinite(d) && d >= 0 && d < BULK_ORDERS.DISCOUNT_MAX && round2(d) === d)
    ? `a % from 0 to below ${BULK_ORDERS.DISCOUNT_MAX} (${BULK_ORDERS.DISCOUNT_MAX}% is not allowed) with at most 2 decimals`
    // no type code or price in the words: Marketing / Head office people never see amounts ("Free order", v2 2026-11-23)
    : fixedPrice(type) !== undefined && d !== 0 ? '0: Marketing / Head office orders take no discount (free orders)' : '';

interface AddressIn { line: string; city: string; state: string; pincode: string }

/** A typed state in the list's spelling; one not on the list = a field issue ("Noida" is a city). '' stays '' (required: the caller). */
const stateProblem = (c: Checker, typed: string, field: string): string => {
  if (!typed) return '';
  const s = stateOf(typed);
  if (!s) c.add(field, errorMessage(ERROR_CODES.STATE_NOT_IN_LIST, field, typed));
  return s ?? typed;
};

/** An address object under `field` (delivery `address`, Institutional `billingAddress`). */
export const checkAddress = (c: Checker, v: unknown, field: string = F.ADDRESS): AddressIn => {
  const a = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  if (!v || typeof v !== 'object') c.add(field, errorMessage(ERROR_CODES.FIELD_REQUIRED, field));
  const pincode = c.text(a[F.PINCODE], `${field}.${F.PINCODE}`, 10);
  const valid = BULK_ORDERS.PINCODE_RE.test(pincode);
  if (pincode && !valid) c.add(`${field}.${F.PINCODE}`, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, `${field}.${F.PINCODE}`, '6 digits (not starting with 0)'));
  // a pincode of our list (2026-12-08, master_pincodes): its state is the one saved (Uniware refused typed ones like
  // "jammu" / "Kolkata"), its city fills an empty one; an unknown pincode keeps what was typed (both required)
  const known = valid ? pincodeInfo(pincode) : null;
  const city = c.text(a[F.CITY], `${field}.${F.CITY}`, BULK_ORDERS.CITY_MAX, !known);
  const typedState = c.text(a[F.STATE], `${field}.${F.STATE}`, BULK_ORDERS.CITY_MAX, !known);
  // an unknown pincode: the state must be one of the list (2026-12-08, MKT-2026-0160 "Noida" refused by Uniware)
  const state = known ? '' : stateProblem(c, typedState, `${field}.${F.STATE}`);
  return {
    line: c.text(a[F.LINE], `${field}.${F.LINE}`, BULK_ORDERS.ADDRESS_MAX),
    city: city || known?.city || '',
    state: known?.state ?? state,
    pincode,
  };
};

/**
 * Institutional requester details (2026-11-12, user: "name and all details are from the requester"): institution name
 * and billing address required (or "same as delivery"), GSTIN / email optional but checked when given.
 */
interface InstitutionIn { name: string; gstin: string | null; email: string | null; billing: AddressIn | null; billingSame: boolean }

const checkInstitution = (c: Checker, body: Record<string, unknown>): InstitutionIn => {
  const name = c.text(body[F.INSTITUTION], F.INSTITUTION, BULK_INSTITUTION.NAME_MAX);
  const gstin = c.text(body[F.GSTIN], F.GSTIN, 15, false).toUpperCase().replace(/\s/g, '') || null;
  if (gstin && !BULK_INSTITUTION.GSTIN_RE.test(gstin)) c.add(F.GSTIN, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.GSTIN, 'a 15-character GSTIN (e.g. 27AAAAA0000A1Z5)'));
  const email = c.text(body[F.EMAIL], F.EMAIL, BULK_INSTITUTION.EMAIL_MAX, false) || null;
  if (email && !BULK_INSTITUTION.EMAIL_RE.test(email)) c.add(F.EMAIL, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.EMAIL, 'an email address'));
  const same = body[F.BILLING_SAME];
  if (same !== undefined && typeof same !== 'boolean') c.add(F.BILLING_SAME, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.BILLING_SAME, 'true or false'));
  const billingSame = same === true;
  const billing = billingSame ? null : checkAddress(c, body[F.BILLING], F.BILLING);
  return { name, gstin, email, billing, billingSame };
};

/** The bulk_orders columns of the requester details (all NULL on a Marketing order). */
const institutionCols = (i: InstitutionIn | null, delivery: { addressLine: string; city: string; state: string; pincode: string }, customerId: string | null = null) => {
  const b = i ? (i.billingSame ? { line: delivery.addressLine, city: delivery.city, state: delivery.state, pincode: delivery.pincode } : i.billing!) : null;
  return {
    institutionName: i?.name ?? null, gstin: i?.gstin ?? null, contactEmail: i?.email ?? null, institutionCustomerId: customerId,
    billingAddressLine: b?.line ?? null, billingCity: b?.city ?? null, billingState: b?.state ?? null, billingPincode: b?.pincode ?? null,
  };
};

export const isId = (v: unknown): v is string | number => (typeof v === 'number' && Number.isInteger(v) && v > 0) || (typeof v === 'string' && /^\d{1,18}$/.test(v));

// ---- SKUs ----------------------------------------------------------------------------------------------------------

export interface BulkSku { pepCode: string; name: string | null; mrp: number; ean: string | null; brand: string | null }

/**
 * Active SKUs with an MRP whose code starts with / name contains / EAN equals the text (at most SKU_RESULTS_MAX), code
 * matches first. Matched in memory on the shared cached SKU list (masters.cache cachedPepSkus, 2026-11-11): no DB query
 * per keystroke; a Masters save drops it at once, anything else within CACHE_TTL_SECONDS. Display only: the price of an
 * order is read fresh from the DB on submit.
 */
/** v2 1f: a SKU's brand key (lower case, trimmed) or '' = no brand (empty / "0" in the master). */
export const brandKey = (b: string | null | undefined): string => {
  const k = (b ?? '').trim();
  if (BULK_ORDERS.NO_BRAND.includes(k)) return '';
  // 2026-12-17: the tool's brand is the code rule (DND); orders made as "Drip N Dip" are the same brand
  return k.toLowerCase() === 'drip n dip' ? 'dnd' : k.toLowerCase();
};
/** Shown in Bulk Orders: active, with an MRP, and on the Bulk Orders list (master_skus.bulk_orderable, 2026-11-24). */
const orderable = (s: MasterSku) => s.isActive !== false && Number(s.mrp) > 0 && s.bulkOrderable === true;

/** v2 1f: the brands of the orderable SKUs (from the cached list), each in its most used spelling, A-Z. */
export const bulkBrands = async (): Promise<string[]> => {
  const seen = new Map<string, Map<string, number>>();
  for (const s of await cachedPepSkus()) {
    const k = brandKey(s.brandName);
    if (!k || !orderable(s)) continue;
    const m = seen.get(k) ?? new Map<string, number>();
    const shown = (s.brandName ?? '').trim();
    m.set(shown, (m.get(shown) ?? 0) + 1);
    seen.set(k, m);
  }
  return [...seen.values()].map((m) => [...m.entries()].sort((a, b) => b[1] - a[1])[0][0]).sort((a, b) => a.localeCompare(b));
};

export const searchBulkSkus = async (q: unknown, brand?: unknown): Promise<BulkSku[]> => {
  const text = typeof q === 'string' ? q.trim().toLowerCase() : '';
  // v2 1f: SKUs of the chosen brand only; no brand chosen = nothing (the form says "Select the brand")
  const want = typeof brand === 'string' ? brandKey(brand) : '';
  if (text.length < BULK_ORDERS.SKU_QUERY_MIN || !want) return [];
  // 2026-11-30 (PM: "SKU code search is not working"): a code was found only from its first letters (Mcaf370, not "370" /
  // "WB_N1"). Now: any part of the code, spaces / _ / - ignored (mcaf 370 = Mcaf370); every word of a name (coffee scrub);
  // (an EAN from its start until 2026-12-02: user "SKU search is SKU code and name only, remove EAN").
  // Rank: code starts with it, then code has it, then the name.
  const flat = (v: string | null | undefined) => (v ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  const typed = flat(text);
  const words = text.split(/\s+/).filter(Boolean);
  const hits: { s: MasterSku; rank: number }[] = [];
  for (const s of await cachedPepSkus()) {
    if (!orderable(s) || brandKey(s.brandName) !== want) continue;
    const code = flat(s.pepCode);
    const name = (s.productName ?? '').toLowerCase();
    const rank = code.startsWith(typed) ? 0 : code.includes(typed) ? 1
      : words.every((w) => name.includes(w)) ? 2 : -1;
    if (rank >= 0) hits.push({ s, rank });
  }
  hits.sort((a, b) => a.rank - b.rank || a.s.pepCode.localeCompare(b.s.pepCode));
  return hits.slice(0, BULK_ORDERS.SKU_RESULTS_MAX).map(({ s }) => ({ pepCode: s.pepCode, name: s.productName, mrp: Number(s.mrp), ean: s.eanCode, brand: s.brandName }));
};

// ---- locations -----------------------------------------------------------------------------------------------------

const locationOut = (l: BulkLocation) => ({
  id: String(l.id), type: l.orderType, label: l.label,
  address: { line: l.addressLine, city: l.city, state: l.state, pincode: l.pincode },
  createdAt: l.createdAt,
});

const typeParam = (c: Checker, v: unknown): BulkOrderType | null => c.oneOf(v, F.TYPE, BULK_ORDER_TYPES);

export const listBulkLocations = async (actor: BulkActor, type: unknown) => {
  const c = new Checker();
  const t = typeParam(c, type);
  c.fail();
  needType(await bulkRights(actor), t!, ACCESS_LEVEL.VIEWER);
  const found = await AppDataSource.getRepository(BulkLocation).find({ where: { orderType: t! }, order: { label: 'ASC' }, take: BULK_ORDERS.LOCATIONS_MAX });
  return found.map(locationOut);
};

const labelTaken = async (m: EntityManager, type: BulkOrderType, label: string): Promise<boolean> =>
  (await m.getRepository(BulkLocation).count({ where: { orderType: type, label } })) > 0;

const insertLocation = async (m: EntityManager, type: BulkOrderType, label: string, a: AddressIn, userId: number): Promise<BulkLocation> => {
  if (await labelTaken(m, type, label)) throw appError(ERROR_CODES.BULK_LOCATION_LABEL_TAKEN, label);
  const repo = m.getRepository(BulkLocation);
  const res = await repo.insert({ orderType: type, label, addressLine: a.line, city: a.city, state: a.state, pincode: a.pincode, createdBy: userId });
  return repo.findOneByOrFail({ id: String(res.identifiers[0].id) });
};

/** Saves a location for later orders of the type (editor on the type). */
export const addBulkLocation = async (actor: BulkActor, body: Record<string, unknown>) => {
  const c = new Checker();
  const t = typeParam(c, body[F.TYPE]);
  const label = c.text(body[F.LABEL], F.LABEL, BULK_ORDERS.LABEL_MAX);
  const address = checkAddress(c, body[F.ADDRESS]);
  c.fail();
  needType(await bulkRights(actor), t!, ACCESS_LEVEL.EDITOR);
  const saved = await AppDataSource.transaction((m) => insertLocation(m, t!, label, address, actor.id));
  log.info(LOG_SOURCE.API, `[bulk-orders] location "${label}" saved (${t}) by user ${actor.id}`);
  return locationOut(saved);
};

// ---- orders --------------------------------------------------------------------------------------------------------

interface LineIn { pepCode: string; qty: number; discountPct: number }

/** The SKU lines under `pre` ('' = the order's own `lines`, `receivers[i].` = that receiver's). */
const checkLines = (c: Checker, v: unknown, type: BulkOrderType | null, pre = ''): LineIn[] => {
  const field = `${pre}${F.LINES}`;
  if (!Array.isArray(v) || !v.length) {
    c.add(field, errorMessage(ERROR_CODES.FIELD_REQUIRED, field));
    return [];
  }
  if (v.length > BULK_ORDERS.LINES_MAX) {
    c.add(field, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, field, `at most ${BULK_ORDERS.LINES_MAX} SKUs`));
    return [];
  }
  const seen = new Set<string>();
  return v.map((raw, i) => {
    const l = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const at = (f: string) => `${field}[${i}].${f}`;
    const pepCode = c.text(l[F.PEP_CODE], at(F.PEP_CODE), 100);
    const qty = l[F.QTY];
    const d = l[F.DISCOUNT] ?? 0;
    if (!(typeof qty === 'number' && Number.isInteger(qty) && qty >= 1 && qty <= BULK_ORDERS.QTY_MAX)) {
      c.add(at(F.QTY), errorMessage(ERROR_CODES.FIELD_NOT_INT_RANGE, at(F.QTY), 1, BULK_ORDERS.QTY_MAX));
    }
    const dWhy = discountProblem(d, type);
    if (dWhy) c.add(at(F.DISCOUNT), errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, at(F.DISCOUNT), dWhy));
    const key = pepCode.toUpperCase();
    if (pepCode && seen.has(key)) c.add(at(F.PEP_CODE), errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, at(F.PEP_CODE), 'a SKU not already on another line (change that line\'s quantity)'));
    seen.add(key);
    return { pepCode, qty: qty as number, discountPct: d as number };
  });
};

/**
 * MySQL may answer a deadlock when two FIRST orders of a type + year insert the counter row at the same moment: the
 * whole transaction is rolled back, so it is simply run again (nothing was written).
 */
const withDeadlockRetry = async <T>(run: () => Promise<T>, tries = 3): Promise<T> => {
  for (let i = 1; ; i += 1) {
    try {
      return await run();
    } catch (err) {
      const code = (err as { code?: string; driverError?: { code?: string } }).driverError?.code ?? (err as { code?: string }).code;
      if (code !== 'ER_LOCK_DEADLOCK' || i >= tries) throw err;
      log.warn(LOG_SOURCE.DB, `[bulk-orders] deadlock on a new order, trying again (${i} of ${tries - 1})`);
    }
  }
};

/** Takes the next PO number of a type in THIS transaction: one atomic upsert (row locked until commit). */
const takeBulkPoNumber = async (m: EntityManager, type: BulkOrderType, year = istYear()): Promise<string> => {
  await m.query(
    `INSERT INTO ${TABLES.BULK_ORDER_COUNTERS} (order_type, order_year, last_serial) VALUES (?, ?, LAST_INSERT_ID(1))
     ON DUPLICATE KEY UPDATE last_serial = LAST_INSERT_ID(last_serial + 1)`,
    [type, year],
  );
  const [{ n }] = await m.query<{ n: string | number }[]>('SELECT LAST_INSERT_ID() AS n');
  return `${BULK_PO_PREFIX[type]}-${year}-${String(n).padStart(BULK_ORDERS.SERIAL_DIGITS, '0')}`;
};

/** v2 piece 2: one receiver as checked; `pre` = where its fields are in the request ('' or `receivers[i].`). */
interface ReceiverIn { pre: string; name: string; phone: string; locationId: string | null; address: AddressIn | null; saveAs: string; lines: LineIn[] }

/** One receiver's fields under `pre`: name, 10-digit phone, a saved location or an address (+ name to save it), its lines. */
const checkReceiver = (c: Checker, raw: unknown, pre: string, type: BulkOrderType | null, lenient: boolean): ReceiverIn => {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const at = (f: string) => `${pre}${f}`;
  const name = c.text(b[F.RECEIVER_NAME], at(F.RECEIVER_NAME), BULK_ORDERS.NAME_MAX);
  const phoneText = c.text(b[F.RECEIVER_PHONE], at(F.RECEIVER_PHONE), 20);
  const phone = phoneText ? normalPhone(phoneText) : null;
  if (phoneText && !phone) c.add(at(F.RECEIVER_PHONE), errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, at(F.RECEIVER_PHONE), 'a 10-digit phone number'));
  // where: a saved location (its id) or an address typed now (+ optional name to save it under)
  const rawLocation = b[F.LOCATION_ID];
  let locationId: string | null = null;
  let address: AddressIn | null = null;
  let saveAs = '';
  if (rawLocation !== undefined && rawLocation !== null && rawLocation !== '') {
    if (!isId(rawLocation)) c.add(at(F.LOCATION_ID), errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, at(F.LOCATION_ID), 'a saved location id'));
    else locationId = String(rawLocation);
  } else {
    address = checkAddress(c, b[F.ADDRESS], at(F.ADDRESS));
    saveAs = c.text(b[F.SAVE_LOCATION_AS], at(F.SAVE_LOCATION_AS), BULK_ORDERS.LABEL_MAX, false);
  }
  const lines = checkLines(c, b[F.LINES], type, pre);
  return { pre, name, phone: phone ?? (lenient ? phoneText : ''), locationId, address, saveAs, lines };
};

const EMPTY_RECEIVER: ReceiverIn = { pre: '', name: '', phone: '', locationId: null, address: { line: '', city: '', state: '', pincode: '' }, saveAs: '', lines: [] };

/**
 * v2 piece 2: the receivers of an order. No `receivers` = one receiver from the order's own fields (as before; every
 * Institutional order). `receivers` = Marketing / Head office only, 1 to RECEIVERS_MAX, RECEIVER_LINES_MAX lines in all.
 */
const checkReceivers = (c: Checker, body: Record<string, unknown>, type: BulkOrderType | null, lenient: boolean): ReceiverIn[] => {
  const raw = body[F.RECEIVERS];
  if (raw === undefined || raw === null) return [checkReceiver(c, body, '', type, lenient)];
  if (type && !isMarketingLike(type)) {
    c.add(F.RECEIVERS, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.RECEIVERS, 'left out: only Marketing / Head office orders go to several receivers'));
    return [EMPTY_RECEIVER];
  }
  if (!Array.isArray(raw) || !raw.length || raw.length > BULK_ORDERS.RECEIVERS_MAX) {
    c.add(F.RECEIVERS, Array.isArray(raw) && raw.length
      ? errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.RECEIVERS, `at most ${BULK_ORDERS.RECEIVERS_MAX} receivers`)
      : errorMessage(ERROR_CODES.FIELD_REQUIRED, F.RECEIVERS));
    return [EMPTY_RECEIVER];
  }
  const out = raw.map((r, i) => checkReceiver(c, r, `${F.RECEIVERS}[${i}].`, type, lenient));
  if (out.reduce((s, r) => s + r.lines.length, 0) > BULK_ORDERS.RECEIVER_LINES_MAX) {
    c.add(F.RECEIVERS, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.RECEIVERS, `at most ${BULK_ORDERS.RECEIVER_LINES_MAX} SKU lines over all receivers`));
  }
  const names = new Set<string>();
  out.forEach((r) => {
    const k = r.saveAs.toLowerCase();
    if (k && names.has(k)) c.add(`${r.pre}${F.SAVE_LOCATION_AS}`, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, `${r.pre}${F.SAVE_LOCATION_AS}`, 'a name not used by another receiver of this order'));
    names.add(k);
  });
  return out;
};

/** An order's fields as checked from a create / edit request (before the SKUs are priced). */
interface OrderIn {
  type: BulkOrderType;
  orderedBy: string;
  neededBy: string | null;
  priority: string;
  fastTrackRemarks: string | null;
  purpose: string | null;
  /** v2 1f. */
  brand: string;
  mode: string | null;
  note: string | null;
  /** v2 piece 2: one or more (Marketing / Head office); receiver 1 = the order's own fields when `receivers` is not sent. */
  receivers: ReceiverIn[];
  /** Institutional only (else null). */
  institution: InstitutionIn | null;
  /** v2 piece 5a: Institutional, placed for this customer (institution filled from it by withCustomer). */
  customerId: string | null;
  /** 2026-11-24: the buyer organisation of the order (the person's, else the customer's; null = ours). */
  orgId?: string | null;
}

/** Checks a create / edit body; `fixedType` = an edit (the type never changes). Throws 400 with every wrong field. */
const parseOrder = (body: Record<string, unknown>, fixedType?: BulkOrderType, more?: (c: Checker) => void, lenient = false): OrderIn => {
  const c = new Checker(lenient);
  const type = fixedType ?? typeParam(c, body[F.TYPE]);
  const orderedBy = c.text(body[F.ORDERED_BY], F.ORDERED_BY, BULK_ORDERS.NAME_MAX);
  const priority = c.oneOf(body[F.PRIORITY] ?? BULK_PRIORITY.NORMAL, F.PRIORITY, BULK_PRIORITIES);
  const fastTrack = priority === BULK_PRIORITY.FAST_TRACK;
  // v2 1d: Needed by required for Fast-track, optional for Normal; never in the past
  const neededBy = c.text(body[F.NEEDED_BY], F.NEEDED_BY, 10, fastTrack) || null;
  if (neededBy && !isDay(neededBy)) c.add(F.NEEDED_BY, errorMessage(ERROR_CODES.FIELD_NOT_DAY, F.NEEDED_BY));
  else if (neededBy && neededBy < todayIst()) c.add(F.NEEDED_BY, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.NEEDED_BY, 'today or later'));
  // Fast-track remarks: required for Fast-track (why it is urgent), not kept otherwise
  const fastTrackRemarks = fastTrack ? c.text(body[F.FAST_TRACK_REMARKS], F.FAST_TRACK_REMARKS, BULK_ORDERS.FAST_TRACK_REMARKS_MAX) || null : null;
  // purpose: Marketing orders only (user), optional
  const purpose = type === BULK_ORDER_TYPE.MARKETING ? c.text(body[F.PURPOSE], F.PURPOSE, BULK_ORDERS.PURPOSE_MAX, false) || null : null;
  // delivery mode: Marketing (and Head office, which works like it) only (the design shows it only there)
  const mode = isMarketingLike(type) ? c.oneOf(body[F.MODE], F.MODE, BULK_DELIVERY_MODES) : null;
  const note = c.text(body[F.NOTE], F.NOTE, BULK_ORDERS.NOTE_MAX, false) || null;
  // v2 1f: one brand per order (every line is checked against it when priced)
  const brand = c.text(body[F.BRAND], F.BRAND, BULK_ORDERS.BRAND_MAX);
  const receivers = checkReceivers(c, body, type, lenient);
  // v2 piece 5a: an Institutional order for a saved customer takes its company / GSTIN / email / billing (withCustomer)
  const rawCustomer = type === BULK_ORDER_TYPE.INSTITUTIONAL ? body[F.CUSTOMER_ID] : undefined;
  const customerId = rawCustomer === undefined || rawCustomer === null || rawCustomer === '' ? null : isId(rawCustomer) ? String(rawCustomer) : '';
  if (customerId === '') c.add(F.CUSTOMER_ID, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.CUSTOMER_ID, 'a customer id'));
  const institution = type === BULK_ORDER_TYPE.INSTITUTIONAL && customerId === null ? checkInstitution(c, body) : null;
  more?.(c);
  c.fail();
  return { type: type!, orderedBy, neededBy, priority: priority!, fastTrackRemarks, purpose, mode, note, receivers, institution, brand, customerId: customerId || null };
};

/** v2 piece 5a: the order's institution from its customer (active), else 400 customerId. Returns the order (same object). */
const withCustomer = async (o: OrderIn, actorOrg: string | null = null): Promise<OrderIn> => {
  o.orgId = actorOrg;
  if (!o.customerId) return o;
  const cu = await AppDataSource.getRepository(BulkInstitutionCustomer).findOneBy({ id: o.customerId, isActive: true });
  // an outside buyer: only a customer of its own organisation
  if (!cu || (actorOrg && String(cu.buyerOrgId ?? '') !== actorOrg)) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: F.CUSTOMER_ID, code: ERROR_CODES.VALIDATION_FAILED, message: `No active Institutional customer ${o.customerId}` }]);
  o.institution = {
    name: cu.companyName, gstin: cu.gstin, email: cu.contactEmail, billingSame: false,
    billing: { line: cu.billingAddressLine, city: cu.billingCity, state: cu.billingState, pincode: cu.billingPincode },
  };
  o.orgId = actorOrg ?? (cu.buyerOrgId ? String(cu.buyerOrgId) : null);
  return o;
};

/** v2 piece 5a: whether each customer's GSTIN is verified (orders show 'GSTIN unverified'): one query. */
const customersVerified = async (ids: (string | null)[]): Promise<Map<string, boolean>> => {
  const want = [...new Set(ids.filter((x): x is string => !!x).map(String))];
  if (!want.length) return new Map();
  const rows = await AppDataSource.getRepository(BulkInstitutionCustomer).find({ select: { id: true, gstinVerifiedAt: true }, where: { id: In(want) } });
  return new Map(rows.map((r) => [String(r.id), r.gstinVerifiedAt !== null]));
};

/** Today's MRP / name / active of SKUs from OUR master (one read; never the cache, never the request). */
const skusNow = async (codes: string[]): Promise<Map<string, MasterSku>> => {
  if (!codes.length) return new Map();
  const skus = await AppDataSource.getRepository(MasterSku).find({
    select: { pepCode: true, productName: true, mrp: true, isActive: true, brandName: true, bulkOrderable: true },
    where: { pepCode: In(codes) },
  });
  return new Map(skus.map((s) => [s.pepCode.toUpperCase(), s]));
};

/** Why a SKU cannot be priced today ('' = it can). */
const notSellable = (code: string, s: MasterSku | undefined): string =>
  !s || s.isActive === false ? `${code} is not an active SKU in the PEP SKU master`
    : !s.mrp || Number(s.mrp) <= 0 ? `${code} has no MRP in the PEP SKU master: ask the masters team` : '';

interface PricedLine {
  lineNo: number; receiverNo: number; pepCode: string; productName: string | null; mrp: number; requestedQty: number; requestedDiscountPct: number;
  qty: number; discountPct: number; unitPrice: number; lineTotal: number;
}

/**
 * The lines of every receiver priced on today's MRP (requested = what is asked now), numbered 1.. across the receivers;
 * 400 naming each SKU that cannot be sold (field = where the line is in the request).
 */
const priceLines = async (type: BulkOrderType, receivers: ReceiverIn[], brand?: string): Promise<PricedLine[]> => {
  const lines = receivers.flatMap((r, ri) => r.lines.map((l, i) => ({ ...l, receiverNo: ri + 1, at: `${r.pre}${F.LINES}[${i}]` })));
  const byCode = await skusNow([...new Set(lines.map((l) => l.pepCode))]);
  const c = new Checker();
  lines.forEach((l) => {
    const s = byCode.get(l.pepCode.toUpperCase());
    const why = notSellable(l.pepCode, s);
    if (why) c.add(`${l.at}.${F.PEP_CODE}`, why);
    // 2026-11-24: only SKUs on the Bulk Orders list (new / edited / draft orders; an approval keeps what was asked)
    else if (s?.bulkOrderable !== true) c.add(`${l.at}.${F.PEP_CODE}`, `${l.pepCode} is not on the Bulk Orders SKU list: ask the masters team`);
    // v2 1f: one brand per order (the master's brand_name)
    else if (brand !== undefined && brandKey(s?.brandName) !== brandKey(brand)) {
      const has = (s?.brandName ?? '').trim();
      c.add(`${l.at}.${F.PEP_CODE}`, `${l.pepCode} is not a ${brand} SKU (its brand in the PEP SKU master: ${brandKey(has) ? has : 'none: ask the masters team'})`);
    }
  });
  c.fail();
  const priced = lines.map((l, i) => {
    const s = byCode.get(l.pepCode.toUpperCase())!;
    const mrp = Number(s.mrp);
    const unitPrice = unitPriceOf(type, mrp, l.discountPct);
    return {
      lineNo: i + 1, receiverNo: l.receiverNo, pepCode: s.pepCode, productName: s.productName, mrp,
      requestedQty: l.qty, requestedDiscountPct: l.discountPct, qty: l.qty, discountPct: l.discountPct,
      unitPrice, lineTotal: round2(unitPrice * l.qty),
    };
  });
  priced.forEach((p, i) => {
    const why = lineTotalProblem(type, p.lineTotal);
    if (why) c.add(`${lines[i].at}.${F.DISCOUNT}`, why);
  });
  c.fail();
  return priced;
};

/** Units / MRP / value of priced lines (kept on the order so lists need no line query). */
export const totalsOf = (lines: { qty: number; mrp: number; lineTotal: number }[]) => ({
  lineCount: lines.length,
  totalUnits: lines.reduce((s, l) => s + l.qty, 0),
  totalMrp: round2(lines.reduce((s, l) => s + l.mrp * l.qty, 0)),
  totalValue: round2(lines.reduce((s, l) => s + l.lineTotal, 0)),
});

/** The delivery address of a receiver: a saved location of the type, or the typed one (saved under a name if asked). */
const whereTo = async (m: EntityManager, type: BulkOrderType, r: ReceiverIn, userId: number) => {
  if (r.address) {
    const saved = r.saveAs ? await insertLocation(m, type, r.saveAs, r.address, userId) : null;
    return { locationId: saved ? String(saved.id) : null, locationLabel: saved?.label ?? null, addressLine: r.address.line, city: r.address.city, state: r.address.state, pincode: r.address.pincode };
  }
  const loc = await m.getRepository(BulkLocation).findOneBy({ id: r.locationId!, orderType: type });
  if (!loc) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: `${r.pre}${F.LOCATION_ID}`, code: ERROR_CODES.VALIDATION_FAILED, message: `No saved ${type} location ${r.locationId}` }]);
  return { locationId: String(loc.id), locationLabel: loc.label, addressLine: loc.addressLine, city: loc.city, state: loc.state, pincode: loc.pincode };
};
type Place = Awaited<ReturnType<typeof whereTo>>;

/**
 * v2 piece 2: every receiver's address (saved locations made as asked) + the order's receiver columns (= receiver 1, so
 * lists / search / older code read the order row alone) + receiver_count.
 */
const placeAll = async (m: EntityManager, o: OrderIn, userId: number) => {
  const places: Place[] = [];
  for (const r of o.receivers) places.push(await whereTo(m, o.type, r, userId));
  const first = o.receivers[0];
  return { places, cols: { receiverName: first.name, receiverPhone: first.phone, ...places[0], receiverCount: o.receivers.length } };
};

/** v2 piece 2: the order's receiver rows written again (only before a sale order exists: create / edit / draft). */
const writeReceivers = async (m: EntityManager, orderId: string, o: OrderIn, places: Place[], priced: PricedLine[]) => {
  const repo = m.getRepository(BulkOrderReceiver);
  await repo.delete({ orderId });
  await repo.insert(o.receivers.map((r, i) => ({
    orderId, receiverNo: i + 1, receiverName: r.name, receiverPhone: r.phone, ...places[i],
    totalUnits: priced.filter((l) => l.receiverNo === i + 1).reduce((s, l) => s + l.qty, 0),
  })));
};

/** One timeline row (bulk_order_events), in the same transaction as the change. */
export const addEvent = (m: EntityManager, orderId: string, action: BulkEventAction, by: number, note: string | null, changes: unknown = null) =>
  m.getRepository(BulkOrderEvent).insert({ orderId, action, byUserId: by, note, changes: changes as object | null });

/**
 * Does an order need approval (v2 1c, BULK_APPROVAL)? More units than the type's threshold, or a Porter delivery
 * (Marketing-like types). `why` = the reasons for the timeline / API, empty when not needed.
 */
const approvalNeed = (setting: BulkTypeSetting | null, type: BulkOrderType, units: number, mode: string | null): { needed: boolean; why: string[] } => {
  const why: string[] = [];
  const over = setting?.approvalOverUnits ?? null;
  if (over !== null && units > over) why.push(BULK_APPROVAL.WHY_UNITS(units, over));
  if (isMarketingLike(type) && mode && BULK_APPROVAL.MODES.includes(mode)) why.push(BULK_APPROVAL.WHY_MODE(mode));
  return { needed: why.length > 0, why };
};
const settingOf = (type: BulkOrderType) => AppDataSource.getRepository(BulkTypeSetting).findOneBy({ orderType: type });

/** 2026-11-30: one head office address of the admin list (Users & Roles > Settings > Bulk Orders). */
export interface HeadOffice { id: string; label: string; receiverName: string; receiverPhone: string; line: string; city: string; state: string; pincode: string }
export const readHeadOffices = async (): Promise<HeadOffice[]> => {
  const row = await AppDataSource.getRepository(AppState).findOneBy({ key: BULK_APPROVAL.HEAD_OFFICE_KEY });
  const v = (row?.value ?? null) as { addresses?: unknown; line?: string; pincode?: string } | null;
  if (Array.isArray(v?.addresses)) return (v.addresses as HeadOffice[]).filter((x) => x && x.id && x.line && x.pincode);
  // the 2026-11-25 single address (one object) = the list's first and only one
  if (v?.line && v.pincode) return [{ ...(v as unknown as Omit<HeadOffice, 'id' | 'label'>), id: BULK_HEAD_OFFICE.LEGACY_ID, label: BULK_HEAD_OFFICE.LEGACY_LABEL }];
  return [];
};

/**
 * 2026-11-30 (user: "Head office = locked address only, from the setting; they can pick"): a Head office order goes to
 * the head office address it picked (body headOfficeId; the only one when there is one): whatever address / saved
 * location came in is replaced by it; one receiver. A draft may be saved without (it is checked on Submit).
 */
/**
 * The Uniware channel for an order's type + brand (bulk_type_channels, 2026-12-02: Marketing / Head office), or null
 * (Institutional, or no row for its brand). Our team's Create sale order panel fills it in (still editable).
 */
export const channelForType = async (o: Pick<BulkOrder, 'orderType' | 'brand'>): Promise<string | null> => {
  const want = brandKey(o.brand);
  const rows = await AppDataSource.getRepository(BulkTypeChannel).find({ where: { orderType: o.orderType, isActive: true } });
  return rows.find((r) => brandKey(r.brand) === want)?.uniwareChannel ?? null;
};

const lockHeadOffice = async (o: OrderIn, body: Record<string, unknown>, draft = false): Promise<OrderIn> => {
  if (o.type !== BULK_ORDER_TYPE.HEAD_OFFICE) return o;
  const c = new Checker();
  if (o.receivers.length > 1) c.add(F.RECEIVERS, BULK_HEAD_OFFICE.ONE_RECEIVER);
  const list = await readHeadOffices();
  const raw = body[F.HEAD_OFFICE_ID];
  const id = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  const picked = id ? list.find((h) => h.id === id) : list.length === 1 ? list[0] : undefined;
  if (!picked && !draft) c.add(F.HEAD_OFFICE_ID, !list.length ? BULK_HEAD_OFFICE.NOT_SET : id ? BULK_HEAD_OFFICE.GONE : BULK_HEAD_OFFICE.PICK);
  c.fail();
  if (!picked) return o;
  const [r] = o.receivers;
  return { ...o, receivers: [{ ...r, locationId: null, saveAs: '', address: { line: picked.line, city: picked.city, state: picked.state, pincode: picked.pincode } }] };
};

/**
 * Creates a bulk order (editor on its type): prices from the PEP SKU master, a new PO number; pending approval when the
 * approval rules say so (v2 1c), else submitted (straight to our team).
 */
export const createBulkOrder = async (actor: BulkActor, body: Record<string, unknown>) => {
  if (body[F.DRAFT] === true) return createDraft(actor, body);
  const o = await lockHeadOffice(await withCustomer(parseOrder(body), await buyerOrgOf(actor.id)), body);
  needType(await bulkRights(actor), o.type, ACCESS_LEVEL.EDITOR);
  const priced = await priceLines(o.type, o.receivers, o.brand);
  const setting = await settingOf(o.type);
  const paymentCheck = setting?.paymentCheck === true;
  const approval = approvalNeed(setting, o.type, totalsOf(priced).totalUnits, o.mode);

  const id = await withDeadlockRetry(() => AppDataSource.transaction(async (m) => {
    const { places, cols } = await placeAll(m, o, actor.id);
    const poNumber = await takeBulkPoNumber(m, o.type);
    const res = await m.getRepository(BulkOrder).insert({
      poNumber, orderType: o.type, status: approval.needed ? BULK_ORDER_STATUS.PENDING_APPROVAL : BULK_ORDER_STATUS.SUBMITTED, orderedBy: o.orderedBy,
      ...cols, neededBy: o.neededBy, deliveryMode: o.mode, priority: o.priority, note: o.note,
      fastTrackRemarks: o.fastTrackRemarks, purpose: o.purpose, brand: o.brand,
      ...institutionCols(o.institution, places[0], o.customerId), buyerOrgId: o.orgId ?? null, ...totalsOf(priced), createdBy: actor.id, paymentStatus: paymentCheck ? BULK_PAYMENT_STATUS.UNBILLED : null,
    });
    const orderId = String(res.identifiers[0].id);
    await m.getRepository(BulkOrderLine).insert(priced.map((l) => ({ ...l, orderId })));
    await writeReceivers(m, orderId, o, places, priced);
    await addEvent(m, orderId, BULK_EVENT.CREATED, actor.id, o.note, { approval: approval.why });
    log.info(LOG_SOURCE.API, `[bulk-orders] ${poNumber} created (${o.type}, ${o.receivers.length} receiver(s), ${priced.length} SKU lines, ${approval.needed ? `approval: ${approval.why.join(', ')}` : 'no approval needed'}) by user ${actor.id}`);
    return orderId;
  }));
  const made = await getBulkOrder(actor, id);
  await notifyNew(made, approval.needed, actor.id);
  return made;
};

/**
 * The order locked for a change (SELECT ... FOR UPDATE: an edit, a cancel and a decision never cross); 404 when it does not
 * exist, 409 BULK_ORDER_NOT_PENDING when it is no longer waiting for approval.
 */
const lockPending = async (m: EntityManager, id: string): Promise<BulkOrder> => {
  const o = await m.getRepository(BulkOrder).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
  if (!o) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, id);
  if (o.status !== BULK_ORDER_STATUS.PENDING_APPROVAL) throw appError(ERROR_CODES.BULK_ORDER_NOT_PENDING, o.poNumber, o.status);
  return o;
};

/**
 * The order locked for the requester's edit / cancel (v2 1c): pending approval, or submitted (no approval needed, sale
 * order not made yet). 409 BULK_ORDER_NOT_EDITABLE otherwise.
 */
const lockEditable = async (m: EntityManager, id: string, actorId?: number): Promise<BulkOrder> => {
  const o = await m.getRepository(BulkOrder).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
  // a draft belongs to its creator alone (v2 1g)
  if (!o || (o.status === BULK_ORDER_STATUS.DRAFT && o.createdBy !== actorId)) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, id);
  if (!BULK_EDITABLE_STATUSES.includes(o.status)) throw appError(ERROR_CODES.BULK_ORDER_NOT_EDITABLE, o.poNumber, o.status);
  return o;
};

/** 2026-11-24: an outside buyer (org set) sees only its organisation's rows; our people (no org) see every row. */
export const inOrg = (r: Pick<BulkRights, 'org'>, rowOrg: string | null): boolean => !r.org || String(rowOrg ?? '') === r.org;

/** The order's type for a check before the transaction (404 when missing or not visible to the person). */
export const typeOfOrder = async (r: BulkRights, id: string): Promise<BulkOrderType> => {
  if (!isId(id)) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, String(id));
  const o = await AppDataSource.getRepository(BulkOrder).findOne({ select: { id: true, orderType: true, buyerOrgId: true }, where: { id } });
  const t = o?.orderType as BulkOrderType | undefined;
  if (!t || !allows(r.types[t] ?? ACCESS_LEVEL.NONE, ACCESS_LEVEL.VIEWER) || !inOrg(r, o!.buyerOrgId)) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, id);
  return t;
};

type SummaryLine = { pepCode: string; qty: number; discountPct: number; receiverNo?: number };
/** `R2 CODE x3 @0%` on a several-receivers order, else `CODE x3 @0%`. */
const lineSummary = (ls: SummaryLine[], multi = false) => ls.map((l) => `${multi ? `R${l.receiverNo ?? 1} ` : ''}${l.pepCode} x${l.qty} @${l.discountPct}%`);

/** v2 1e: what an edit did to the lines, by SKU: added / removed / qty or discount changed (old -> new). */
export const diffLines = (before: { pepCode: string; qty: number; discountPct: number }[], after: { pepCode: string; qty: number; discountPct: number }[]) => {
  const key = (c: string) => c.toUpperCase();
  const was = new Map(before.map((l) => [key(l.pepCode), l]));
  const now = new Map(after.map((l) => [key(l.pepCode), l]));
  const out: { pepCode: string; change: 'added' | 'removed' | 'changed'; qty?: [number, number]; discountPct?: [number, number] }[] = [];
  for (const l of after) {
    const b = was.get(key(l.pepCode));
    if (!b) { out.push({ pepCode: l.pepCode, change: 'added', qty: [0, l.qty] }); continue; }
    const c: (typeof out)[number] = { pepCode: l.pepCode, change: 'changed' };
    if (b.qty !== l.qty) c.qty = [b.qty, l.qty];
    if (Number(b.discountPct) !== Number(l.discountPct)) c.discountPct = [Number(b.discountPct), Number(l.discountPct)];
    if (c.qty || c.discountPct) out.push(c);
  }
  for (const b of before) if (!now.has(key(b.pepCode))) out.push({ pepCode: b.pepCode, change: 'removed', qty: [b.qty, 0] });
  return out;
};

/** v2 piece 2: diffLines per receiver (each change + its receiverNo when the order has / had several receivers). */
const diffByReceiver = (before: SummaryLine[], after: SummaryLine[], multi: boolean) => {
  const nos = [...new Set([...before, ...after].map((l) => l.receiverNo ?? 1))].sort((a, b) => a - b);
  return nos.flatMap((n) => diffLines(before.filter((l) => (l.receiverNo ?? 1) === n), after.filter((l) => (l.receiverNo ?? 1) === n))
    .map((x) => (multi ? { receiverNo: n, ...x } : x)));
};

const RECEIVER_FIELDS = ['receiverName', 'receiverPhone', 'locationLabel', 'addressLine', 'city', 'state', 'pincode'] as const;
type ReceiverRow = Pick<BulkOrderReceiver, (typeof RECEIVER_FIELDS)[number] | 'receiverNo'>;

/** v2 piece 2: receivers added / removed / changed by an edit (field by field, old -> new). */
export const diffReceivers = (before: ReceiverRow[], after: ReceiverRow[]) => {
  const was = new Map(before.map((r) => [r.receiverNo, r]));
  const now = new Map(after.map((r) => [r.receiverNo, r]));
  const out: { receiverNo: number; change: 'added' | 'removed' | 'changed'; name: string; fields?: { field: string; from: unknown; to: unknown }[] }[] = [];
  for (const r of after) {
    const b = was.get(r.receiverNo);
    if (!b) { out.push({ receiverNo: r.receiverNo, change: 'added', name: r.receiverName }); continue; }
    const fields = RECEIVER_FIELDS.filter((k) => String(b[k] ?? '') !== String(r[k] ?? '')).map((k) => ({ field: k, from: b[k] ?? null, to: r[k] ?? null }));
    if (fields.length) out.push({ receiverNo: r.receiverNo, change: 'changed', name: r.receiverName, fields });
  }
  for (const b of before) if (!now.has(b.receiverNo)) out.push({ receiverNo: b.receiverNo, change: 'removed', name: b.receiverName });
  return out;
};

/**
 * Edits an order still waiting for approval (user 2026-11-11: "it can get cancelled and editable"; editor on its type):
 * the same body as create (type cannot change), lines priced again on today's MRP, same PO number, still pending.
 */
export const updateBulkOrder = async (actor: BulkActor, id: string, body: Record<string, unknown>) => {
  const r = await needAnyBulk(actor);
  const t = await typeOfOrder(r, id);
  needType(r, t, ACCESS_LEVEL.EDITOR);
  // v2 1g: a draft is saved again (draft: true) or submitted (no remark needed: nothing was sent before)
  const now = await AppDataSource.getRepository(BulkOrder).findOne({ select: { id: true, status: true, createdBy: true }, where: { id } });
  if (now?.status === BULK_ORDER_STATUS.DRAFT) {
    if (now.createdBy !== actor.id) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, id);
    return body[F.DRAFT] === true ? saveDraft(actor, id, t, body) : submitDraft(actor, id, t, body);
  }
  if (body[F.DRAFT] === true) throw appError(ERROR_CODES.BULK_ORDER_NOT_EDITABLE, id, now?.status ?? 'gone');
  // v2 1e: every edit says why (kept with the change); checked with the rest of the body (all problems in one 400)
  let remark = '';
  const o = await lockHeadOffice(await withCustomer(parseOrder(body, t, (c) => { remark = c.text(body[F.EDIT_REMARK], F.EDIT_REMARK, BULK_ORDERS.EDIT_REMARK_MAX); }), await buyerOrgOf(actor.id)), body);
  const priced = await priceLines(t, o.receivers, o.brand);
  const approval = approvalNeed(await settingOf(t), t, totalsOf(priced).totalUnits, o.mode);
  let moved = false;
  await AppDataSource.transaction(async (m) => {
    const cur = await lockEditable(m, id);
    // the rules again (v2 1c): an edit may need approval now, or no longer
    const status = approval.needed ? BULK_ORDER_STATUS.PENDING_APPROVAL : BULK_ORDER_STATUS.SUBMITTED;
    const before = await m.getRepository(BulkOrderLine).find({ where: { orderId: id }, order: { lineNo: 'ASC' } });
    const receiversBefore = await m.getRepository(BulkOrderReceiver).find({ where: { orderId: id }, order: { receiverNo: 'ASC' } });
    const { places, cols } = await placeAll(m, o, actor.id);
    const next = {
      orderedBy: o.orderedBy, ...cols, neededBy: o.neededBy,
      fastTrackRemarks: o.fastTrackRemarks, purpose: o.purpose, brand: o.brand,
      deliveryMode: o.mode, priority: o.priority, note: o.note, ...institutionCols(o.institution, places[0], o.customerId), buyerOrgId: o.orgId ?? null,
    };
    const fields = (Object.keys(next) as (keyof typeof next)[]).filter((k) => String(cur[k] ?? '') !== String(next[k] ?? ''));
    // v2 1e: field by field, old -> new (dates / text as stored), and the lines added / removed / changed
    const fieldChanges = fields.map((k) => ({ field: k, from: cur[k] ?? null, to: next[k] ?? null }));
    // v2 piece 2: per receiver when the order has / had several (receiverNo on each change + receiver changes)
    const multi = receiversBefore.length > 1 || o.receivers.length > 1;
    const lineChanges = diffByReceiver(before, priced, multi);
    const receiverChanges = multi ? diffReceivers(receiversBefore, o.receivers.map((r, i) => ({ receiverNo: i + 1, receiverName: r.name, receiverPhone: r.phone, ...places[i] }))) : [];
    await m.getRepository(BulkOrderLine).delete({ orderId: id });
    await m.getRepository(BulkOrderLine).insert(priced.map((l) => ({ ...l, orderId: id })));
    await writeReceivers(m, id, o, places, priced);
    await m.getRepository(BulkOrder).update({ id }, { ...next, ...totalsOf(priced), status, updatedAt: new Date() });
    await addEvent(m, id, BULK_EVENT.EDITED, actor.id, remark, {
      fields, fieldChanges, lineChanges, ...(receiverChanges.length ? { receiverChanges } : {}), linesBefore: lineSummary(before, multi), linesAfter: lineSummary(priced, multi),
      ...(status !== cur.status ? { status: [cur.status, status], approval: approval.why } : {}),
    });
    log.info(LOG_SOURCE.API, `[bulk-orders] ${cur.poNumber} edited by user ${actor.id}`);
    moved = status !== cur.status;
  });
  const after = await getBulkOrder(actor, id);
  if (moved) await notifyNew(after, after.status === BULK_ORDER_STATUS.PENDING_APPROVAL, actor.id);
  return after;
};

// ---- duplicate warning (2026-11-24, backlog M5.7) -------------------------------------------------------------------

/**
 * "Have I ordered this already?" before Submit (editor on the type; NOTHING saved, never blocks): the person's own
 * orders of the type from the last DUPLICATE_DAYS (not rejected / cancelled / drafts) with the SAME set of SKUs and at
 * least one delivery pincode in common. `excludeId` = the order being edited. 3 queries (orders, lines, receivers).
 */
export const bulkDuplicateCheck = async (actor: BulkActor, body: Record<string, unknown>) => {
  const c = new Checker();
  const type = typeParam(c, body[F.TYPE]);
  const list = (k: string) => (Array.isArray(body[k]) ? (body[k] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : null);
  const codes = list(F.PEP_CODES);
  const pins = list(F.PINCODES);
  if (!codes?.length) c.add(F.PEP_CODES, errorMessage(ERROR_CODES.FIELD_REQUIRED, F.PEP_CODES));
  if (!pins) c.add(F.PINCODES, errorMessage(ERROR_CODES.FIELD_NOT_LIST, F.PINCODES));
  const ex = body[F.EXCLUDE_ID];
  c.fail();
  needType(await bulkRights(actor), type!, ACCESS_LEVEL.EDITOR);
  const want = [...new Set(codes!.map((x) => x.toUpperCase()))].sort().join('|');
  const pinSet = new Set(pins);
  const since = new Date(Date.now() - BULK_ORDERS.DUPLICATE_DAYS * 86_400_000);
  const recent = await AppDataSource.getRepository(BulkOrder).createQueryBuilder('o')
    .select(['o.id', 'o.poNumber', 'o.status', 'o.createdAt', 'o.totalUnits', 'o.pincode'])
    .where('o.createdBy = :me AND o.orderType = :type AND o.createdAt >= :since AND o.status NOT IN (:...closed)', {
      me: actor.id, type, since, closed: [BULK_ORDER_STATUS.REJECTED, BULK_ORDER_STATUS.CANCELLED, BULK_ORDER_STATUS.DRAFT],
    })
    .andWhere(isId(ex) ? 'o.id <> :ex' : '1 = 1', { ex: isId(ex) ? String(ex) : null })
    .orderBy('o.createdAt', 'DESC').take(50).getMany();
  if (!recent.length) return [];
  const ids = recent.map((o) => String(o.id));
  const [lines, receivers] = await Promise.all([
    AppDataSource.getRepository(BulkOrderLine).find({ select: { orderId: true, pepCode: true }, where: { orderId: In(ids) } }),
    AppDataSource.getRepository(BulkOrderReceiver).find({ select: { orderId: true, pincode: true }, where: { orderId: In(ids) } }),
  ]);
  return recent.filter((o) => {
    const id = String(o.id);
    const set = [...new Set(lines.filter((l) => String(l.orderId) === id).map((l) => l.pepCode.toUpperCase()))].sort().join('|');
    const orderPins = [o.pincode, ...receivers.filter((r) => String(r.orderId) === id).map((r) => r.pincode)];
    return set === want && (!pinSet.size || orderPins.some((p) => pinSet.has(p)));
  }).slice(0, BULK_ORDERS.DUPLICATE_MAX).map((o) => ({ id: String(o.id), poNumber: o.poNumber, status: o.status, createdAt: o.createdAt, totalUnits: o.totalUnits }));
};

// ---- receivers upload (v2 piece 2) ---------------------------------------------------------------------------------

interface RowIssue { row: number; field: string; message: string }
interface UploadReceiver {
  receiverName: string; receiverPhone: string; address: AddressIn;
  lines: { pepCode: string; name: string | null; mrp: number; qty: number }[]; rows: number[];
}

/** A qty from a file cell: a whole number 1..QTY_MAX (a number or its text), else null. */
const qtyOf = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= BULK_ORDERS.QTY_MAX ? n : null;
};
const groupKey = (r: { receiverName: string; receiverPhone: string; address: AddressIn }) =>
  [r.receiverName, r.receiverPhone, r.address.pincode, r.address.line].map((s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()).join('|');

/**
 * Checks the rows of an uploaded receivers file (Marketing / Head office; editor on the type). NOTHING is saved: the form
 * loads the good receivers and lists the bad rows. One row = receiver name, number, address, city, state, pincode, SKU
 * code, qty; rows of the same receiver (name + number + pincode + address) make one receiver with several SKUs.
 * SKUs checked on the cached SKU list (on the Bulk Orders list, of the brand); the order itself is checked again on Submit.
 */
export const checkBulkReceiverRows = async (actor: BulkActor, body: Record<string, unknown>) => {
  const c = new Checker();
  const type = typeParam(c, body[F.TYPE]);
  // 2026-11-30: Head office orders go to one head office address (no receivers file)
  if (type && type !== BULK_ORDER_TYPE.MARKETING) c.add(F.TYPE, BULK_HEAD_OFFICE.MARKETING_ONLY);
  const brand = c.text(body[F.BRAND], F.BRAND, BULK_ORDERS.BRAND_MAX);
  const rows = body[F.ROWS];
  if (!Array.isArray(rows) || !rows.length) c.add(F.ROWS, errorMessage(ERROR_CODES.FIELD_REQUIRED, F.ROWS));
  else if (rows.length > BULK_ORDERS.RECEIVER_LINES_MAX) c.add(F.ROWS, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.ROWS, `at most ${BULK_ORDERS.RECEIVER_LINES_MAX} rows`));
  c.fail();
  needType(await bulkRights(actor), type!, ACCESS_LEVEL.EDITOR);
  const skus = new Map((await cachedPepSkus()).map((s) => [s.pepCode.toUpperCase(), s]));
  const errors: RowIssue[] = [];
  const groups = new Map<string, UploadReceiver>();
  (rows as unknown[]).forEach((raw, i) => {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    // the file's own row number when the screen sends it (header = row 1), else the position
    const row = typeof r[F.ROW] === 'number' && Number.isInteger(r[F.ROW]) ? (r[F.ROW] as number) : i + 1;
    const rc = new Checker();
    const receiverName = rc.text(r[F.RECEIVER_NAME], F.RECEIVER_NAME, BULK_ORDERS.NAME_MAX);
    const phoneText = rc.text(typeof r[F.RECEIVER_PHONE] === 'number' ? String(r[F.RECEIVER_PHONE]) : r[F.RECEIVER_PHONE], F.RECEIVER_PHONE, 20);
    const receiverPhone = phoneText ? normalPhone(phoneText) : null;
    if (phoneText && !receiverPhone) rc.add(F.RECEIVER_PHONE, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.RECEIVER_PHONE, 'a 10-digit phone number'));
    const pin = typeof r[F.PINCODE] === 'number' ? String(r[F.PINCODE]) : r[F.PINCODE];
    const address = {
      line: rc.text(r[F.LINE], F.LINE, BULK_ORDERS.ADDRESS_MAX), city: rc.text(r[F.CITY], F.CITY, BULK_ORDERS.CITY_MAX),
      state: rc.text(r[F.STATE], F.STATE, BULK_ORDERS.CITY_MAX), pincode: rc.text(pin, F.PINCODE, 10),
    };
    // the pincode list's state wins; else the typed one must be a state (2026-12-08)
    const knownPin = pincodeInfo(address.pincode);
    address.state = knownPin ? knownPin.state : stateProblem(rc, address.state, F.STATE);
    if (address.pincode && !BULK_ORDERS.PINCODE_RE.test(address.pincode)) rc.add(F.PINCODE, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.PINCODE, '6 digits (not starting with 0)'));
    const code = rc.text(r[F.PEP_CODE], F.PEP_CODE, 100);
    const s = code ? skus.get(code.toUpperCase()) : undefined;
    if (code) {
      const why = notSellable(code, s);
      if (why) rc.add(F.PEP_CODE, why);
      else if (!orderable(s!)) rc.add(F.PEP_CODE, `${code} is not on the Bulk Orders SKU list: ask the masters team`);
      else if (brandKey(s!.brandName) !== brandKey(brand)) rc.add(F.PEP_CODE, `${code} is not a ${brand} SKU`);
    }
    const qty = qtyOf(r[F.QTY]);
    if (qty === null) rc.add(F.QTY, errorMessage(ERROR_CODES.FIELD_NOT_INT_RANGE, F.QTY, 1, BULK_ORDERS.QTY_MAX));
    if (rc.issues.length) {
      errors.push(...rc.issues.map((x) => ({ row, field: x.field, message: x.message })));
      return;
    }
    const rec = { receiverName, receiverPhone: receiverPhone!, address };
    const key = groupKey(rec);
    const g = groups.get(key) ?? { ...rec, lines: [], rows: [] };
    if (g.lines.some((l) => l.pepCode.toUpperCase() === s!.pepCode.toUpperCase())) {
      errors.push({ row, field: F.PEP_CODE, message: `${s!.pepCode} is already on another row of this receiver (put the total qty on one row)` });
      return;
    }
    g.lines.push({ pepCode: s!.pepCode, name: s!.productName, mrp: Number(s!.mrp), qty: qty! });
    g.rows.push(row);
    groups.set(key, g);
  });
  const receivers = [...groups.values()];
  if (receivers.length > BULK_ORDERS.RECEIVERS_MAX) errors.push({ row: 0, field: F.RECEIVERS, message: `The file has ${receivers.length} receivers: at most ${BULK_ORDERS.RECEIVERS_MAX} per order` });
  return { receivers, errors, rowCount: (rows as unknown[]).length };
};

// ---- notifications + remind (v2 piece 3) ----------------------------------------------------------------------------

type OrderOut = Awaited<ReturnType<typeof getBulkOrder>>;
const notifyOrder = (o: OrderOut) => ({ id: o.id, poNumber: o.poNumber, createdBy: o.createdBy.id, orderType: o.type, totalUnits: o.totalUnits });

/** A new / sent / re-ruled order: the approvers (approval needed) or our team (straight to the team). */
const notifyNew = (o: OrderOut, needsApproval: boolean, actor: number) =>
  notifyBulk(needsApproval ? 'approval_needed' : 'for_team', notifyOrder(o), actor);

/** When the requester may remind our team (null = not now: not waiting to be placed). */
export const remindAvailableAt = (status: string, createdAt: Date, decidedAt: Date | null, lastRemind: Date | null): Date | null => {
  if (!BULK_NOTIFY.REMIND_STATUSES.includes(status)) return null;
  const since = status === BULK_ORDER_STATUS.APPROVED && decidedAt ? decidedAt : createdAt;
  const first = since.getTime() + BULK_NOTIFY.REMIND_AFTER_H * 3_600_000;
  const again = lastRemind ? lastRemind.getTime() + BULK_NOTIFY.REMIND_COOLDOWN_H * 3_600_000 : 0;
  return new Date(Math.max(first, again));
};

/** The requester (editor on the type) nudges our team: bell (+ email if on) to COPT, logged on the timeline. */
export const remindBulkOrder = async (actor: BulkActor, id: string) => {
  const r = await needAnyBulk(actor);
  needType(r, await typeOfOrder(r, id), ACCESS_LEVEL.EDITOR);
  await AppDataSource.transaction(async (m) => {
    const o = await m.getRepository(BulkOrder).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!o) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, id);
    const last = await m.getRepository(BulkOrderEvent).findOne({ where: { orderId: id, action: BULK_EVENT.REMINDED }, order: { id: 'DESC' } });
    const at = remindAvailableAt(o.status, o.createdAt, o.decidedAt, last?.createdAt ?? null);
    if (!at) throw appError(ERROR_CODES.BULK_REMIND_NOT_NOW, o.poNumber, `it is ${o.status.replace(/_/g, ' ')}`);
    if (at.getTime() > Date.now()) throw appError(ERROR_CODES.BULK_REMIND_NOT_NOW, o.poNumber, `possible from ${at.toISOString()}`);
    await addEvent(m, id, BULK_EVENT.REMINDED, actor.id, null);
  });
  const o = await getBulkOrder(actor, id);
  await notifyBulk('remind', notifyOrder(o), actor.id);
  return o;
};

// ---- drafts (v2 1g) -------------------------------------------------------------------------------------------------

/** The order columns of a parsed order (a draft's may be empty: NOT NULL text columns take ''). */
const orderCols = (o: OrderIn) => ({
  orderedBy: o.orderedBy, neededBy: o.neededBy, deliveryMode: o.mode,
  priority: o.priority, note: o.note, fastTrackRemarks: o.fastTrackRemarks, purpose: o.purpose, brand: o.brand || null,
});

/** A new draft: only the type is needed (and editor on it); what is filled is checked as usual. */
const createDraft = async (actor: BulkActor, body: Record<string, unknown>) => {
  const tc = new Checker();
  const type = typeParam(tc, body[F.TYPE]);
  tc.fail();
  needType(await bulkRights(actor), type!, ACCESS_LEVEL.EDITOR);
  const o = await lockHeadOffice(await withCustomer(parseOrder(body, type!, undefined, true), await buyerOrgOf(actor.id)), body, true);
  const priced = await priceLines(o.type, o.receivers, o.brand || undefined);
  const id = await AppDataSource.transaction(async (m) => {
    const { places, cols } = await placeAll(m, o, actor.id);
    const res = await m.getRepository(BulkOrder).insert({
      poNumber: `${BULK_ARCHIVE.DRAFT_PREFIX}${randomUUID().slice(0, 20)}`, orderType: o.type, status: BULK_ORDER_STATUS.DRAFT,
      ...orderCols(o), ...cols, ...institutionCols(o.institution, places[0], o.customerId), buyerOrgId: o.orgId ?? null, ...totalsOf(priced), createdBy: actor.id, paymentStatus: null,
    });
    const orderId = String(res.identifiers[0].id);
    await m.getRepository(BulkOrder).update({ id: orderId }, { poNumber: `${BULK_ARCHIVE.DRAFT_PREFIX}${orderId}` });
    if (priced.length) await m.getRepository(BulkOrderLine).insert(priced.map((l) => ({ ...l, orderId })));
    await writeReceivers(m, orderId, o, places, priced);
    await addEvent(m, orderId, BULK_EVENT.CREATED, actor.id, null, { draft: true });
    return orderId;
  });
  log.info(LOG_SOURCE.API, `[bulk-orders] draft ${id} (${o.type}) saved by user ${actor.id}`);
  return getBulkOrder(actor, id);
};

/** A draft saved again: everything replaced, no history row (nothing was sent yet). */
const saveDraft = async (actor: BulkActor, id: string, type: BulkOrderType, body: Record<string, unknown>) => {
  const o = await lockHeadOffice(await withCustomer(parseOrder(body, type, undefined, true), await buyerOrgOf(actor.id)), body, true);
  const priced = await priceLines(type, o.receivers, o.brand || undefined);
  await AppDataSource.transaction(async (m) => {
    await lockEditable(m, id, actor.id);
    const { places, cols } = await placeAll(m, o, actor.id);
    await m.getRepository(BulkOrderLine).delete({ orderId: id });
    if (priced.length) await m.getRepository(BulkOrderLine).insert(priced.map((l) => ({ ...l, orderId: id })));
    await writeReceivers(m, id, o, places, priced);
    await m.getRepository(BulkOrder).update({ id }, { ...orderCols(o), ...cols, ...institutionCols(o.institution, places[0], o.customerId), buyerOrgId: o.orgId ?? null, ...totalsOf(priced), updatedAt: new Date() });
  });
  return getBulkOrder(actor, id);
};

/** Submit a draft: every check of a new order, the approval rules, its real PO number, the payment check of today. */
const submitDraft = async (actor: BulkActor, id: string, type: BulkOrderType, body: Record<string, unknown>) => {
  const o = await lockHeadOffice(await withCustomer(parseOrder(body, type), await buyerOrgOf(actor.id)), body);
  const priced = await priceLines(type, o.receivers, o.brand);
  const setting = await settingOf(type);
  const approval = approvalNeed(setting, type, totalsOf(priced).totalUnits, o.mode);
  await withDeadlockRetry(() => AppDataSource.transaction(async (m) => {
    await lockEditable(m, id, actor.id);
    const { places, cols } = await placeAll(m, o, actor.id);
    const poNumber = await takeBulkPoNumber(m, type);
    await m.getRepository(BulkOrderLine).delete({ orderId: id });
    await m.getRepository(BulkOrderLine).insert(priced.map((l) => ({ ...l, orderId: id })));
    await writeReceivers(m, id, o, places, priced);
    await m.getRepository(BulkOrder).update({ id }, {
      poNumber, status: approval.needed ? BULK_ORDER_STATUS.PENDING_APPROVAL : BULK_ORDER_STATUS.SUBMITTED, createdAt: new Date(), updatedAt: new Date(),
      ...orderCols(o), ...cols, ...institutionCols(o.institution, places[0], o.customerId), buyerOrgId: o.orgId ?? null, ...totalsOf(priced),
      paymentStatus: setting?.paymentCheck === true ? BULK_PAYMENT_STATUS.UNBILLED : null,
    });
    await addEvent(m, id, BULK_EVENT.SUBMITTED, actor.id, o.note, { approval: approval.why, poNumber });
    log.info(LOG_SOURCE.API, `[bulk-orders] draft ${id} submitted as ${poNumber} by user ${actor.id}`);
  }));
  const sent = await getBulkOrder(actor, id);
  await notifyNew(sent, approval.needed, actor.id);
  return sent;
};

/** Cancels an order still waiting for approval (editor on its type); `reason` optional. */
export const cancelBulkOrder = async (actor: BulkActor, id: string, body: Record<string, unknown>) => {
  const r = await needAnyBulk(actor);
  needType(r, await typeOfOrder(r, id), ACCESS_LEVEL.EDITOR);
  const c = new Checker();
  const reason = c.text(body[F.REASON], F.REASON, BULK_ORDERS.NOTE_MAX, false) || null;
  c.fail();
  await AppDataSource.transaction(async (m) => {
    const cur = await lockEditable(m, id, actor.id);
    await m.getRepository(BulkOrder).update({ id }, { status: BULK_ORDER_STATUS.CANCELLED, updatedAt: new Date() });
    await addEvent(m, id, BULK_EVENT.CANCELLED, actor.id, reason);
    log.info(LOG_SOURCE.API, `[bulk-orders] ${cur.poNumber} cancelled by user ${actor.id}`);
  });
  return getBulkOrder(actor, id);
};

/** 403 unless the person approves bulk orders (editor on BULK_PAGE.APPROVE). Admin / developer may approve their own. */
export const needApprover = (r: BulkRights): void => {
  if (!allows(r.approve, ACCESS_LEVEL.EDITOR)) throw appError(ERROR_CODES.BULK_NOT_APPROVER);
};

interface LineChangeIn { lineNo: number; qty?: number; discountPct?: number }

/** Checks an approve body: line changes (existing line numbers), lines to remove, note. */
const parseDecision = (body: Record<string, unknown>, lineNos: Set<number>, type: BulkOrderType) => {
  const c = new Checker();
  const changes: LineChangeIn[] = [];
  const raw = body[F.LINES];
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw)) c.add(F.LINES, errorMessage(ERROR_CODES.FIELD_NOT_LIST, F.LINES));
    else raw.forEach((x, i) => {
      const l = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
      const at = (f: string) => `${F.LINES}[${i}].${f}`;
      const no = l[F.LINE_NO];
      if (!(typeof no === 'number' && lineNos.has(no))) c.add(at(F.LINE_NO), errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, at(F.LINE_NO), 'a line number of this order'));
      const out: LineChangeIn = { lineNo: no as number };
      if (l[F.QTY] !== undefined) {
        const q = l[F.QTY];
        if (!(typeof q === 'number' && Number.isInteger(q) && q >= 1 && q <= BULK_ORDERS.QTY_MAX)) c.add(at(F.QTY), errorMessage(ERROR_CODES.FIELD_NOT_INT_RANGE, at(F.QTY), 1, BULK_ORDERS.QTY_MAX));
        else out.qty = q;
      }
      if (l[F.DISCOUNT] !== undefined) {
        const d = l[F.DISCOUNT];
        const dWhy = discountProblem(d, type);
        if (dWhy) c.add(at(F.DISCOUNT), errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, at(F.DISCOUNT), dWhy));
        else out.discountPct = d as number;
      }
      changes.push(out);
    });
  }
  const rawRemove = body[F.REMOVE_LINES] ?? [];
  const remove = new Set<number>();
  if (!Array.isArray(rawRemove) || rawRemove.some((n) => !(typeof n === 'number' && lineNos.has(n)))) {
    c.add(F.REMOVE_LINES, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.REMOVE_LINES, 'a list of line numbers of this order'));
  } else rawRemove.forEach((n) => remove.add(n as number));
  if (lineNos.size && [...lineNos].every((n) => remove.has(n))) c.add(F.REMOVE_LINES, 'At least one line must stay: reject the order instead');
  const note = c.text(body[F.NOTE], F.NOTE, BULK_ORDERS.NOTE_MAX, false) || null;
  c.fail();
  return { changes, remove, note };
};

/**
 * Approves an order (editor on Approve bulk orders): the approver may change qty / discount per line or remove lines;
 * every line is priced again on TODAY's MRP (user 2026-11-11); the requester's values stay in requested_*; each change
 * (old -> new) is on the timeline. 409 when it is no longer pending (e.g. a second approver at the same moment).
 */
export const approveBulkOrder = async (actor: BulkActor, id: string, body: Record<string, unknown>) => {
  const r = await needAnyBulk(actor);
  needApprover(r);
  await typeOfOrder(r, id);
  await AppDataSource.transaction(async (m) => {
    const cur = await lockPending(m, id);
    const lines = await m.getRepository(BulkOrderLine).find({ where: { orderId: id }, order: { lineNo: 'ASC' } });
    const type = cur.orderType as BulkOrderType;
    const d = parseDecision(body, new Set(lines.map((l) => l.lineNo)), type);
    const byNo = new Map(d.changes.map((x) => [x.lineNo, x]));
    const kept = lines.filter((l) => !d.remove.has(l.lineNo));
    const today = await skusNow(kept.map((l) => l.pepCode));
    const c = new Checker();
    kept.forEach((l) => {
      const why = notSellable(l.pepCode, today.get(l.pepCode.toUpperCase()));
      if (why) c.add(`line ${l.lineNo}`, `${why}: remove the line or reject the order`);
    });
    c.fail();
    const changed: Record<string, unknown>[] = [];
    const next = kept.map((l) => {
      const x = byNo.get(l.lineNo);
      const qty = x?.qty ?? l.qty;
      // a fixed-price type (Marketing) never keeps a discount, also on an order saved before that rule
      const discountPct = fixedPrice(type) !== undefined ? 0 : x?.discountPct ?? l.discountPct;
      const mrp = Number(today.get(l.pepCode.toUpperCase())!.mrp);
      const unitPrice = unitPriceOf(type, mrp, discountPct);
      const diff: Record<string, unknown> = {};
      if (qty !== l.qty) diff.qty = [l.qty, qty];
      if (discountPct !== l.discountPct) diff.discountPct = [l.discountPct, discountPct];
      if (mrp !== l.mrp) diff.mrp = [l.mrp, mrp];
      if (Object.keys(diff).length) changed.push({ lineNo: l.lineNo, pepCode: l.pepCode, ...diff });
      return { line: l, qty, discountPct, mrp, unitPrice, lineTotal: round2(unitPrice * qty) };
    });
    next.forEach((n) => {
      const why = lineTotalProblem(type, n.lineTotal);
      if (why) c.add(`line ${n.line.lineNo}`, why);
    });
    c.fail();
    // v2 piece 2: every receiver keeps at least one line (else reject, or the requester edits the order)
    for (const n of [...new Set(lines.map((l) => l.receiverNo))]) {
      if (!kept.some((l) => l.receiverNo === n)) c.add(F.REMOVE_LINES, `Receiver ${n} would have no SKUs left: keep one of its lines or reject the order`);
    }
    c.fail();
    for (const l of lines.filter((x) => d.remove.has(x.lineNo))) changed.push({ lineNo: l.lineNo, pepCode: l.pepCode, removed: true });
    if (d.remove.size) await m.getRepository(BulkOrderLine).delete({ orderId: id, lineNo: In([...d.remove]) });
    for (const n of next) {
      await m.getRepository(BulkOrderLine).update({ id: n.line.id }, { qty: n.qty, discountPct: n.discountPct, mrp: n.mrp, unitPrice: n.unitPrice, lineTotal: n.lineTotal });
    }
    // v2 piece 2: each receiver's units as approved (one UPDATE per receiver whose units moved)
    const receivers = await m.getRepository(BulkOrderReceiver).find({ select: { id: true, receiverNo: true, totalUnits: true }, where: { orderId: id } });
    for (const r of receivers) {
      const units = next.filter((n) => n.line.receiverNo === r.receiverNo).reduce((s, n) => s + n.qty, 0);
      if (units !== r.totalUnits) await m.getRepository(BulkOrderReceiver).update({ id: r.id }, { totalUnits: units });
    }
    const now = new Date();
    await m.getRepository(BulkOrder).update({ id }, {
      status: BULK_ORDER_STATUS.APPROVED, decidedBy: actor.id, decidedAt: now, decisionNote: d.note, updatedAt: now,
      ...totalsOf(next.map((n) => ({ qty: n.qty, mrp: n.mrp, lineTotal: n.lineTotal }))),
    });
    await addEvent(m, id, BULK_EVENT.APPROVED, actor.id, d.note, changed.length ? { lines: changed } : null);
    log.info(LOG_SOURCE.API, `[bulk-orders] ${cur.poNumber} approved by user ${actor.id} (${changed.length} line changes)`);
  });
  const done = await getBulkOrder(actor, id);
  // v2 piece 3: the requester hears it, our team gets it to place
  await notifyBulk('approved', notifyOrder(done), actor.id);
  await notifyBulk('for_team', notifyOrder(done), actor.id);
  return done;
};

/**
 * 2026-12-18 (user): our team (PO review EDITOR, the route checks) lowers qty or removes lines of an approved order
 * BEFORE its sale order is made: no stock, or the stock is kept for another channel. The sale order, proforma and
 * invoice then carry only what goes. Body { lines?: [{ lineNo, qty }] (lower only), removeLines?: [lineNo], reason:
 * no_stock | other_channel | other, note? (required for other) }. Prices stay as approved (line total = unit price x
 * new qty); at least one line per receiver stays (else cancel the order). Removed lines are deleted (as an approver's
 * removal); every change is on the timeline (TRIMMED). The requester gets a bell; a payment already submitted / paid =
 * flagged on the timeline + a bell to finance (refund / adjust outside POST FG).
 */
export const trimBulkOrder = async (actor: { id: number }, id: string, body: Record<string, unknown>) => {
  if (!isId(id)) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, String(id));
  const c = new Checker();
  const reason = c.oneOf(body[F.REASON], F.REASON, Object.keys(BULK_TRIM.REASONS));
  const note = c.text(body[F.NOTE], F.NOTE, BULK_TRIM.NOTE_MAX, reason === BULK_TRIM.REASON_WITH_NOTE) || null;
  c.fail();
  const result = await AppDataSource.transaction(async (m) => {
    const cur = await m.getRepository(BulkOrder).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!cur) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, id);
    const type = cur.orderType as BulkOrderType;
    const receivers = await m.getRepository(BulkOrderReceiver).find({ select: { id: true, receiverNo: true, totalUnits: true, saleOrderCode: true }, where: { orderId: id } });
    if (!BULK_SALE.TYPES.includes(type) || !BULK_PROCESSABLE_STATUSES.includes(cur.status) || cur.uploadId || receivers.some((r) => r.saleOrderCode)) {
      throw appError(ERROR_CODES.BULK_TRIM_NOT_ALLOWED, cur.poNumber, cur.status);
    }
    const lines = await m.getRepository(BulkOrderLine).find({ where: { orderId: id }, order: { lineNo: 'ASC' } });
    const byNo = new Map(lines.map((l) => [l.lineNo, l]));
    const v = new Checker();
    const lower = new Map<number, number>();
    const raw = body[F.LINES] ?? [];
    if (!Array.isArray(raw)) v.add(F.LINES, errorMessage(ERROR_CODES.FIELD_NOT_LIST, F.LINES));
    else raw.forEach((x, i) => {
      const l = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
      const at = (f: string) => `${F.LINES}[${i}].${f}`;
      const no = l[F.LINE_NO];
      const line = typeof no === 'number' ? byNo.get(no) : undefined;
      if (!line) return v.add(at(F.LINE_NO), errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, at(F.LINE_NO), 'a line number of this order'));
      const q = l[F.QTY];
      if (!(typeof q === 'number' && Number.isInteger(q) && q >= 1 && q < line.qty)) return v.add(at(F.QTY), `${at(F.QTY)}: a whole number from 1 to ${line.qty - 1} (lower than now; to drop the line remove it)`);
      lower.set(line.lineNo, q);
    });
    const rawRemove = body[F.REMOVE_LINES] ?? [];
    const remove = new Set<number>();
    if (!Array.isArray(rawRemove) || rawRemove.some((n) => !(typeof n === 'number' && byNo.has(n)))) {
      v.add(F.REMOVE_LINES, errorMessage(ERROR_CODES.FIELD_BAD_FORMAT, F.REMOVE_LINES, 'a list of line numbers of this order'));
    } else rawRemove.forEach((n) => remove.add(n as number));
    for (const n of remove) if (lower.has(n)) v.add(F.REMOVE_LINES, `Line ${n} is both lowered and removed: pick one`);
    v.fail();
    if (!lower.size && !remove.size) v.add(F.LINES, 'Nothing to change: lower a qty or remove a line');
    if (lines.length && lines.every((l) => remove.has(l.lineNo))) v.add(F.REMOVE_LINES, 'At least one line must stay: cancel the order instead');
    for (const r of receivers) {
      const mine = lines.filter((l) => l.receiverNo === r.receiverNo);
      if (receivers.length > 1 && mine.length && mine.every((l) => remove.has(l.lineNo))) v.add(F.REMOVE_LINES, `Receiver ${r.receiverNo} would have no SKUs left: keep one of its lines`);
    }
    const kept = lines.filter((l) => !remove.has(l.lineNo)).map((l) => {
      const qty = lower.get(l.lineNo) ?? l.qty;
      return { line: l, qty, lineTotal: round2(Number(l.unitPrice) * qty) };
    });
    kept.forEach((k) => {
      const why = lower.has(k.line.lineNo) ? lineTotalProblem(type, k.lineTotal) : '';
      if (why) v.add(`line ${k.line.lineNo}`, why);
    });
    v.fail();
    const changed = [
      ...kept.filter((k) => lower.has(k.line.lineNo)).map((k) => ({ lineNo: k.line.lineNo, pepCode: k.line.pepCode, name: k.line.productName, qty: [k.line.qty, k.qty], removed: false })),
      ...lines.filter((l) => remove.has(l.lineNo)).map((l) => ({ lineNo: l.lineNo, pepCode: l.pepCode, name: l.productName, qty: [l.qty, 0], removed: true })),
    ].sort((a, b) => a.lineNo - b.lineNo);
    if (remove.size) await m.getRepository(BulkOrderLine).delete({ orderId: id, lineNo: In([...remove]) });
    for (const k of kept.filter((x) => lower.has(x.line.lineNo))) await m.getRepository(BulkOrderLine).update({ id: k.line.id }, { qty: k.qty, lineTotal: k.lineTotal });
    for (const r of receivers) {
      const units = kept.filter((k) => k.line.receiverNo === r.receiverNo).reduce((s, k) => s + k.qty, 0);
      if (units !== r.totalUnits) await m.getRepository(BulkOrderReceiver).update({ id: r.id }, { totalUnits: units });
    }
    const totals = totalsOf(kept.map((k) => ({ qty: k.qty, mrp: Number(k.line.mrp), lineTotal: k.lineTotal })));
    const afterPayment = !!cur.paymentStatus && BULK_TRIM.PAID_STATUSES.includes(cur.paymentStatus);
    await m.getRepository(BulkOrder).update({ id }, { ...totals, updatedAt: new Date() });
    await addEvent(m, id, BULK_EVENT.TRIMMED, actor.id, note, {
      reason, lines: changed, units: [cur.totalUnits, totals.totalUnits], value: [Number(cur.totalValue), totals.totalValue],
      afterPayment, paymentStatus: cur.paymentStatus,
    });
    log.info(LOG_SOURCE.API, `[bulk-orders] ${cur.poNumber} trimmed by user ${actor.id} before processing (${reason}; ${changed.length} lines${afterPayment ? '; after payment' : ''})`);
    return { changed, afterPayment, before: Number(cur.totalValue), after: totals.totalValue, hideMoney: fixedPrice(type) !== undefined };
  });
  const done = await teamBulkOrder(id);
  const what = result.changed.map((x) => `${x.pepCode} ${x.qty[0]} -> ${x.removed ? 'removed' : x.qty[1]}`).join(', ');
  const why = BULK_TRIM.REASONS[reason!] + (note ? ` (${note})` : '');
  await notifyBulk('trimmed', notifyOrder(done), actor.id, `${what}; reason: ${why}`);
  if (result.afterPayment) {
    const money = result.hideMoney ? '' : `; value Rs ${result.before.toFixed(2)} -> Rs ${result.after.toFixed(2)}, Rs ${round2(result.before - result.after).toFixed(2)} to refund / adjust`;
    await notifyBulk('trimmed_paid', notifyOrder(done), actor.id, `${what}${money}`);
  }
  return done;
};

/** Rejects an order (editor on Approve bulk orders); `reason` required. */
export const rejectBulkOrder = async (actor: BulkActor, id: string, body: Record<string, unknown>) => {
  const r = await needAnyBulk(actor);
  needApprover(r);
  await typeOfOrder(r, id);
  const c = new Checker();
  const reason = c.text(body[F.REASON], F.REASON, BULK_ORDERS.NOTE_MAX);
  c.fail();
  await AppDataSource.transaction(async (m) => {
    const cur = await lockPending(m, id);
    const now = new Date();
    await m.getRepository(BulkOrder).update({ id }, { status: BULK_ORDER_STATUS.REJECTED, decidedBy: actor.id, decidedAt: now, decisionNote: reason, updatedAt: now });
    await addEvent(m, id, BULK_EVENT.REJECTED, actor.id, reason);
    log.info(LOG_SOURCE.API, `[bulk-orders] ${cur.poNumber} rejected by user ${actor.id}`);
  });
  const done = await getBulkOrder(actor, id);
  await notifyBulk('rejected', notifyOrder(done), actor.id, done.decisionNote ?? '');
  return done;
};

const orderOut = (o: BulkOrder, names: Map<number, string>, editCount = 0, verified: Map<string, boolean> = new Map()) => ({
  id: String(o.id), poNumber: o.poNumber, type: o.orderType, status: o.status,
  /** v2 1e: how many times the requester changed it after submitting ("Edited" tag for approvers). */
  editCount,
  /** v2 piece 2: receivers of the order (the fields below = receiver 1; all of them in `receivers` on one order). */
  receiverCount: o.receiverCount,
  orderedBy: o.orderedBy, receiverName: o.receiverName, receiverPhone: o.receiverPhone,
  location: { id: o.locationId ? String(o.locationId) : null, label: o.locationLabel, address: { line: o.addressLine, city: o.city, state: o.state, pincode: o.pincode } },
  neededBy: o.neededBy, mode: o.deliveryMode, priority: o.priority, note: o.note, fastTrackRemarks: o.fastTrackRemarks, purpose: o.purpose, brand: o.brand,
  // 2026-12-02: Marketing / Head office department + use (null when not chosen)
  // Institutional requester details (null on Marketing orders)
  institution: o.institutionName ? {
    // v2 piece 5a: the saved customer it was placed for (null = typed by hand) + whether finance verified its GSTIN
    customerId: o.institutionCustomerId ? String(o.institutionCustomerId) : null,
    gstinVerified: o.institutionCustomerId ? verified.get(String(o.institutionCustomerId)) === true : null,
    name: o.institutionName, gstin: o.gstin, email: o.contactEmail,
    billingAddress: { line: o.billingAddressLine, city: o.billingCity, state: o.billingState, pincode: o.billingPincode },
  } : null,
  // our team's current sale order (step 3b); null until processed (and again after a Verify send back)
  saleOrder: o.saleOrderCode ? {
    code: o.saleOrderCode, facilityCode: o.facilityCode, uniwareChannel: o.uniwareChannel, customerCode: o.customerCode,
    uploadId: o.uploadId ? String(o.uploadId) : null, by: o.processedBy ? { id: o.processedBy, name: names.get(o.processedBy) ?? null } : null, at: o.processedAt,
  } : null,
  lineCount: o.lineCount, totalUnits: o.totalUnits, totalMrp: o.totalMrp, totalValue: o.totalValue,
  createdBy: { id: o.createdBy, name: names.get(o.createdBy) ?? null }, createdAt: o.createdAt,
  decidedBy: o.decidedBy ? { id: o.decidedBy, name: names.get(o.decidedBy) ?? null } : null, decidedAt: o.decidedAt, decisionNote: o.decisionNote,
  // v2 piece 4: courier tracking from Uniware (null until the sync saw a shipment)
  tracking: o.awb || o.dispatchedAt || o.courierStatus ? {
    awb: o.awb, courier: o.courier, courierStatus: o.courierStatus, link: o.trackingLink, dispatchedAt: o.dispatchedAt,
    deliveredAt: o.deliveredAt, invoiceCode: o.invoiceCode, checkedAt: o.trackingCheckedAt,
  } : null,
  // null = no payment check on this order (off for its type when it was created)
  payment: o.paymentStatus ? {
    status: o.paymentStatus, by: o.paymentBy ? { id: o.paymentBy, name: names.get(o.paymentBy) ?? null } : null, at: o.paymentAt, note: o.paymentNote,
    // v2 piece 5b: the Razorpay link finance pasted (the buyer's 'Pay now')
    link: o.paymentLink, linkAt: o.paymentLinkAt,
    // 2026-11-24: bank details text (a QR = a payment_qr document)
    bankDetails: o.paymentBankDetails,
  } : null,
});

export const userNames = async (ids: number[]): Promise<Map<number, string>> => {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return new Map();
  const us = await AppDataSource.getRepository(User).find({ select: { id: true, name: true, email: true }, where: { id: In(uniq) } });
  return new Map(us.map((u) => [u.id, u.name || u.email]));
};

/** 2026-11-25: type / status / payment may each be several (comma separated: the team's Filters panel). */
interface ListQuery { types: BulkOrderType[]; statuses: string[]; payments: string[]; page: number; size: number; search: string; archived: boolean; waitingDays: number | null; unitsMin: number | null; unitsMax: number | null }

/** Checks a list query (type, status, q, page, pageSize); 400 with every wrong one. */
const parseListQuery = (q: Record<string, unknown>): ListQuery => {
  const c = new Checker();
  // 2026-11-25: each may be one value or several, comma separated (every one checked)
  const many = <T extends string>(v: unknown, field: string, allowed: readonly T[]): T[] =>
    (typeof v === 'string' && v !== '' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v === undefined || v === '' ? [] : [v])
      .map((x) => c.oneOf(x, field, allowed)).filter((x): x is T => x !== null);
  const types = many(q.type, F.TYPE, BULK_ORDER_TYPES);
  // a status, or BULK_LIST_READY = approved + submitted (v2 1c: what our team may process)
  const statuses = many(q.status, 'status', [...BULK_ORDER_STATUSES, BULK_LIST_READY, BULK_LIST_ACTIVE] as string[]);
  // v2 1g: 1 / true = only the archive (closed orders not changed for BULK_ARCHIVE.DAYS); else they are left out
  const archived = q[F.ARCHIVED] === '1' || q[F.ARCHIVED] === 'true';
  // payment status (2026-11-13: "Payments to verify"; v2 5b: = payment_submitted)
  const payments = many(q.payment, 'payment', BULK_PAYMENT_STATUSES as string[]);
  const page = q.page === undefined ? 1 : Number(q.page);
  const size = q.pageSize === undefined ? BULK_ORDERS.PAGE_SIZE : Number(q.pageSize);
  if (!Number.isInteger(page) || page < 1) c.add('page', errorMessage(ERROR_CODES.FIELD_NOT_INT_RANGE, 'page', 1, 1_000_000));
  if (!Number.isInteger(size) || size < 1 || size > BULK_ORDERS.PAGE_SIZE_MAX) c.add('pageSize', errorMessage(ERROR_CODES.FIELD_NOT_INT_RANGE, 'pageSize', 1, BULK_ORDERS.PAGE_SIZE_MAX));
  const search = c.text(q.q, 'q', 100, false);
  // 2026-11-24 (M5.6): ready orders (approved / submitted) waiting more than N days since approval (or since the request)
  const w = q[F.WAITING_DAYS];
  const waitingDays = w === undefined || w === '' ? null : Number(w);
  if (waitingDays !== null && !(Number.isInteger(waitingDays) && waitingDays >= 1 && waitingDays <= BULK_ORDERS.WAITING_DAYS_MAX)) c.add(F.WAITING_DAYS, errorMessage(ERROR_CODES.FIELD_NOT_INT_RANGE, F.WAITING_DAYS, 1, BULK_ORDERS.WAITING_DAYS_MAX));
  // 2026-12-02 (user): the order's total units from / to (either may be left out)
  const units = (field: string): number | null => {
    const v = q[field];
    if (v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > BULK_ORDERS.UNITS_FILTER_MAX) {
      c.add(field, errorMessage(ERROR_CODES.FIELD_NOT_INT_RANGE, field, 0, BULK_ORDERS.UNITS_FILTER_MAX));
      return null;
    }
    return n;
  };
  const unitsMin = units(F.UNITS_MIN);
  const unitsMax = units(F.UNITS_MAX);
  if (unitsMin !== null && unitsMax !== null && unitsMin > unitsMax) c.add(F.UNITS_MAX, `${F.UNITS_MAX} must be at least ${F.UNITS_MIN}`);
  c.fail();
  return { types, statuses, payments, page, size, search, archived, waitingDays, unitsMin, unitsMax };
};

/** One page of orders of these types (newest first) + the total: 1 count + 1 page query, no lines. */
/** v2 1e: edits per order of a page (one GROUP BY). */
const editCounts = async (ids: string[]): Promise<Map<string, number>> => {
  if (!ids.length) return new Map();
  const rows = await AppDataSource.getRepository(BulkOrderEvent).createQueryBuilder('e').select('e.orderId', 'id').addSelect('COUNT(*)', 'n')
    .where('e.orderId IN (:...ids) AND e.action = :a', { ids, a: BULK_EVENT.EDITED }).groupBy('e.orderId').getRawMany<{ id: string; n: string }>();
  return new Map(rows.map((r) => [String(r.id), Number(r.n)]));
};
const pageOfOrders = async (types: BulkOrderType[], l: ListQuery, me: number | null = null, org: string | null = null) => {
  if (!types.length) return { items: [], meta: { total: 0, page: l.page, pageSize: l.size } };
  const qb = AppDataSource.getRepository(BulkOrder).createQueryBuilder('o').where('o.orderType IN (:...types)', { types });
  // v2 1g: a draft is seen by its creator only (our team never sees drafts: me = null)
  qb.andWhere(me === null ? 'o.status <> :draft' : '(o.status <> :draft OR o.createdBy = :me)', { draft: BULK_ORDER_STATUS.DRAFT, me });
  // 2026-11-24: an outside buyer: only its organisation's orders
  if (org) qb.andWhere('o.buyerOrgId = :org', { org });
  // v2 1g: the archive = closed orders not changed for BULK_ARCHIVE.DAYS
  const cutoff = new Date(Date.now() - BULK_ARCHIVE.DAYS * 86_400_000);
  qb.andWhere(l.archived ? '(o.status IN (:...closed) AND o.updatedAt < :cutoff)' : 'NOT (o.status IN (:...closed) AND o.updatedAt < :cutoff)', { closed: [...BULK_ARCHIVE.STATUSES], cutoff });
  // ready / active stand for their statuses; several = any of them
  const wanted = [...new Set(l.statuses.flatMap((x) => (x === BULK_LIST_READY ? [...BULK_PROCESSABLE_STATUSES] : x === BULK_LIST_ACTIVE ? [...BULK_ACTIVE_STATUSES] : [x])))];
  if (wanted.length) qb.andWhere('o.status IN (:...wanted)', { wanted });
  if (l.payments.length) qb.andWhere('o.paymentStatus IN (:...payments)', { payments: l.payments });
  if (l.waitingDays !== null) {
    qb.andWhere('o.status IN (:...waitReady) AND COALESCE(o.decidedAt, o.createdAt) < :waitCut', { waitReady: [...BULK_PROCESSABLE_STATUSES], waitCut: new Date(Date.now() - l.waitingDays * 86_400_000) });
  }
  if (l.unitsMin !== null) qb.andWhere('o.totalUnits >= :unitsMin', { unitsMin: l.unitsMin });
  if (l.unitsMax !== null) qb.andWhere('o.totalUnits <= :unitsMax', { unitsMax: l.unitsMax });
  if (l.search) {
    const like = `%${l.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    // v2 piece 2: any receiver's name / city too
    qb.andWhere(`(o.poNumber LIKE :like OR o.orderedBy LIKE :like OR o.receiverName LIKE :like OR o.city LIKE :like OR o.locationLabel LIKE :like
      OR o.id IN (SELECT r.order_id FROM ${TABLES.BULK_ORDER_RECEIVERS} r WHERE r.receiver_name LIKE :like OR r.city LIKE :like))`, { like });
  }
  const [found, total] = await qb.orderBy('o.createdAt', 'DESC').addOrderBy('o.id', 'DESC').skip((l.page - 1) * l.size).take(l.size).getManyAndCount();
  const [names, edits, verified] = await Promise.all([
    userNames(found.flatMap((o) => [o.createdBy, o.decidedBy ?? 0, o.paymentBy ?? 0, o.processedBy ?? 0])),
    editCounts(found.map((o) => String(o.id))),
    customersVerified(found.map((o) => o.institutionCustomerId)),
  ]);
  // 2026-12-16: orders with a sale order Uniware says CANCELLED (cancelled there, outside POST FG): the list's red badge
  const cancelled = await uniwareCancelledOrders(found.filter((o) => o.status === BULK_ORDER_STATUS.PROCESSING).map((o) => String(o.id)));
  return { items: found.map((o) => ({ ...orderOut(o, names, edits.get(String(o.id)) ?? 0, verified), uniwareCancelled: cancelled.has(String(o.id)) })), meta: { total, page: l.page, pageSize: l.size } };
};

/** Orders of the types the person may see (portal), newest first; filters type / status / search (PO number, ordered by, receiver, city). */
export const listBulkOrders = async (actor: BulkActor, q: Record<string, unknown>) => {
  const l = parseListQuery(q);
  const r = await needAnyBulk(actor);
  for (const t of l.types) needType(r, t, ACCESS_LEVEL.VIEWER);
  const types = l.types.length ? l.types : viewable(r);
  // v2 1c: the approval rules of the types I see, so the order form can say before Submit whether approval is needed
  const [found, settings, brands, headOffices] = await Promise.all([pageOfOrders(types, l, actor.id, r.org), AppDataSource.getRepository(BulkTypeSetting).find(), bulkBrands(), readHeadOffices()]);
  const approvalRules = Object.fromEntries(types.map((t) => [t, {
    overUnits: settings.find((s) => s.orderType === t)?.approvalOverUnits ?? null,
    modes: isMarketingLike(t) ? [...BULK_APPROVAL.MODES] : [],
  }]));
  return { ...found, items: found.items.map(hideFreeMoney), meta: { ...found.meta, approvalRules, brands, headOffices } };
};

/**
 * Marketing / Head office orders are free (user 2026-11-13 / v2 1b): the PORTAL API sends no amounts at all (MRP, unit
 * price, line / order totals = null; was hidden on the screen only, backlog M5.5, 2026-11-24). Our team's POST_FG API
 * (teamBulkOrders / teamBulkOrder) keeps them (the sale order is priced from them).
 */
const hideFreeMoney = <T extends { type: string; totalMrp: number | null; totalValue: number | null }>(o: T): T => {
  if (!isMarketingLike(o.type)) return o;
  const out: T = { ...o, totalMrp: null, totalValue: null };
  const lines = (o as unknown as { lines?: Record<string, unknown>[] }).lines;
  if (lines) (out as unknown as { lines: Record<string, unknown>[] }).lines = lines.map((l) => ({ ...l, mrp: null, unitPrice: null, lineTotal: null }));
  return out;
};

/** Orders (of these ids) with a live sale order that Uniware says CANCELLED (po_uniware_state: same code). One read. */
const uniwareCancelledOrders = async (orderIds: string[]): Promise<Set<string>> => {
  if (!orderIds.length) return new Set();
  const marks = orderIds.map(() => '?').join(', ');
  const rows = await AppDataSource.query<{ order_id: string | number }[]>(
    `SELECT DISTINCT r.order_id FROM ${TABLES.BULK_ORDER_RECEIVERS} r JOIN ${TABLES.PO_UNIWARE_STATE} s ON s.po_uid = r.po_uid AND s.so_code = r.sale_order_code
      WHERE s.so_status = 'CANCELLED' AND r.receiver_status <> ? AND r.order_id IN (${marks})
     UNION SELECT DISTINCT o.id FROM ${TABLES.BULK_ORDERS} o JOIN ${TABLES.PO_UNIWARE_STATE} s ON s.po_uid = o.po_uid AND s.so_code = o.sale_order_code
      WHERE s.so_status = 'CANCELLED' AND o.id IN (${marks})`,
    [BULK_ORDER_STATUS.CANCELLED, ...orderIds, ...orderIds],
  );
  return new Set(rows.map((r) => String(r.order_id)));
};

/** Per receiver code: Uniware says CANCELLED (po_uniware_state), and the cancel / re-punch record of its upload. */
const receiverSoStates = async (receivers: BulkOrderReceiver[], o: BulkOrder) => {
  const pairs = receivers.map((r) => ({ poUid: r.poUid ?? o.poUid, code: r.saleOrderCode, uploadId: r.uploadId ?? o.uploadId }));
  const withCode = pairs.filter((p) => p.poUid && p.code);
  const cancelled = withCode.length
    ? await AppDataSource.query<{ po_uid: string | number; so_code: string }[]>(
        `SELECT po_uid, so_code FROM ${TABLES.PO_UNIWARE_STATE} WHERE so_status = 'CANCELLED' AND po_uid IN (${withCode.map(() => '?').join(', ')})`,
        withCode.map((p) => p.poUid),
      )
    : [];
  const records = await soRecordsOf([...new Set(pairs.map((p) => p.uploadId).filter((x): x is string => !!x).map(String))]);
  return pairs.map((p) => ({
    uploadId: p.uploadId ? String(p.uploadId) : null,
    uniwareCancelled: !!p.code && cancelled.some((c) => String(c.po_uid) === String(p.poUid) && c.so_code === p.code),
    soAction: p.uploadId ? records.get(String(p.uploadId)) ?? null : null,
  }));
};

/** One order with lines + timeline (no access check: the callers check). */
export const orderFull = async (o: BulkOrder) => {
  const id = String(o.id);
  const [lines, events, docs, receivers] = await Promise.all([
    AppDataSource.getRepository(BulkOrderLine).find({ where: { orderId: id }, order: { lineNo: 'ASC' } }),
    AppDataSource.getRepository(BulkOrderEvent).find({ where: { orderId: id }, order: { id: 'ASC' } }),
    AppDataSource.getRepository(BulkOrderDocument).find({ where: { orderId: id }, order: { id: 'DESC' } }),
    AppDataSource.getRepository(BulkOrderReceiver).find({ where: { orderId: id }, order: { receiverNo: 'ASC' } }),
  ]);
  const names = await userNames([o.createdBy, o.decidedBy ?? 0, o.paymentBy ?? 0, o.processedBy ?? 0, ...events.map((e) => e.byUserId), ...docs.map((d) => d.uploadedBy)]);
  const so = await receiverSoStates(receivers, o);
  return {
    ...orderOut(o, names, events.filter((e) => e.action === BULK_EVENT.EDITED).length, await customersVerified([o.institutionCustomerId])),
    // v2 piece 3: when the requester may remind our team (null = not waiting to be placed)
    remindAt: remindAvailableAt(o.status, o.createdAt, o.decidedAt, [...events].reverse().find((e) => e.action === BULK_EVENT.REMINDED)?.createdAt ?? null),
    // newest first; replaced ones kept (replacedAt set)
    documents: docs.map((d) => ({
      id: String(d.id), kind: d.kind, fileName: d.fileName, contentType: d.contentType, sizeBytes: d.sizeBytes,
      by: { id: d.uploadedBy, name: names.get(d.uploadedBy) ?? null }, at: d.createdAt, replacedAt: d.replacedAt,
    })),
    events: events.map((e) => ({ action: e.action, by: { id: e.byUserId, name: names.get(e.byUserId) ?? null }, at: e.createdAt, note: e.note, changes: e.changes })),
    // v2 piece 2: every receiver (1 on most orders) with its units; its sale order + tracking once processed (piece 2b)
    // 2026-12-16: a sale order Uniware says CANCELLED (the team picks Re-punch or Cancel in POST FG)
    uniwareCancelled: so.some((x) => x.uniwareCancelled && x.soAction?.action !== SO_ACTION.CANCEL),
    receivers: receivers.map((r, i) => ({
      receiverNo: r.receiverNo, receiverName: r.receiverName, receiverPhone: r.receiverPhone,
      // cancel / re-punch (2026-12-16): its upload (the actions work on it), Uniware CANCELLED, the newest record
      uploadId: so[i].uploadId, uniwareCancelled: so[i].uniwareCancelled, soAction: so[i].soAction,
      location: { id: r.locationId ? String(r.locationId) : null, label: r.locationLabel, address: { line: r.addressLine, city: r.city, state: r.state, pincode: r.pincode } },
      totalUnits: r.totalUnits, status: r.receiverStatus, saleOrderCode: r.saleOrderCode,
      // 2026-12-04: the warehouse its sale order ships from (each receiver its own); null until processed
      facilityCode: r.facilityCode,
      tracking: r.awb || r.dispatchedAt || r.courierStatus ? {
        awb: r.awb, courier: r.courier, courierStatus: r.courierStatus, link: r.trackingLink, dispatchedAt: r.dispatchedAt,
        deliveredAt: r.deliveredAt, invoiceCode: r.invoiceCode, checkedAt: r.trackingCheckedAt,
      } : null,
    })),
    lines: lines.map((l) => ({
      lineNo: l.lineNo, receiverNo: l.receiverNo, pepCode: l.pepCode, name: l.productName, mrp: l.mrp, qty: l.qty, discountPct: l.discountPct,
      unitPrice: l.unitPrice, lineTotal: l.lineTotal, requestedQty: l.requestedQty, requestedDiscountPct: l.requestedDiscountPct,
    })),
  };
};

/** One order with its lines (portal); 404 when missing or of a type the person may not see. */
export const getBulkOrder = async (actor: BulkActor, id: string) => {
  if (!isId(id)) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, String(id));
  const o = await AppDataSource.getRepository(BulkOrder).findOneBy({ id });
  const r = await needAnyBulk(actor);
  if (!o || !allows(r.types[o.orderType as BulkOrderType] ?? ACCESS_LEVEL.NONE, ACCESS_LEVEL.VIEWER) || !inOrg(r, o.buyerOrgId)) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, id);
  if (o.status === BULK_ORDER_STATUS.DRAFT && o.createdBy !== actor.id) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, id);
  return hideFreeMoney(await orderFull(o));
};

// ---- our team: PO Processing & Review > Bulk Orders (step 3a, read only; the route checks PO review access) ----------

/** Every type's orders for our team + per type how many approved ones wait (the tab's count): 1 extra GROUP BY. */
export const teamBulkOrders = async (q: Record<string, unknown>) => {
  const l = parseListQuery(q);
  // per type: approved orders waiting to be processed + proofs of payment waiting to be checked (open orders); 1 GROUP BY
  const [found, counts] = await Promise.all([
    pageOfOrders(l.types.length ? l.types : BULK_ORDER_TYPES, l, null),
    AppDataSource.getRepository(BulkOrder).createQueryBuilder('o').select('o.orderType', 'type')
      .addSelect('SUM(o.status IN (:...ready))', 'n').addSelect('SUM(o.paymentStatus = :p AND o.status NOT IN (:...closed))', 'pay')
      .where('(o.status IN (:...ready) OR o.paymentStatus = :p)', { ready: [...BULK_PROCESSABLE_STATUSES], p: BULK_PAYMENT_STATUS.PAYMENT_SUBMITTED, closed: [BULK_ORDER_STATUS.REJECTED, BULK_ORDER_STATUS.CANCELLED] })
      .groupBy('o.orderType').getRawMany<{ type: string; n: string | null; pay: string | null }>(),
  ]);
  const per = (k: 'n' | 'pay') => Object.fromEntries(BULK_ORDER_TYPES.map((t) => [t, Number(counts.find((c) => c.type === t)?.[k] ?? 0)])) as Record<BulkOrderType, number>;
  return { items: found.items, meta: { ...found.meta, waiting: per('n'), paymentsToVerify: per('pay') } };
};

/** The live sale orders of an order (one, or one per receiver since 2026-12-03): upload ids, receiver no. (null = whole order). */
export const bulkSaleUploads = async (o: Pick<BulkOrder, 'id' | 'uploadId'>): Promise<{ uploadId: string; receiverNo: number | null }[]> => {
  const recs = await AppDataSource.getRepository(BulkOrderReceiver).find({ select: { receiverNo: true, uploadId: true }, where: { orderId: String(o.id) }, order: { receiverNo: 'ASC' } });
  const ids = [...new Set(recs.map((r) => r.uploadId).filter((x): x is string => !!x).map(String))];
  if (ids.length > 1) return ids.map((u) => ({ uploadId: u, receiverNo: recs.find((r) => String(r.uploadId) === u)!.receiverNo }));
  const one = ids[0] ?? (o.uploadId ? String(o.uploadId) : null);
  return one ? [{ uploadId: one, receiverNo: null }] : [];
};

/**
 * Where each sale order of the order stands in Uniware (2026-12-03, user: "create the sale order from Bulk Orders"):
 * the latest Create in Uniware request (queued / creating / created / exists / failed + Uniware's words) and whether the
 * upload is marked uploaded (by the create, or by hand after the CSV). 2 queries.
 */
const uniwareStates = async (o: BulkOrder) => {
  const sales = await bulkSaleUploads(o);
  const ids = sales.map((s) => s.uploadId);
  const [creates, ups] = ids.length ? await Promise.all([
    AppDataSource.getRepository(UniwareCreate).find({ select: ['id', 'uploadId', 'status', 'error', 'finishedAt'], where: { uploadId: In(ids) }, order: { id: 'DESC' } }),
    AppDataSource.getRepository(PoUpload).find({ select: ['id', 'externalId', 'uniwareUploadedAt'], where: { id: In(ids) } }),
  ]) : [[], []];
  return {
    createEnabled: env.uniwareCreate.enabled && (await getSoSettings()).createEnabled,
    items: sales.map((s) => {
      const c = creates.find((x) => String(x.uploadId) === s.uploadId) ?? null;
      const u = ups.find((x) => String(x.id) === s.uploadId);
      return {
        uploadId: s.uploadId, receiverNo: s.receiverNo, poNumber: u?.externalId ?? null, uploadedAt: u?.uniwareUploadedAt ?? null,
        create: c ? { status: c.status, error: c.error, finishedAt: c.finishedAt } : null,
      };
    }),
  };
};

/** One order for our team (any type) + its sale orders' Uniware state; 404 when missing. */
export const teamBulkOrder = async (id: string) => {
  const o = isId(id) ? await AppDataSource.getRepository(BulkOrder).findOneBy({ id }) : null;
  if (!o) throw appError(ERROR_CODES.BULK_ORDER_NOT_FOUND, String(id));
  const [full, uniware] = await Promise.all([orderFull(o), uniwareStates(o)]);
  return { ...full, uniware };
};
