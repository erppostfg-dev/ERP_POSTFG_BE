import {
  REPUNCH_CHANNEL_ROUTES,
  REPUNCH_CREATED_KEYS,
  REPUNCH_DEFAULT_SHIPPING_METHOD,
  REPUNCH_IN_FLIGHT_STATUSES,
  REPUNCH_MAX_SUFFIX,
  REPUNCH_NOT_DELIVERED_MARKERS,
  REPUNCH_STATUS_FIELDS,
  REPUNCH_TARGETS,
  REPUNCH_UC,
  type RepunchTarget,
} from '../../constants/d2c-repunch';

/*
 * D2C Repunching business rules (2026-12-17): a faithful TypeScript port of Abhiraj's repunch_rules.py (itself a port of
 * repunch_appscript.js v5.2). PURE FUNCTIONS ONLY: no network, no database, no clock except what is passed in, so every
 * rule is tested directly (test/flows/d2c-repunch-rules.test.ts = his test_rules.py + test_dates.py). Where a rule looks
 * odd it is deliberate: the comments say which production incident it guards against.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isEmpty = (v: unknown) => v === null || v === undefined || v === '';
/** Python truthiness for the values Uniware sends (null / '' / 0 / false / [] are "nothing"). */
const truthy = (v: unknown) => !(v === null || v === undefined || v === '' || v === 0 || v === false || (Array.isArray(v) && v.length === 0));
/** A value as text: strings as they are, numbers / booleans printed, objects as JSON, nothing as ''. */
const text = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return v.toString();
  return JSON.stringify(v) ?? '';
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const first = (...vals: unknown[]) => vals.find(truthy);

// ── In flight ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** A previous repunch still moving (only used when REPUNCH_IN_FLIGHT_DAYS > 0; off by decision). */
export const isInFlight = (status: unknown): boolean => REPUNCH_IN_FLIGHT_STATUSES.includes(text(status).trim().toLowerCase());

// ── The two meanings of 403 ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * True when a 403 is the firewall, not Uniware. A Uniware 403 is JSON = "wrong Facility header, try another"; a firewall
 * 403 is an HTML page = "stop, you are blocked". Blind-retrying the second caused a block cascade.
 */
export const isSecurityBlock = (body: unknown): boolean => {
  if (!truthy(body)) return false;
  const b = text(body).slice(0, 600);
  return REPUNCH_UC.WAF_MARKERS.some((m) => b.includes(m));
};

// ── Channel routing ─────────────────────────────────────────────────────────────────────────────────────────────────

export const normalizeChannel = (v: unknown): string => text(v).trim().toUpperCase();

/**
 * Source channel -> its D2C target, or null. Deliberately does NOT guess (the old `startsWith("HYP") ? HYPHEN :
 * MCAFFEINE` sent a DND order into the wrong brand). Already on a target = same-channel repunch (starts at _1).
 */
export const resolveTargetChannel = (current: unknown): RepunchTarget | null => {
  const ch = normalizeChannel(current);
  if (!ch) return null;
  for (const route of REPUNCH_CHANNEL_ROUTES) {
    if (normalizeChannel(route.target) === ch) return route.target;
    if (route.sources.some((s) => normalizeChannel(s) === ch)) return route.target;
  }
  return null;
};

export const knownChannelsList = (): string => REPUNCH_CHANNEL_ROUTES.map((r) => `${r.target} <- ${r.sources.join(', ')}`).join('  |  ');

// ── Delivered ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** True only if this status means "reached the customer": every not-delivered marker is checked first. */
export const isDeliveredStatus = (raw: unknown): boolean => {
  if (raw === null || raw === undefined) return false;
  const s = text(raw).toUpperCase().replace(/[\s\-/]+/g, '_');
  if (!s) return false;
  if (REPUNCH_NOT_DELIVERED_MARKERS.some((m) => s.includes(m))) return false;
  return s.includes('DELIVER');
};

export interface DeliveredEvidence { field: string; value: string }

/**
 * Evidence an order reached the customer, or null. Names the field (e.g. "item[0].package[0].courierStatus") so a skip
 * is auditable. Only REPUNCH_STATUS_FIELDS are read.
 */
