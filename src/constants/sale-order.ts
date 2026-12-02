/*
 * Saving a validated PO (step 2): the PO tables as PEPIMS fills them, the sale order code and the Uniware CSV.
 */

import { PO_ACTIVE_STATUS } from './db';

/**
 * Sale order code: erp_<type>_<yyyymmdd><serial>, small letters, e.g. erp_b2b_20261202001 (PM / user 2026-12-02; before:
 * erp_<yyyymmdd><serial>, and before 2026-10-19 sf_; codes already made stay as they are).
 * The serial comes from sale_order_code_counter: one row per date, SHARED by every type (user 2026-12-02): a new date
 * starts at 1, each code of that day adds 1, so a code stays unique even if its type part were wrong.
 */
export const SALE_ORDER_CODE = {
  PREFIX: 'erp_',
  /** The earlier prefix, only for renaming old codes (migration + script). */
  OLD_PREFIX: 'sf_',
  SERIAL_DIGITS: 3,
} as const;

/**
 * The <type> part of a sale order code (user 2026-12-02): channel POs by the channel's type in the Channel master
 * (master_channels.channel_type B2C -> b2c, anything else / empty -> b2b), bulk orders by their order type, internal
 * (D2C) transfers int (D2C_CODE.SO_PREFIX).
 */
export const SALE_ORDER_TYPE = {
  B2B: 'b2b',
  B2C: 'b2c',
  INSTITUTIONAL: 'ins',
  MARKETING: 'mkt',
  HEAD_OFFICE: 'oth',
  INTERNAL_TRANSFER: 'int',
} as const;
export type SaleOrderType = (typeof SALE_ORDER_TYPE)[keyof typeof SALE_ORDER_TYPE];

/** master_channels.channel_type that makes a b2c code (compared trimmed, any case); everything else = b2b. */
export const B2C_CHANNEL_TYPE = 'b2c';
export const saleTypeOfChannel = (channelType: string | null | undefined): SaleOrderType =>
  (channelType ?? '').trim().toLowerCase() === B2C_CHANNEL_TYPE ? SALE_ORDER_TYPE.B2C : SALE_ORDER_TYPE.B2B;

export const saleOrderCode = (type: SaleOrderType, date: string, serial: number): string =>
  `${SALE_ORDER_CODE.PREFIX}${type}_${date.replace(/-/g, '')}${String(serial).padStart(SALE_ORDER_CODE.SERIAL_DIGITS, '0')}`;

/** master_purchase_orders status values of a new PO, as PEPIMS writes them (mcaff_inv, checked 2026-10-08). */
export const NEW_PO_STATUS = {
  ACTIVE: PO_ACTIVE_STATUS.ACTIVE,
  PLANNING: 'Confirmed',
} as const;

/**
 * Brand spelling in the PO tables, as PEPIMS writes it ("MCaffeine", "Hyphen"); master_skus has "mCaffeine", "HYPHEN".
 * Keys are lower case. A brand not listed is kept as master_skus has it; "0" / empty = no brand.
 */
export const BRAND_NAMES: Record<string, string> = {
  mcaffeine: 'MCaffeine',
  hyphen: 'Hyphen',
};
export const NO_BRAND = ['', '0'];

/**
 * Combos, gift kits and M_Tools are punched in Uniware with their code ending in _S (PM, 2026-10-29). Only when OUR
 * master has that _S code and it is switched on (user, 2026-10-30); else the mapped code as before, and the masters
 * team adds the missing _S codes. The _S code goes to the Uniware CSV and the saved PO line, spelled as our master has it.
 */
export const PUNCH_S = {
  SUFFIX: '_S',
  /** master_skus.product_type values (lower case) of the codes the rule covers. */
  TYPES: ['combo', 'gift kit'],
  /** M_Tools: MTOOL1_JD -> MTOOL1_JD_S (most have no product type). */
  CODE_RE: /^MTOOL/i,
  /** Already a punch code or a code of its own: ends in _S / _s / _S1, or _S in the middle (Fien kits MGKIT64_SWM_S_N1). */
  SKIP_RE: /_s\d*(?:_|$)/i,
} as const;

/**
 * Freebies (user + PM 2026-11-30): a channel SKU mapped to one of our "_F" codes (15smcaf370_WB_N1_F) is a free item the
 * warehouse stickers. The saved PO line (PO Overview) keeps the _F code; the Uniware CSV punches the code WITHOUT it (the
 * _F codes are not in Uniware): master_skus.final_pep_code when it names an active code, else the code minus "_F". As in
 * PEPIMS (714 lines, Jan-Nov 2026): the PO's own token price (about Rs 0.001-0.01 per unit), never our rate; no combo rule
 * (no freebie combo ever, CMB156_F unused). The _F row may be inactive in the SKU master: the base SKU must be active.
 */
export const FREEBIE = {
  SUFFIX_RE: /_F$/i,
  /** Uniware's Selling Price has 2 decimals: a token price that rounds to 0.00 is punched at this. */
  MIN_UNIT_PRICE: 0.01,
} as const;

/**
 * A PO number as it may stand in a file name (2026-11-05): slashes / backslashes -> "-" (Octavos "OG/00381/2026-27" ->
 * OG-00381-2026-27_final_<date>.csv; a "/" made a sub-folder). Every PO number without them stays exactly as it was.
 */
export const fileSafePo = (poNumber: string): string => poNumber.replace(/[\\/]+/g, '-');

/** The Uniware sale order upload: one CSV per PO, columns as in the user's sample P5654534_final_2026-09-24.csv. */
export const UNIWARE_CSV = {
  HEADERS: [
    'Sales Order Code',
    'Display Sales Order Code',
    'COD',
    'Channel',
    'Sale Order Item Code',
    'Shipping Method',
    'Item SKU Code',
    'Channel Product Id',
    'Selling Price',
    'On Hold',
    'Quantity',
    'Customer Code',
    'Facility Code',
    'PO Date',
  ],
  COD: '0',
  SHIPPING_METHOD: 'STD',
  ON_HOLD: 'FALSE',
  /** PO Date is filled with the PO's date (YYYY-MM-DD) when the PO has one, else empty. <PO>_final_<yyyy-mm-dd>.csv, next to the PO's processed.json (and in its S3 folder). */
  FILE_NAME: (poNumber: string, date: string) => `${fileSafePo(poNumber)}_final_${date}.csv`,
} as const;

/** An old sale order code inside text (a CSV cell): sf_ + 8-digit date + serial. */
export const OLD_SALE_ORDER_CODE = /\bsf_(\d{8}\d{3,})\b/g;
