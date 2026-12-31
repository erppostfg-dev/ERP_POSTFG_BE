import { round2, UNIWARE_CREATE, UNIWARE_CSV } from '../../constants';
import { parseCsv } from '../../utils/csv';

/*
 * The saleOrder/create request of one PO (2026-11-09, constants/uniware-create.ts), built from the PO's sale order CSV
 * (the verified copy in S3, the same rows a person would upload). Pure: no database, no network. Anything the API needs
 * and the PO lacks is returned as `missing` (nothing is sent then).
 * 2026-12-02 (user: "everything B2B"; bulk: "the warehouse decides"): two kinds, items as one per CSV line with its
 * quantity + facility (as Ajay's D2C sale orders); 2026-12-14: address orders one item per unit (Uniware ignored quantity);
 * 2026-12-18 (erp_mkt_20261218080 / 082: 400 sent with quantity, Uniware made 1): EVERY bulk order one item per unit
 * (opts.perUnit), also from a mother warehouse with a customer code; channel POs keep one item per line + quantity:
 * 2026-12-31 (user): a bulk order on a channel that keeps the quantity (UNIWARE_CREATE.QUANTITY_CHANNELS) = one item per
 * line + quantity too, no unit cap; its units are read back after the create (units.ts):
 *   - B2B (address null): customer code + channel, NO address: Uniware takes it from the customer. Channel POs and bulk
 *     orders from a MOTHER warehouse.
 *   - with the address (bulk orders from a CHILD warehouse): the order's delivery address + phone go in the request, the
 *     customer code only when there is one.
 */

export interface OrderAddress {
  name: string | null;
  line1: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  gstin: string | null;
  phone: string | null;
}

export type CreateKind = 'b2b' | 'address';

export interface CreateRequest {
  payload: { saleOrder: Record<string, unknown> };
  saleOrderCode: string;
  facility: string;
  /** Units in all (the sum of the line quantities). */
  items: number;
  value: number;
  /** b2b = customer code, no address; address = the delivery address in the request. */
  kind: CreateKind;
  /** A bulk order sent as line + quantity: read its units back after the create (2026-12-31). */
  checkUnits: boolean;
}

/** Does Uniware keep the quantity of a line on this channel? (2026-12-31) */
export const keepsQuantity = (channel: string): boolean =>
  UNIWARE_CREATE.QUANTITY_CHANNELS.some((c) => c.toLowerCase() === channel.trim().toLowerCase());