export const deliveredEvidence = (dto: unknown): DeliveredEvidence | null => {
  if (!isObj(dto)) return null;
  const scan = (obj: unknown, label: string): DeliveredEvidence | null => {
    if (!isObj(obj)) return null;
    for (const key of REPUNCH_STATUS_FIELDS) {
      const val = obj[key];
      if (val === null || val === undefined || typeof val === 'object') continue;
      if (isDeliveredStatus(val)) return { field: `${label}.${key}`, value: text(val) };
    }
    return null;
  };
  const top = scan(dto, 'order');
  if (top) return top;

  const pkgs: [unknown, string][] = [];
  list(first(dto.shippingPackages, dto.shippingPackageDetails)).forEach((p, i) => pkgs.push([p, `package[${i}]`]));
  list(first(dto.saleOrderItems, dto.items, dto.orderItems)).forEach((it, i) => {
    if (!isObj(it)) return;
    list(first(it.shippingPackageDetails, it.shippingPackages)).forEach((p, n) => pkgs.push([p, `item[${i}].package[${n}]`]));
  });
  for (const [obj, label] of pkgs) {
    const hit = scan(obj, label);
    if (hit) return hit;
  }
  for (const [i, it] of list(dto.saleOrderItems).entries()) {
    const hit = scan(it, `item[${i}]`);
    if (hit) return hit;
  }
  return null;
};

// ── Dates ───────────────────────────────────────────────────────────────────────────────────────────────────────────

export const extractCreatedDate = (obj: unknown): unknown => {
  if (!isObj(obj)) return null;
  for (const k of REPUNCH_CREATED_KEYS) if (truthy(obj[k])) return obj[k];
  for (const [k, v] of Object.entries(obj)) {
    const kl = k.toLowerCase();
    if ((kl.includes('creat') || (kl.includes('date') && !kl.includes('updat'))) && truthy(v) && typeof v !== 'object' && typeof v !== 'boolean') return v;
  }
  return null;
};

const ISO = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:(T| )(\d{1,2}):(\d{1,2}):(\d{1,2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** -> epoch milliseconds, or null. A date / time without a zone is read as UTC (as his port). */
export const parseTimestamp = (val: unknown): number | null => {
  if (!truthy(val)) return null;
  // A DATETIME from our own DB (driver timezone 'Z'): its UTC fields ARE the stored wall clock, same as the text form.
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.getTime();
  if (typeof val === 'number') {
    if (val > 1e15) return null;
    return Math.trunc(val > 1e12 ? val : val * 1000);
  }
  const m = ISO.exec(text(val).trim());
  if (!m) return null;
  const [, y, mo, d, sep, h, mi, s, frac, zone] = m;
  if (sep === ' ' && zone) return null; // "YYYY-MM-DD HH:MM:SS" has no zone form
  const ms = frac ? Number(frac.padEnd(6, '0').slice(0, 3)) : 0;
  const base = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0), ms);
  const check = new Date(base);
  if (check.getUTCMonth() !== Number(mo) - 1 || check.getUTCDate() !== Number(d)) return null;
  if (Number(h ?? 0) > 23 || Number(mi ?? 0) > 59 || Number(s ?? 0) > 59) return null;
  if (!zone || zone === 'Z') return base;
  const z = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
  if (!z) return null;
  const offset = (Number(z[2]) * 60 + Number(z[3])) * 60_000 * (z[1] === '+' ? 1 : -1);
  return base - offset;
};

/**
 * A date typed or pasted by a person -> epoch ms at the START of that day (UTC midnight), or null. Start of day on
 * purpose: "my list is from the 15th" means a repunch made at 09:00 that morning counts as newer. Day first when the
 * year is last (an Indian ops sheet: 05-11-2026 = 5 Nov). Never guesses: null is an error for the caller, never "no date".
 */
