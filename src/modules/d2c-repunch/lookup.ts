import { AppDataSource } from '../../config/data-source';
import { REPUNCH_LOOKUP, REPUNCH_TARGETS, TABLES } from '../../constants';
import { extractCreatedDate, parseTimestamp } from './rules';
import type { RepunchUc } from './uc-client';

/*
 * D2C Repunching bulk order lookup (2026-12-17, port of his order_details.py + POST /api/details): the Order_details
 * sheet's fields for many display codes at once.
 * COPY FIRST: every code is answered from our night copy (d2c_repunch_orders + _tracking, two queries per chunk, no
 * Uniware call). Uniware is asked only
 *   - fill:  codes the copy does not have at all -> ONE search each (shallow: code, channel, status, created);
 *   - live:  the person asked for phone / customer name / address -> search + get each (deep, the get cycles facilities).
 * Both are capped (REPUNCH_LOOKUP.FILL_MAX / LIVE_MAX) so one request stays inside the request time limit; over the cap =
 * copy data only + a note. Live wins where it has a value, the copy fills the rest.
 */

type Obj = Record<string, unknown>;
type Row = Record<string, unknown>;

export const LOOKUP_FIELDS = [
  'order_code', 'is_repunched', 'latest_so_code', 'channel', 'order_time', 'phone_number', 'customer_name',
  'shipping_address_name', 'shipping_address', 'status',
] as const;
export type LookupField = (typeof LOOKUP_FIELDS)[number];
export type LookupRecord = Record<LookupField, string>;
/** Fields the warehouse does not hold: only a live fetch fills them. */
export const LIVE_ONLY: readonly LookupField[] = ['phone_number', 'customer_name', 'shipping_address', 'shipping_address_name'];

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ');
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : '';
};
const firstStr = (...v: unknown[]): string => v.map(str).find(Boolean) ?? '';
const blank = (code: string): LookupRecord => Object.fromEntries(LOOKUP_FIELDS.map((f) => [f, f === 'order_code' ? code : ''])) as LookupRecord;
const isD2c = (ch: unknown) => REPUNCH_TARGETS.includes(str(ch).toUpperCase() as (typeof REPUNCH_TARGETS)[number]);
const when = (v: unknown): string => {
  const ms = parseTimestamp(v);
  return ms === null ? str(v) : new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
};

/** The copy's answer for each code (same order as given) + the codes it has nothing for. */
export const fromCopy = async (codes: string[]): Promise<{ records: Map<string, LookupRecord>; missing: string[] }> => {
  const orders = new Map<string, Row[]>();
  const ships = new Map<string, Row[]>();
  for (let i = 0; i < codes.length; i += REPUNCH_LOOKUP.CHUNK) {
    const part = codes.slice(i, i + REPUNCH_LOOKUP.CHUNK);
    const marks = part.map(() => '?').join(',');
    const [o, t] = await Promise.all([
      AppDataSource.query<Row[]>(`SELECT display_order_code, sale_order_code, channel, created_at, so_status, city, state FROM ${TABLES.D2C_REPUNCH_ORDERS} WHERE display_order_code IN (${marks})`, part),
      AppDataSource.query<Row[]>(`SELECT display_order_code, order_date, so_status, city, state FROM ${TABLES.D2C_REPUNCH_TRACKING} WHERE display_order_code IN (${marks})`, part),
    ]);
    for (const r of o) orders.set(str(r.display_order_code), [...(orders.get(str(r.display_order_code)) ?? []), r]);
    for (const r of t) ships.set(str(r.display_order_code), [...(ships.get(str(r.display_order_code)) ?? []), r]);
  }
  const records = new Map<string, LookupRecord>();
  const missing: string[] = [];
  for (const code of codes) {
    const rec = blank(code);
    const os = orders.get(code) ?? [];
    const ss = ships.get(code) ?? [];
    if (!os.length && !ss.length) missing.push(code);
    else {
      // A D2C row IS the repunch (no flag anywhere in the data).
      rec.is_repunched = os.some((r) => isD2c(r.channel)) ? 'YES' : 'NO';
      const newest = os.reduce<Row | null>((b, r) => (!b || str(r.created_at) > str(b.created_at) ? r : b), null);
      if (newest) {
        rec.latest_so_code = str(newest.sale_order_code);
        rec.channel = str(newest.channel);
        rec.order_time = when(newest.created_at);
        rec.status = str(newest.so_status);
      }
      const ship = ss.reduce<Row | null>((b, r) => (!b || str(r.order_date) > str(b.order_date) ? r : b), null);
      const place = ship ?? newest;
      // Only city + state are in the warehouse; the street comes with a live fetch.
      if (place) rec.shipping_address = [str(place.city), str(place.state)].filter(Boolean).join(', ');
      if (!rec.status && ship) rec.status = str(ship.so_status);
    }
    records.set(code, rec);
  }
  return { records, missing };
};

/** Newest version first: more suffixes = a later repunch. */
const newestFirst = (els: Obj[]) =>
  [...els].sort((a, b) => {
    const ca = firstStr(a.code, a.saleOrderCode);
    const cb = firstStr(b.code, b.saleOrderCode);
    return cb.split('_').length - ca.split('_').length || cb.localeCompare(ca);
  });