const H = UNIWARE_CSV.HEADERS;
const col = (name: (typeof H)[number]) => H.indexOf(name);
const cut = (v: string | null | undefined, max: number) => (v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The CSV's rows (header checked) as cells by column name. */
export const csvLines = (text: string): Record<(typeof H)[number], string>[] => {
  const [header, ...rows] = parseCsv(text);
  if (!header || H.some((h, i) => (header[i] ?? '').trim() !== h)) throw new Error('the sale order CSV does not have the expected columns');
  return rows.map((r) => Object.fromEntries(H.map((h) => [h, (r[col(h)] ?? '').trim()])) as Record<(typeof H)[number], string>);
};

/** "2026-11-06" -> the PO date at 00:00 IST (displayOrderDateTime); anything else: not sent. */
const poDateTime = (d: string): string | null => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00.000+05:30` : null);

export interface BuildOptions {
  /** One item per unit (quantity 1, codes <sku>, <sku>-2, ...): every bulk order, address orders always; not on a
   *  channel that keeps the quantity (QUANTITY_CHANNELS). */
  perUnit?: boolean;
  /** Dev test mode only: force one way for every order ('quantity' = one row per SKU + qty). */
  shape?: 'quantity' | 'perUnit';
}

export const buildCreateRequest = (csvText: string, address: OrderAddress | null, opts: BuildOptions = {}): { request?: CreateRequest; missing: string[] } => {
  const lines = csvLines(csvText);
  const missing: string[] = [];
  if (!lines.length) missing.push('no lines in the sale order CSV');
  const first = lines[0];
  const one = (name: (typeof H)[number]) => {
    const values = [...new Set(lines.map((l) => l[name]))];
    if (values.length > 1) missing.push(`${name} differs between lines (${values.join(', ')})`);
    return values[0] ?? '';
  };
  const code = one('Sales Order Code');
  const facility = one('Facility Code');
  const customer = one('Customer Code');
  const channel = one('Channel');
  for (const [label, v] of [['sale order code', code], ['facility', facility], ['Uniware channel', channel]] as const) {
    if (!v) missing.push(label);
  }
  // B2B: Uniware finds the address through the customer code, so it must be there
  if (!address && !customer) missing.push('customer code (B2B: Uniware takes the address from the customer)');
  let shipTo: Record<string, unknown> | null = null;
  if (address) {
    const a = {
      name: cut(address.name, UNIWARE_CREATE.MAX.NAME), line1: cut(address.line1, UNIWARE_CREATE.MAX.LINE1),
      city: cut(address.city, UNIWARE_CREATE.MAX.CITY), state: cut(address.state, UNIWARE_CREATE.MAX.STATE),
      pincode: (address.pincode ?? '').trim(), phone: cut(address.phone, UNIWARE_CREATE.MAX.PHONE),
    };
    if (!a.name) missing.push('receiver name');
    if (!a.line1) missing.push('delivery address');
    if (!a.city) missing.push('city');
    if (!a.state) missing.push('state');
    if (!/^\d{6}$/.test(a.pincode)) missing.push(`pincode "${a.pincode}"`);
    if (!a.phone) missing.push('phone (receiver phone or UNIWARE_ORDER_PHONE)');
    shipTo = { id: UNIWARE_CREATE.ADDRESS_ID, name: a.name, addressLine1: a.line1, city: a.city, state: a.state, pincode: a.pincode, country: UNIWARE_CREATE.COUNTRY, phone: a.phone };
  }

  // bulk + address orders: one item per unit (Uniware ignored quantity there, 2026-12-14 / 2026-12-18), except on a channel
  // that keeps it (2026-12-31); channel POs: one item per line + quantity (as Ajay's D2C sale orders)
  const bulk = !!shipTo || !!opts.perUnit;
  const perUnit = opts.shape ? opts.shape === 'perUnit' : bulk && !keepsQuantity(channel);
  const items: Record<string, unknown>[] = [];
  let value = 0;
  let units = 0;
  const codeUses = new Map<string, number>();
  lines.forEach((l, i) => {
    const qty = Number(l.Quantity);
    const price = Number(l['Selling Price']);
    const sku = l['Item SKU Code'];
    const channelSku = (l['Channel Product Id'] ?? '').trim();
    if (!sku) missing.push(`line ${i + 1}: SKU`);
    if (!Number.isInteger(qty) || qty <= 0) missing.push(`line ${i + 1}: quantity "${l.Quantity}"`);
    if (!Number.isFinite(price) || price < 0) missing.push(`line ${i + 1}: selling price "${l['Selling Price']}"`);
    if (!sku || !Number.isInteger(qty) || qty <= 0 || !Number.isFinite(price)) return;
    const itemCode = l['Sale Order Item Code'] || sku;
    // Uniware docs: sellingPrice = "Selling price of single item", totalPrice = "Total final price of single item":
    // BOTH per unit, also with quantity (user 2026-12-03, erp_ins_20261203074: price x qty showed as the unit price).
    for (let u = 0; u < (perUnit ? qty : 1); u++) {
      const nth = (codeUses.get(itemCode) ?? 0) + 1;
      codeUses.set(itemCode, nth);
      items.push({
        code: UNIWARE_CREATE.ITEM_CODE(itemCode, nth),
        itemSku: sku,
        // the channel's own SKU (Nykaa / Zepto code) as the CSV's "Channel Product Id" (user + Aadya 2026-12-14: channels
        // must see their SKU on Uniware invoices); NOT in Uniware's create docs (Get Sale Order returns it): proven by a
        // TEST_FACILITY order first. itemSku stays our SKU (Uniware's item master). Empty = not sent.
        ...(channelSku ? { channelProductId: channelSku } : {}),
        quantity: perUnit ? 1 : qty,
        shippingMethodCode: l['Shipping Method'] || UNIWARE_CSV.SHIPPING_METHOD,
        sellingPrice: price,
        totalPrice: price,
        facilityCode: facility,
      });
    }
    value += round2(price * qty);
    units += qty;
  });
  if (perUnit && units > UNIWARE_CREATE.ADDRESS_MAX_UNITS) missing.push(`${units} units: more than ${UNIWARE_CREATE.ADDRESS_MAX_UNITS} for one bulk order (punch it by CSV)`);
  if (missing.length) return { missing };

  const when = poDateTime(first['PO Date']);
  const saleOrder: Record<string, unknown> = {
    code,
    displayOrderCode: first['Display Sales Order Code'] || code,
    ...(when ? { displayOrderDateTime: when } : {}),
    channel,
    ...(customer ? { customerCode: customer } : {}),
    ...(address?.gstin?.trim() ? { customerGSTIN: address.gstin.trim() } : {}),
    cashOnDelivery: false,
    verificationRequired: UNIWARE_CREATE.VERIFICATION_REQUIRED,
    ...(shipTo ? {
      addresses: [shipTo],
      billingAddress: { referenceId: UNIWARE_CREATE.ADDRESS_ID },
      shippingAddress: { referenceId: UNIWARE_CREATE.ADDRESS_ID },
    } : {}),
    saleOrderItems: items,
  };
  return { request: { payload: { saleOrder }, saleOrderCode: code, facility, items: units, value: round2(value), kind: shipTo ? 'address' : 'b2b', checkUnits: bulk && !perUnit }, missing };
};