export const parseCutoff = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return parseTimestamp(value);
  let s = text(value).trim();
  if (!s) return null;
  s = s.split('T')[0].split(' ')[0];
  for (const sep of ['-', '/', '.']) {
    if (!s.includes(sep)) continue;
    const parts = s.split(sep);
    if (parts.length !== 3 || !parts.every((p) => /^\d+$/.test(p))) continue;
    const [a, b, c] = parts.map(Number);
    let y: number, mo: number, d: number;
    if (parts[0].length === 4) [y, mo, d] = [a, b, c];
    else if (parts[2].length === 4) [d, mo, y] = [a, b, c];
    else continue;
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100)) continue;
    const t = Date.UTC(y, mo - 1, d);
    const back = new Date(t);
    if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) continue; // 31-02 etc.
    return t;
  }
  return null;
};

export interface NewerOrder { code: string; channel: string; created: string; createdMs: number }

/**
 * The newest D2C order created strictly after cutoffMs, or null. Only D2C orders count: a later non-D2C order under the
 * same display code is the customer ordering again, not a repunch. Undated orders never block.
 */
export const newerD2cThan = (elements: unknown, cutoffMs: number | null, d2cChannels: readonly string[] = REPUNCH_TARGETS): NewerOrder | null => {
  if (!Array.isArray(elements) || elements.length === 0 || !cutoffMs) return null;
  const targets = new Set(d2cChannels.map(normalizeChannel));
  let best: NewerOrder | null = null;
  for (const el of elements) {
    if (!isObj(el)) continue;
    const ch = first(el.channel, el.channelCode, el.channelName);
    if (!targets.has(normalizeChannel(ch))) continue;
    const created = extractCreatedDate(el);
    const ms = created ? parseTimestamp(created) : null;
    if (ms === null || ms <= cutoffMs) continue;
    if (!best || ms > best.createdMs) best = { code: text(first(el.code, el.saleOrderCode)), channel: text(ch), created: text(created), createdMs: ms };
  }
  return best;
};

// ── Sale order code ─────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The display code NEVER changes; only the sale order code takes a suffix. Cross-channel: the base first. Same-channel:
 * the base is taken, start at _1. null when base, _1 and _2 all exist (the caller skips: SKIPPED_MAX_SUFFIX).
 */
export const pickSoCode = (displayOrderCode: string, sameChannel: boolean, existingCodes: readonly string[] = []): string | null => {
  const existing = new Set(existingCodes);
  if (!sameChannel && !existing.has(displayOrderCode)) return displayOrderCode;
  for (let n = 1; n <= REPUNCH_MAX_SUFFIX; n++) {
    const c = `${displayOrderCode}_${n}`;
    if (!existing.has(c)) return c;
  }
  return null;
};

export const suffixOf = (saleOrderCode: string, displayOrderCode: string): number | null => {
  if (saleOrderCode.endsWith('_1')) return 1;
  if (saleOrderCode.endsWith('_2')) return 2;
  return saleOrderCode === displayOrderCode ? 0 : null;
};

// ── Uniware errors ──────────────────────────────────────────────────────────────────────────────────────────────────

const parseJson = (s: unknown): unknown => {
  try { return JSON.parse(text(s)); } catch { return undefined; }
};

/** Uniware's {"successful":false,"errors":[...]} -> one readable line (raw JSON cut at N chars lost the useful part). */
export const formatUcErrors = (body: unknown): string => {
  if (!truthy(body)) return 'empty response';
  const data = parseJson(body);
  if (!isObj(data)) return text(body).slice(0, 300);
  const errs = list(data.errors);
  if (errs.length === 0) return text(first(data.message)) || text(body).slice(0, 300);
  return errs.map((e) => {
    const o = isObj(e) ? e : {};
    const bits: string[] = [];
    if (o.code !== null && o.code !== undefined) bits.push(`[code ${text(o.code)}]`);
    if (truthy(o.fieldName)) bits.push(`field=${text(o.fieldName)}`);
    if (truthy(o.description)) bits.push(text(o.description));
    if (truthy(o.message) && o.message !== o.description) bits.push(text(o.message));
    return bits.join(' ');
  }).join(' ; ').slice(0, 600);
};

/** The field Uniware rejected; the body is JSON so the quotes may arrive escaped (\"referenceId\"). */
export const unrecognizedField = (body: unknown): string | null => /Unrecognized field \\?"([^"\\]+)\\?"/.exec(text(body))?.[1] ?? null;

