/*
 * Create in Uniware (2026-11-09, user: "select multiple and create the sale order from here, no download / upload";
 * Uniware stays read-only EXCEPT this one call). From the Processed tab: ticked, verified POs -> their sale orders are
 * created through POST /services/rest/v1/oms/saleOrder/create (documentation.unicommerce.com/docs/saleorder-create.html),
 * from the SAME rows as the sale order CSV (the CSV in S3 is the verified copy), + the location's address.
 *   - OFF unless UNIWARE_CREATE_ENABLED=true (always off on a laptop). 2026-12-02: B2B (customer code, NO address) for
 *     channel POs and bulk orders from a mother warehouse; bulk orders from a child warehouse send the order's address +
 *     the receiver's phone (UNIWARE_ORDER_PHONE only when the order has none);
 *   - a queue table (uniware_creates), worked CONCURRENCY at a time; restart-safe: a row left "creating" goes back to
 *     "queued", and every create first asks Uniware (saleorder/get) whether the code is already there, so a retry never
 *     makes a second order; an error / timeout is followed by the same read-back;
 *   - created (or already there) = the PO is marked uploaded (who asked, when), History says so, and the status sync
 *     reads it at once. Updates / cancels in Uniware: never.
 * TO CONFIRM with the Uniware admin before switching ON (message sent by the user 2026-11-09): permission, duplicate
 * code behaviour, items per order, address / phone with a customer code, the two verification flags below.
 */
export const UNIWARE_CREATE = {
  /** Dev test mode (test-mode.ts): where the result notice opens (Processed tab). */
  TEST_LINK: '/operations/po-review?tab=processed',
  CREATE_SO: '/services/rest/v1/oms/saleOrder/create',
  /** Most POs in one click. */
  MAX_IDS: 50,
  /** POs created at a time, and the pause between calls (the API user is shared with in-transit / D2C). */
  CONCURRENCY: 2,
  CALL_GAP_MS: 500,
  /** A failed create is tried again by the worker up to this many times in all (each try reads back first). */
  MAX_ATTEMPTS: 3,
  /** Uniware admin (2026-11-11): verification only for website orders + internal transfers; ours stay false. */
  VERIFICATION_REQUIRED: false,
  /**
   * Item code = our SKU code (Sale Order Item Code of the CSV), as the D2C sale orders (user 2026-12-03: the -1 / -2 / -3
   * line suffix of 2 Dec showed in Uniware as 15MCaf177-3). Only a SKU repeated in the same order gets -2, -3 on its
   * 2nd, 3rd line (Uniware needs one code per item of the order).
   */
  ITEM_CODE: (sku: string, nth: number) => (nth > 1 ? `${sku}-${nth}` : sku),
  /** The one address of an address order (bulk from a child warehouse): billing = shipping. */
  ADDRESS_ID: '1',
  /**
   * Address orders (bulk from a child warehouse) go as ONE ITEM PER UNIT (user 2026-12-14, MKT-2026-0224: 3 lines x 25
   * sent with quantity became 3 units in Uniware; Uniware ignores quantity on address orders, B2B orders with a customer
   * code take it). An order with more units than this is not sent (punch it by CSV).
   * 2026-12-18: bulk orders from a mother warehouse (customer code) too: erp_mkt_20261218080 / 082 sent 400 with
   * quantity, Uniware made 1. The same cap applies to every bulk order.
   */
  ADDRESS_MAX_UNITS: 1000,
  /**
   * Uniware channels that KEEP the quantity of a line (user 2026-12-31: "SKU qty in one line"; names from the Uniware
   * admin): a bulk order on one of these goes as one item per CSV line with its quantity, no unit cap. Proven: OTHER_B2B
   * (erp_mkt_20261218082, 400 in one line, 400 kept). Every other channel (Marketing, HYP_Marketing, DND_MARKETING ...)
   * stays one item per unit: they keep 1 unit of a line. Compared without upper / lower case.
   */
  QUANTITY_CHANNELS: ['OTHER_B2B', 'HYP_Marketing_B2B', 'DND_MARKETING_B2B'],
  /** Where the notice "Uniware has fewer units" opens (Processed tab). */
  SHORT_LINK: '/operations/po-review?tab=processed',
  /** Address limits of the API. */
  MAX: { NAME: 100, LINE1: 500, CITY: 100, STATE: 45, PHONE: 100 },
  COUNTRY: 'IN',
  ROUTE: '/uniware-create',
  /** Preview (2026-11-09): the same checks + request, nothing sent or written; works with Create off (laptop too). */
  PREVIEW_ROUTE: '/uniware-create/preview',
  /** Stands in for UNIWARE_ORDER_PHONE in a preview when it is not set (reported as phoneSet: false). */
  PREVIEW_PHONE: '(UNIWARE_ORDER_PHONE not set)',
  BODY_IDS: 'uploadIds',
  QUERY_IDS: 'uploadIds',
} as const;

/** 2026-12-31: channels where Uniware keeps only 1 unit of a line (seen live): a bulk CSV there loses its quantity. */
export const LOSES_QUANTITY_CHANNELS: readonly string[] = ['Marketing', 'HYP_Marketing', 'DND_MARKETING'];
/** 2026-12-31: the Uniware channels a bulk order may be sent on (the dropdown; exact spelling). More are added by themselves:
 *  bulk_type_channels, and any channel Uniware already has a bulk order on. */
export const BULK_UNIWARE_CHANNELS: readonly string[] = ['Marketing', 'HYP_Marketing', 'DND_MARKETING', 'OTHER_B2B', 'HYP_Marketing_B2B', 'DND_MARKETING_B2B'];
/** Why a waiting order was taken out when Create in Uniware was switched off. */
export const UNIWARE_CREATE_TAKEN_OUT = 'Not sent: Create in Uniware was switched off. Upload the CSV, or create it again once it is on';

export const UNIWARE_CREATE_STATUS = {
  QUEUED: 'queued',
  CREATING: 'creating',
  /** Created by this request. */
  CREATED: 'created',
  /** Uniware already had the code (created earlier, by hand or by a lost answer): nothing sent. */
  EXISTS: 'exists',
  FAILED: 'failed',
} as const;
export type UniwareCreateStatus = (typeof UNIWARE_CREATE_STATUS)[keyof typeof UNIWARE_CREATE_STATUS];
/** Still being worked on: a second request for the same PO is refused. */
export const UNIWARE_CREATE_OPEN: readonly UniwareCreateStatus[] = [UNIWARE_CREATE_STATUS.QUEUED, UNIWARE_CREATE_STATUS.CREATING];