/** The delivery address of a saleorder/get DTO: the SHIPPING entry, else the one items / packages point at, else 2nd / 1st. */
export const shippingAddressOf = (dto: Obj): Obj | null => {
  const addrs = (Array.isArray(dto.addresses) ? dto.addresses : []).filter(isObj);
  if (!addrs.length) return null;
  const typed = addrs.find((a) => firstStr(a.addressType, a.type).toUpperCase() === 'SHIPPING');
  if (typed) return typed;
  const ref = firstStr(
    ...(Array.isArray(dto.saleOrderItems) ? dto.saleOrderItems.filter(isObj).map((i) => i.shippingAddressId) : []),
    isObj(dto.shippingAddress) ? dto.shippingAddress.referenceId : '',
  );
  const byRef = ref ? addrs.find((a) => firstStr(a.id, a.referenceId) === ref) : undefined;
  return byRef ?? (addrs.length > 1 ? addrs[1] : addrs[0]);
};
const billingAddressOf = (dto: Obj): Obj | null => {
  const addrs = (Array.isArray(dto.addresses) ? dto.addresses : []).filter(isObj);
  return addrs.find((a) => firstStr(a.addressType, a.type).toUpperCase() === 'BILLING') ?? addrs[0] ?? null;
};

/**
 * One code from Uniware. deep=false = ONE search (no facility needed); deep=true = + the get for phone / names / street
 * (the get cycles facilities, so it can cost several calls). Judges "repunched" from EVERY version found, not only the
 * newest (a cross-channel repunch reuses the base code).
 */
export const fromUniware = async (uc: RepunchUc, code: string, deep: boolean): Promise<{ rec: LookupRecord; error: string | null }> => {
  const rec = blank(code);
  const els = (await uc.search(code)).filter(isObj);
  const anyD2c = els.some((e) => isD2c(firstStr(e.channel, e.channelCode, e.channelName)));
  if (!deep) {
    if (!els.length) return { rec, error: 'not in Uniware' };
    const el = newestFirst(els)[0];
    rec.latest_so_code = firstStr(el.code, el.saleOrderCode);
    rec.channel = firstStr(el.channel, el.channelCode, el.channelName);
    rec.status = firstStr(el.statusCode, el.status);
    rec.order_time = when(extractCreatedDate(el));
    rec.is_repunched = anyD2c ? 'YES' : 'NO';
    return { rec, error: null };
  }
  const soCodes = newestFirst(els).map((e) => firstStr(e.code, e.saleOrderCode)).filter(Boolean);
  const dto = await uc.get(soCodes[0] ?? code);
  if (!dto) return { rec, error: soCodes.length ? 'found in search but could not be read' : 'not in Uniware' };
  const channel = firstStr(dto.channel, dto.channelCode);
  const ship = shippingAddressOf(dto);
  const bill = billingAddressOf(dto);
  rec.latest_so_code = firstStr(dto.code, soCodes[0]);
  rec.channel = channel;
  rec.is_repunched = anyD2c || isD2c(channel) ? 'YES' : 'NO';
  rec.order_time = when(extractCreatedDate(dto));
  rec.status = firstStr(dto.statusCode, dto.status);
  rec.phone_number = firstStr(ship?.phone, ship?.mobile, bill?.phone, bill?.mobile, dto.notificationMobile);
  rec.customer_name = firstStr(dto.customerName, bill?.name, ship?.name);
  rec.shipping_address_name = firstStr(ship?.name);
  rec.shipping_address = ship
    ? [ship.addressLine1, ship.addressLine2, ship.city, ship.state, firstStr(ship.pincode, ship.postalCode)].map(str).filter(Boolean).join(', ')
    : '';
  return { rec, error: null };
};

export interface LookupAnswer {
  fields: readonly LookupField[];
  liveOnly: readonly LookupField[];
  records: LookupRecord[];
  count: number;
  notInCopy: string[];
  /** Codes Uniware could not answer either (fill or live), with why. */
  notFound: { code: string; why: string }[];
  source: 'copy' | 'copy + uniware';
  askedUniware: number;
  ucCalls: number;
  liveError: string | null;
}

/** Many codes: copy first, then Uniware for the gaps (fillMissing) or for every code (live), within the caps. */
export const bulkLookup = async (codes: string[], opts: { live: boolean; fillMissing: boolean }, uc: RepunchUc | null): Promise<LookupAnswer> => {
  const { records, missing } = await fromCopy(codes);
  const out: LookupAnswer = {
    fields: LOOKUP_FIELDS, liveOnly: LIVE_ONLY, records: [], count: codes.length, notInCopy: missing, notFound: [],
    source: 'copy', askedUniware: 0, ucCalls: 0, liveError: null,
  };
  const want = opts.live ? codes : opts.fillMissing ? missing : [];
  const cap = opts.live ? REPUNCH_LOOKUP.LIVE_MAX : REPUNCH_LOOKUP.FILL_MAX;
  if (want.length && !uc) out.liveError = 'The Uniware login for D2C Repunching is not set: showing the night copy only.';
  else if (want.length > cap) out.liveError = `Uniware is asked for at most ${cap} codes per lookup (${want.length} needed it). Showing the night copy; split the list to fetch the rest.`;
  else if (want.length && uc) {
    const before = uc.calls();
    out.source = 'copy + uniware';
    for (const code of want) {
      try {
        const { rec, error } = await fromUniware(uc, code, opts.live);
        out.askedUniware += 1;
        if (error) { out.notFound.push({ code, why: error }); continue; }
        const merged = { ...(records.get(code) ?? blank(code)) };
        for (const f of LOOKUP_FIELDS) if (rec[f]) merged[f] = rec[f];
        records.set(code, merged);
      } catch (e) {
        // A firewall block / login problem stops the Uniware part; what was fetched so far stays.
        out.liveError = e instanceof Error ? e.message.slice(0, 300) : String(e);
        break;
      }
    }
    out.ucCalls = uc.calls() - before;
  }
  out.records = codes.map((c) => records.get(c) ?? blank(c));
  return out;
};