export const unrecognizedClass = (body: unknown): string | null => {
  const m = /\(Class ([\w.$]+)\)/.exec(text(body));
  return m ? m[1].split('.').pop() ?? null : null;
};

export interface MissingField { container: string; index: number; field: string }

/** "saleOrder.saleOrderItems[0].shippingMethodCode can not be empty -- MISSING_REQUIRED_PARAMETERS" -> its parts. */
export const missingRequiredField = (body: unknown): MissingField | null => {
  const t = text(body);
  if (!t.includes(REPUNCH_UC.MISSING_REQUIRED)) return null;
  let path = /"fieldName"\s*:\s*"([^"]+)"/.exec(t)?.[1] ?? /([\w.[\]]+) can\s*not be empty/.exec(t)?.[1] ?? null;
  if (!path) return null;
  path = path.replace(/^saleOrder\./, '');
  const mi = /^(\w+)\[(\d+)\]\.(\w+)$/.exec(path);
  if (mi) return { container: mi[1], index: Number(mi[2]), field: mi[3] };
  if (/^\w+$/.test(path)) return { container: 'saleOrder', index: -1, field: path };
  return null;
};

export const isDuplicateSaleOrder = (body: unknown): boolean => REPUNCH_UC.DUPLICATE.some((m) => text(body).includes(m));

/**
 * The body of a FAILED create, or null if it truly succeeded. Judge from the BODY: a duplicate comes back as HTTP 200 +
 * successful:false (deciding from the status line missed duplicates, so the _1 -> _2 escalation never fired).
 */
export const createFailureBody = (status: number, body: string): string | null => {
  if (status !== 200) return body;
  const data = parseJson(body);
  return isObj(data) && truthy(data.successful) ? null : body;
};

export const stripFieldDeep = (obj: unknown, field: string): void => {
  if (Array.isArray(obj)) { obj.forEach((x) => stripFieldDeep(x, field)); return; }
  if (!isObj(obj)) return;
  delete obj[field];
  Object.values(obj).forEach((v) => stripFieldDeep(v, field));
};

// ── Create payload ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface RepunchTags {
  /** The repunch REASON -> giftMessage. */
  giftMessage?: string | null;
  /** The requester EMAIL -> voucherCode. (Named after what they become: these once shipped inverted.) */
  voucherCode?: string | null;
}

/**
 * The saleOrder/create body from the source order (a saleorder/get DTO). No facility anywhere: Uniware allots it.
 * `now` = displayOrderDateTime (passed in so the function stays pure).
 */
export const buildCreatePayload = (order: Obj, newDisplayCode: string, soCode: string, target: string, tags: RepunchTags = {}, now: Date = new Date()): { saleOrder: Obj } => {
  const srcAddrs = list(order.addresses).filter(isObj);
  // Uniware's address object refuses "referenceId" (verbatim rejection); each entry carries `id`, billing / shipping
  // point at it.
  const addrIds = srcAddrs.map((a, i) => text(first(a.id, a.referenceId) ?? `addr${i + 1}`));
  const addresses = srcAddrs.map((a, i) => ({
    id: addrIds[i],
    name: text(first(a.name)),
    addressLine1: text(first(a.addressLine1)),
    addressLine2: text(first(a.addressLine2)),
    city: text(first(a.city)),
    state: text(first(a.state)),
    pincode: text(first(a.pincode, a.postalCode)),
    country: text(first(a.country) ?? 'IN'),
    phone: text(first(a.phone, a.mobile)),
    email: text(first(a.email)),
  }));
  let billingId = '';
  let shippingId = '';
  srcAddrs.forEach((a, i) => {
    const t = text(first(a.addressType, a.type)).toUpperCase();
    if (t === 'BILLING' && !billingId) billingId = addrIds[i];
    if (t === 'SHIPPING' && !shippingId) shippingId = addrIds[i];
  });
  if (!billingId && addrIds.length) billingId = addrIds[0];
  if (!shippingId && addrIds.length) shippingId = addrIds.length > 1 ? addrIds[1] : addrIds[0];

  // shippingMethodCode is REQUIRED (code 1001): copied from the source order, STD only as a last resort.
  const items = list(order.saleOrderItems).filter(isObj).map((item) => {
    const it: Obj = {
      code: text(first(item.code)),
      itemSku: text(first(item.itemSku)),
      channelProductId: text(first(item.channelProductId, item.itemSku)),
      totalPrice: first(item.totalPrice) ?? 0,
      sellingPrice: first(item.sellingPrice, item.totalPrice) ?? 0,
      shippingCharges: first(item.shippingCharges) ?? 0,
      discount: first(item.discount) ?? 0,
      prepaidAmount: first(item.prepaidAmount) ?? 0,
      cashOnDeliveryCharges: first(item.cashOnDeliveryCharges) ?? 0,
      giftWrap: first(item.giftWrap) ?? false,
      shippingMethodCode: first(item.shippingMethodCode, item.shippingMethod, order.shippingMethodCode, order.shippingMethod) ?? REPUNCH_DEFAULT_SHIPPING_METHOD,
    };
    if (tags.giftMessage) it.giftMessage = tags.giftMessage;
    if (tags.voucherCode) it.voucherCode = tags.voucherCode;
    return it;
  });

  // The saleorder/get DTO calls it `cod`, not `cashOnDelivery`: reading only the latter sent every COD order as prepaid.
  const cod = order.cashOnDelivery === null || order.cashOnDelivery === undefined ? (first(order.cod) ?? false) : order.cashOnDelivery;

  const saleOrder: Obj = {
    code: soCode,
    displayOrderCode: newDisplayCode,
    displayOrderDateTime: `${now.toISOString().slice(0, 19)}.000Z`,
    channel: target,
    cashOnDelivery: cod,
    currencyCode: first(order.currencyCode) ?? 'INR',
    notificationEmail: text(first(order.notificationEmail, order.email)),
    notificationMobile: text(first(order.notificationMobile, order.phone)),
    customerCode: text(first(order.customerCode)),
    // Same as the Apps Script (customerName from customerCode): a behaviour-parity port.
    customerName: text(first(order.customerCode)),
    addresses,
    billingAddress: { referenceId: billingId },
    shippingAddress: { referenceId: shippingId },
    saleOrderItems: items,
    priority: first(order.priority) ?? 0,
  };
  if (truthy(order.additionalInfo)) saleOrder.additionalInfo = order.additionalInfo;
  for (const k of ['customerGSTIN', 'fulfillmentTat', 'paymentInstrument', 'verificationRequired']) {
    if (!isEmpty(order[k])) saleOrder[k] = order[k];
  }
  if (truthy(order.thirdPartyShipping)) saleOrder.thirdPartyShipping = true;
  const cfv = list(order.customFieldValues).filter(isObj).filter((cf) => truthy(cf.name) && truthy(cf.value));
  if (cfv.length) saleOrder.customFieldValues = cfv.map((cf) => ({ name: cf.name, value: cf.value }));
  return { saleOrder };
};

/**
 * Fill a field Uniware says is empty, from the SOURCE order (itself a valid order). Fixes every element of a list in one
 * round. -> what was filled, or '' when the source has nothing.
 */
export const healMissingField = (payload: { saleOrder?: Obj } | null, src: Obj, miss: MissingField | null): string => {
  if (!payload?.saleOrder || !miss?.field) return '';
  const so = payload.saleOrder;
  const { container, field } = miss;
  if (container === 'saleOrderItems' || container === 'addresses') {
    const target = list(so[container]).filter(isObj);
    const srcList = list(src[container]);
    let filled = 0;
    target.forEach((entry, i) => {
      if (!isEmpty(entry[field])) return;
      const s = srcList[i];
      let val: unknown = isObj(s) ? s[field] : undefined;
      if (isEmpty(val)) val = src[field];
      if (isEmpty(val) && field === 'shippingMethodCode') val = REPUNCH_DEFAULT_SHIPPING_METHOD;
      if (!isEmpty(val)) { entry[field] = val; filled++; }
    });
    return filled ? `${container}[*].${field} on ${filled} entr${filled === 1 ? 'y' : 'ies'}` : '';
  }
  const val = src[field];
  if (isEmpty(val)) return '';
  so[field] = val;
  return `saleOrder.${field}`;
};
