import {
  FACILITY_PICK,
  CHANNEL_LOCATION_MATCH,
  CHANNEL_TOLERANCES, poTotalAllowed,
  FREEBIE,
  EXPECTED_UNIWARE_CHANNEL,
  MASTER_PRICE_CHANNELS,
  OUR_PRICE_ONLY_CHANNELS,
  PO_LOCATION_PEP_NAME,
  PRICE_CHOICE,
  PriceChoice,
  PUNCH_S,
  SKU_ANY_CODE,
  SKU_EAN_THEN_PEP,
  SKU_EAN_TIEBREAK,
  SKU_NAME_TIEBREAK,
  ChannelName,
  IST_OFFSET_MS,
  ISSUE_FIELDS,
  ISSUE_TYPE,
  LOCATION_MATCH,
  NO_BRAND,
  round2,
  VALIDATION_STATUS,
  VALIDATION_TEXT,
  validationIssue,
  ValidationIssue,
  ValidationStatus,
} from '../../constants';
import { DetailsChannel, MasterSku } from '../../entities';
import { pincodeFrom } from '../po-processing/common/parse';
import { Num, ProcessedLine, ProcessedPo } from '../po-processing/common/processed-po';
import { pickOneLocation } from './location-tiebreak';
import { pickByDescription } from './sku-name-tiebreak';
import { ChannelMasterData, matchKey } from './master-data';
import { addressMismatch } from './address-check';

/*
 * Validation of one processed.json against our master data (read-only). It runs every check and lists every issue,
 * so a reviewer sees all problems of a PO at once; any issue -> NEEDS_REVIEW, and nothing is saved.
 * It also resolves what the save step and the Uniware CSV need (location codes, pep_code, our MRP and rate per line).
 *
 * Prices are compared WITH tax: our rate_after_margin is MRP x (1 - margin) with tax (Zepto 599 x 0.69 = 413.31,
 * the Selling Price of the Uniware CSV). The PO's unit price with tax is its landing rate; channels that send only
 * the price before tax (Purplle) get unit_cost x (1 + GST %), the GST from the PO or else master_skus.
 */

/** The delivery location found in details_channels: the codes the Uniware CSV and the PO row need. */
export interface ValidatedLocation {
  /** details_channels.id -> master_purchase_orders.locationId */
  locationId: string;
  /** details_channels.channel_location_code (the channel's own code; finds the location) */
  locationCode: string;
  /** -> master_purchase_orders.location: our PEP name for PO_LOCATION_PEP_NAME channels (Flipkart), else locationCode.
   *  Missing on results validated before 2026-11-24 (= locationCode). */
  poLocation?: string;
  /** -> Uniware Customer Code, master_purchase_orders.customerCode */
  customerCode: string;
  /** -> Uniware Facility Code, master_purchase_orders.facility: details_channels.facility_code EXACTLY as stored
   *  (case matters: MUM_WAREHOUSE2 is the main warehouse, MUM_Warehouse2 its child; user, 2026-10-14). */
  facilityCode: string;
  /** master_facilities.id -> master_purchase_orders.facilityId; null = the facility is not in master_facilities yet. */
  facilityId: number | null;
  /** -> Uniware Channel (e.g. ZEPTO_B2B) */
  uniwareChannel: string;
  matchedBy: 'code' | 'pincode' | 'reviewer' | 'only';
  /** Facility selection (2026-12-24): the location's master warehouse when the reviewer picked another one for this PO
   *  (facilityCode / facilityId are then the picked one); absent = the master's. */
  masterFacilityCode?: string;
}

/** A reviewer's choices on resubmit (po-review): they replace the automatic match for this PO only. */
export interface ReviewOverrides {
  /** details_channels.id of the delivery location the reviewer picked. */
  locationId?: string;
  /** Facility selection (2026-12-24): ship from this active warehouse instead of the location's (this PO only). */
  facilityCode?: string;
  /** pep_code the reviewer mapped a line to, by String(line_no). */
  pepCodeByLine?: Map<string, string>;
  /** Price check (2026-10-30): a price / MRP mismatch decided per line, by String(line_no): ours or the channel's. */
  priceFromByLine?: Map<string, PriceChoice>;
  mrpFromByLine?: Map<string, PriceChoice>;
}

export interface ValidatedLine {
  lineNo: Num;
  channelSkuCode: string;
  /** "" when the SKU is not mapped. */
  pepCode: string;
  /** The code the sale order is punched with (Uniware CSV + saved PO line): pepCode, or its _S code for a combo /
   *  gift kit / M_Tool when our master has it switched on (PUNCH_S). "" when the SKU is not mapped. */
  punchCode: string;
  /** A freebie (2026-11-30, FREEBIE): pepCode is the _F code (saved line), punchCode the code without it (CSV); the
   *  PO's own token price, no MRP / price check. Absent on results validated before. */
  freebie?: boolean;
  /** Our product name (master), for details_purchase_orders.skuName. */
  skuName: string;
  brandName: string;
  qty: Num;
  /** qty minus free units: the units the channel pays for. */
  chargedQty: Num;
  ourMrp: Num;
  poMrp: Num;
  /** The rate the sale order uses (with tax) = Uniware Selling Price: our rate_after_margin, or the PO's when the
   *  reviewer chose the channel's price (priceFrom). */
  ourRate: Num;
  /** Our master values, whatever the reviewer chose (ourRate / ourMrp may be the PO's). */
  masterRate: Num;
  masterMrp: Num;
  /** The reviewer's choice on a mismatch beyond the tolerance; '' = no mismatch or none decided. */
  priceFrom: PriceChoice | '';
  mrpFrom: PriceChoice | '';
  /** master_channel_skus.id of the mapped row (price check "update master"); '' when not mapped. */
  channelSkuId: string;
  /** PO unit price with tax. */
  poUnitPrice: Num;
  /** PO line value with tax. */
  poLineValue: Num;
}

export interface ValidationResult {
  channel: ChannelName;
  /** master_channels.display_name, the value of master_purchase_orders.channel. */
  channelDisplayName: string;
  poNumber: string;
  status: ValidationStatus;
  issues: ValidationIssue[];
  location: ValidatedLocation | null;
  lines: ValidatedLine[];
  /** PO value with tax, the same by our rates, and the difference; "" when not every line could be priced. */
  totals: { poValue: Num; ourValue: Num; difference: Num };
  validatedAt: string;
}

const num = (v: Num | string | null | undefined): number | null => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const orEmpty = (v: number | null): Num => (v === null ? '' : round2(v));

/** Today in IST as YYYY-MM-DD (PO dates are Indian dates). */
export const todayIst = (now = new Date()): string => new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/**
 * The code a combo / gift kit / M_Tool is punched with: its _S code when our master has it switched on (PUNCH_S),
 * spelled as the master has it (CMB340_s); any other code, or one with no active _S code, as it is.
 */
export const punchCodeOf = (pepCode: string, sku: MasterSku | undefined, skus: Map<string, MasterSku>): string => {
  if (PUNCH_S.SKIP_RE.test(pepCode)) return pepCode;
  const covered = PUNCH_S.TYPES.some((t) => t === matchKey(sku?.productType)) || PUNCH_S.CODE_RE.test(pepCode);
  if (!covered) return pepCode;
  const s = skus.get(matchKey(pepCode + PUNCH_S.SUFFIX));
  return s && s.isActive !== false ? s.pepCode : pepCode;
};

const findLocation =(po: ProcessedPo, master: ChannelMasterData, issues: ValidationIssue[], picked?: string): ValidatedLocation | null => {
  const code = matchKey(po.delivery_facility_code);
  const pin = matchKey(po.delivery_pincode);
  const byCode = CHANNEL_LOCATION_MATCH[po.channel_name as ChannelName] === LOCATION_MATCH.CODE_THEN_PINCODE;
  const onlyOne = CHANNEL_LOCATION_MATCH[po.channel_name as ChannelName] === LOCATION_MATCH.ONLY;

  let rows: DetailsChannel[] = [];
  let matchedBy: ValidatedLocation['matchedBy'] = 'code';
  let by = '';
  if (picked) {
    rows = master.locations.filter((l) => String(l.id) === picked);
    matchedBy = 'reviewer';
    by = `the reviewer's choice ${picked}`;
  } else if (onlyOne) {
    // the channel's only active location (Noble Chemist: no code, no pincode on the form); several -> review below
    rows = master.locations;
    matchedBy = 'only';
    by = VALIDATION_TEXT.LOCATION_ONLY;
  } else if (byCode && code) {
    rows = master.locations.filter((l) => matchKey(l.channelLocationCode) === code);
    by = `facility code "${po.delivery_facility_code}"`;
  }
  if (!picked && !onlyOne && !rows.length && pin) {
    rows = master.locations.filter((l) => matchKey(l.consigneePinCode) === pin);
    matchedBy = 'pincode';
    by = `${by ? `${by} or ` : ''}pincode ${po.delivery_pincode}`;
    // Every channel (user 2026-11-02): a location that keeps its pincode only in final_shipping_address (consignee_pin_code
    // empty) is matched by the address's last 6 digits; a filled consignee_pin_code always wins (never its address).
    const noPin = master.locations.filter((l) => !matchKey(l.consigneePinCode));
    if (noPin.length) {
      if (!rows.length) rows = noPin.filter((l) => pincodeFrom(l.finalShippingAddress ?? '') === pin);
      by += VALIDATION_TEXT.LOCATION_BY_ADDRESS;
    }
  }

  const issue = (detail: string) =>
    issues.push(validationIssue(ISSUE_TYPE.LOCATION_NOT_MAPPED, { field: ISSUE_FIELDS.DELIVERY_LOCATION, actual: po.delivery_facility_code || po.delivery_pincode }, detail));
  if (!picked && !onlyOne && !code && !pin) return issue(VALIDATION_TEXT.NO_LOCATION_KEY), null;
  if (!rows.length) return issue(VALIDATION_TEXT.LOCATION_NONE(by)), null;
  // Several match (a shared pincode): the PO's facility name, GSTIN or address may name exactly one (location-tiebreak.ts).
  const one = !picked && !onlyOne && rows.length > 1 ? pickOneLocation(rows, po) : null;
  if (one) rows = [one.row];
  if (rows.length > 1) {
    const codes = rows.map((r) => r.channelLocationCode ?? r.uniwareCustomerCode ?? r.id).join(', ');
    return issue(VALIDATION_TEXT.LOCATION_MANY(by, rows.length, codes)), null;
  }

  const [row] = rows;
  // The Uniware facility is the location's own code, never a master spelling; the link is kept only when it points
  // at exactly that code (else the exact lookup decides).
  const facilityCode = row.facilityCode?.trim() ?? '';
  const linked = row.facilityId !== null ? master.facilities.byId.get(row.facilityId) : undefined;
  const facility = linked && linked.code === facilityCode ? linked : master.facilities.find(facilityCode);
  const missing = [
    !row.uniwareCustomerCode?.trim() && 'uniware_customer_code',
    !facilityCode && 'facility_code',
    !row.channelCode?.trim() && 'channel_code',
  ].filter(Boolean);
  if (missing.length) issue(VALIDATION_TEXT.LOCATION_INCOMPLETE(row.channelLocationCode ?? row.id, missing.join(', ')));
  // a warehouse switched off on the Masters page (2026-10-28) ships nothing: the PO goes to review
  if (facility && !facility.isActive) issue(VALIDATION_TEXT.FACILITY_INACTIVE(row.channelLocationCode ?? row.id, facility.code));
  return {
    locationId: String(row.id),
    locationCode: row.channelLocationCode?.trim() ?? '',
    poLocation: (PO_LOCATION_PEP_NAME.includes(po.channel_name as ChannelName) && row.tallyLedgerName?.trim()) || (row.channelLocationCode?.trim() ?? ''),
    customerCode: row.uniwareCustomerCode?.trim() ?? '',
    facilityCode,
    facilityId: facility?.id ?? null,
    uniwareChannel: row.channelCode?.trim() ?? '',
    matchedBy,
  };
};

const validateLine = (
  line: ProcessedLine,
  master: ChannelMasterData,
  channel: ChannelName,
  issues: ValidationIssue[],
  pickedPep?: string,
  choice: { price?: PriceChoice; mrp?: PriceChoice } = {},
): ValidatedLine => {
  const tolerance = CHANNEL_TOLERANCES[channel];
  const where = `line ${line.line_no} (${line.channel_sku_code || '-'})`;
  const lineNo = line.line_no;
  const add = (issue: ValidationIssue) => issues.push(issue);

  const qty = num(line.qty);
  const chargedQty = qty === null ? null : qty - (num(line.free_qty) ?? 0);
  if (qty === null) add(validationIssue(ISSUE_TYPE.QTY_MISMATCH, { field: ISSUE_FIELDS.QTY, lineNo }, where, VALIDATION_TEXT.QTY_MISSING));

  const out: ValidatedLine = {
    lineNo,
    channelSkuCode: line.channel_sku_code,
    pepCode: '',
    punchCode: '',
    skuName: '',
    brandName: '',
    qty: orEmpty(qty),
    chargedQty: orEmpty(chargedQty),
    ourMrp: '',
    poMrp: orEmpty(num(line.channel_mrp)),
    ourRate: '',
    masterRate: '',
    masterMrp: '',
    priceFrom: '',
    mrpFrom: '',
    channelSkuId: '',
    poUnitPrice: '',
    poLineValue: '',
  };

  // SKU: exactly one master_channel_skus row for this channel + channel_code (user, 2026-10-08).
  // A reviewer's mapping replaces the lookup: the channel's row for that pep_code (one is enough, they share the rate).
  const byPep = pickedPep ? (master.skusByPep.get(matchKey(pickedPep)) ?? []) : [];
  const chosen = byPep.find((r) => r.rateAfterMargin !== null) ?? byPep[0];
  const allByCode = master.skusByCode.get(matchKey(line.channel_sku_code)) ?? [];
  // Pop Tech (SKU_EAN_TIEBREAK): a code on rows of several of our codes -> only the rows whose ean_code is the line's EAN
  const byEanToo = SKU_EAN_TIEBREAK.has(channel) && line.ean && new Set(allByCode.map((r) => matchKey(r.pepCode))).size > 1
    ? allByCode.filter((r) => matchKey(r.eanCode) === matchKey(line.ean)) : [];
  const eanRow = new Set(byEanToo.map((r) => matchKey(r.pepCode))).size === 1 ? (byEanToo.find((r) => r.rateAfterMargin !== null) ?? byEanToo[0]) : undefined;
  // First Club (SKU_NAME_TIEBREAK): still rows of several of our codes -> the one whose product name is in the PO's item
  // description (SKU263395202 + "... Brightening Raspberry Rush Body Wash 300 ml" -> MCaf383_WB_N1); none / several -> review
  const nameRow = !eanRow && SKU_NAME_TIEBREAK.has(channel) && new Set(allByCode.map((r) => matchKey(r.pepCode))).size > 1
    ? pickByDescription(allByCode, line.description, master.skus) : undefined;
  const byCode = eanRow ? [eanRow] : nameRow ? [nameRow] : allByCode;
  // Slikk's "SKU Id" is a channel code, our pep code or an EAN (SKU_ANY_CODE): then the channel's rows by pep code
  // (one is enough, they share the rate), else by ean_code (rows of different pep codes = ambiguous, as for a code).
  const anyCode = !byCode.length && SKU_ANY_CODE.has(channel);
  const asPep = anyCode ? (master.skusByPep.get(matchKey(line.channel_sku_code)) ?? []) : [];
  const asEan = anyCode && !asPep.length ? (master.skusByEan.get(matchKey(line.channel_sku_code)) ?? []) : [];
  // Amazon RK World (SKU_EAN_THEN_PEP): the ASIN finds nothing -> the channel's rows by the line's EAN, then by its pep code
  const eanThenPep = !byCode.length && SKU_EAN_THEN_PEP.has(channel);
  const byLineEan = eanThenPep && line.ean.trim() ? (master.skusByEan.get(matchKey(line.ean)) ?? []) : [];
  const byLinePep = eanThenPep && !byLineEan.length && line.pep_sku_code.trim() ? (master.skusByPep.get(matchKey(line.pep_sku_code)) ?? []) : [];
  const oneRow = (rows: typeof byCode) => {
    if (new Set(rows.map((r) => matchKey(r.pepCode))).size > 1) return rows;
    const r = rows.find((x) => x.rateAfterMargin !== null) ?? rows[0];
    return r ? [r] : [];
  };
  const candidates = pickedPep ? (chosen ? [chosen] : []) : byCode.length ? byCode : asPep.length ? oneRow(asPep)
    : asEan.length ? oneRow(asEan) : byLineEan.length ? oneRow(byLineEan) : oneRow(byLinePep);
  const skuIssue = (detail: string) =>
    add(validationIssue(ISSUE_TYPE.SKU_NOT_MAPPED, { field: ISSUE_FIELDS.CHANNEL_SKU_CODE, lineNo, actual: line.channel_sku_code }, where, detail));
  if (pickedPep && !candidates.length) skuIssue(VALIDATION_TEXT.SKU_NONE(pickedPep));
  else if (!pickedPep && !line.channel_sku_code.trim()) skuIssue(VALIDATION_TEXT.SKU_CODE_EMPTY);
  else if (!candidates.length) {
    // The PO may name our own SKU too (Nykaa's Vendor SKU Code -> pep_sku_code): only a hint for the reviewer.
    const given = line.pep_sku_code.trim() ? master.skus.get(matchKey(line.pep_sku_code)) : undefined;
    skuIssue(given ? VALIDATION_TEXT.SKU_NONE_PO_GIVES_PEP(line.channel_sku_code, given.pepCode) : VALIDATION_TEXT.SKU_NONE(line.channel_sku_code));
  }
  else if (candidates.length > 1) skuIssue(VALIDATION_TEXT.SKU_MANY(line.channel_sku_code, candidates.map((c) => c.pepCode).join(', ')));
  const mapped = candidates.length === 1 ? candidates[0] : null;
  const mappedSku = mapped ? master.skus.get(matchKey(mapped.pepCode)) : undefined;
  // a freebie (_F, 2026-11-30): the base code is the SKU that ships; the _F row itself may be inactive
  const freebie = !!mapped && FREEBIE.SUFFIX_RE.test(mapped.pepCode);
  const base = freebie && mapped ? freebieBaseOf(mapped.pepCode, mappedSku, master.skus) : '';
  const sku = freebie ? master.skus.get(matchKey(base)) : mappedSku;
  if (freebie && mapped && !sku) skuIssue(VALIDATION_TEXT.FREEBIE_BASE_MISSING(mapped.pepCode, base));
  // a PEP SKU switched off on the Masters page (2026-10-28): the line goes to review (values still filled below)
  if (sku && sku.isActive === false) skuIssue(VALIDATION_TEXT.SKU_INACTIVE(sku.pepCode));

  // The PO's unit price and line value, with tax.
  const landing = num(line.landing_rate);
  const unitCost = num(line.unit_cost);
  const lineTotal = num(line.line_total);
  const gst = num(line.gst) ?? num(sku?.gstTaxType);
  let poUnit: number | null = null;
  let poValue: number | null = null;
  if (landing !== null) {
    poUnit = landing;
    poValue = lineTotal ?? (chargedQty === null ? null : chargedQty * landing);
  } else if (unitCost !== null) {
    // An unmapped SKU has no master GST; its SKU_NOT_MAPPED issue already explains the missing price.
    if (gst === null) {
      if (mapped) add(validationIssue(ISSUE_TYPE.OTHER, { field: ISSUE_FIELDS.GST, lineNo }, `${where}: ${VALIDATION_TEXT.GST_MISSING(mapped.pepCode)}`));
    } else {
      poUnit = unitCost * (1 + gst / 100);
      poValue = lineTotal !== null ? lineTotal * (1 + gst / 100) : chargedQty === null ? null : chargedQty * poUnit;
    }
  } else if (MASTER_PRICE_CHANNELS.includes(channel)) {
    // The channel sends no price (Amazon): our master rate is the PO's price (none yet = the SKU / rate issue says why)
    const masterRate = mapped?.rateAfterMargin ?? null;
    if (masterRate !== null) {
      poUnit = masterRate;
      poValue = chargedQty === null ? null : chargedQty * masterRate;
    }
  } else if (!OUR_PRICE_ONLY_CHANNELS.includes(channel)) {
    add(validationIssue(ISSUE_TYPE.OTHER, { field: ISSUE_FIELDS.UNIT_PRICE, lineNo }, `${where}: ${VALIDATION_TEXT.PRICE_MISSING}`));
  }
  out.poUnitPrice = orEmpty(poUnit);
  out.poLineValue = orEmpty(poValue);

  if (!mapped) return out;
  out.pepCode = mapped.pepCode;
  out.punchCode = freebie ? base : punchCodeOf(mapped.pepCode, sku, master.skus);
  out.channelSkuId = String(mapped.id);
  out.skuName = (freebie ? mappedSku?.productName : undefined) ?? sku?.productName ?? mapped.productName ?? '';
  // master_skus keeps "0" for "no brand" (all combos): then the channel SKU row's brand (user, 2026-10-26).
  out.brandName = [sku?.brandName, mapped.brandName].map((b) => b?.trim() ?? '').find((b) => !NO_BRAND.includes(b)) ?? '';

  if (freebie) {
    // the PO's own token price and MRP (PEPIMS did the same); our rate only when the PO prints no price
    out.freebie = true;
    const poMrp = num(line.channel_mrp);
    out.ourMrp = orEmpty(poMrp);
    out.masterMrp = orEmpty(mapped.mrp ?? sku?.mrp ?? null);
    const unit = poUnit ?? mapped.rateAfterMargin;
    out.ourRate = unit === null ? '' : Math.max(round2(unit), FREEBIE.MIN_UNIT_PRICE);
    out.masterRate = orEmpty(mapped.rateAfterMargin);
    if (unit === null) add(validationIssue(ISSUE_TYPE.OTHER, { field: ISSUE_FIELDS.RATE, lineNo }, `${where}: ${VALIDATION_TEXT.SKU_NO_RATE(mapped.pepCode)}`));
    return out;
  }

  // MRP: the PO's vs ours (the channel's row, else master_skus).
  const ourMrp = mapped.mrp ?? sku?.mrp ?? null;
  const poMrp = num(line.channel_mrp);
  out.ourMrp = orEmpty(ourMrp);
  out.masterMrp = orEmpty(ourMrp);
  if (ourMrp !== null && poMrp !== null && Math.abs(round2(poMrp - ourMrp)) > tolerance.mrpPerSku) {
    // decided by the reviewer (price check): no issue; the channel's MRP goes on this PO when chosen
    if (choice.mrp) {
      out.mrpFrom = choice.mrp;
      if (choice.mrp === PRICE_CHOICE.CHANNEL) out.ourMrp = round2(poMrp);
    } else add(validationIssue(ISSUE_TYPE.MRP_MISMATCH, { field: ISSUE_FIELDS.MRP, lineNo, expected: ourMrp, actual: poMrp }, where, poMrp, ourMrp, tolerance.mrpPerSku));
  }

  // Price: the PO's unit price vs our rate_after_margin.
  const rate = mapped.rateAfterMargin;
  out.ourRate = orEmpty(rate);
  out.masterRate = orEmpty(rate);
  if (rate === null) add(validationIssue(ISSUE_TYPE.OTHER, { field: ISSUE_FIELDS.RATE, lineNo }, `${where}: ${VALIDATION_TEXT.SKU_NO_RATE(mapped.pepCode)}`));
  else if (poUnit !== null && Math.abs(round2(poUnit - rate)) > tolerance.pricePerSku) {
    if (choice.price) {
      out.priceFrom = choice.price;
      if (choice.price === PRICE_CHOICE.CHANNEL) out.ourRate = round2(poUnit);
    } else add(validationIssue(ISSUE_TYPE.PRICE_MISMATCH, { field: ISSUE_FIELDS.UNIT_PRICE, lineNo, expected: rate, actual: round2(poUnit) }, where, round2(poUnit), rate, tolerance.pricePerSku));
  }
  return out;
};

/** The code a freebie (_F) is punched with: its final_pep_code when that is an active code without _F, else the code
 *  minus _F (spelled as our master has it). */
const freebieBaseOf = (pepCode: string, sku: MasterSku | undefined, skus: Map<string, MasterSku>): string => {
  const final = sku?.finalPepCode?.trim() ?? '';
  const byFinal = final && !FREEBIE.SUFFIX_RE.test(final) ? skus.get(matchKey(final)) : undefined;
  if (byFinal && byFinal.isActive !== false) return byFinal.pepCode;
  const stripped = pepCode.replace(FREEBIE.SUFFIX_RE, '');
  return skus.get(matchKey(stripped))?.pepCode ?? stripped;
};

/** Runs every check on one PO. `master` is null when the channel is not configured. */
export const validatePo = async (
  po: ProcessedPo,
  master: ChannelMasterData | null,
  now = new Date(),
  overrides: ReviewOverrides = {},
): Promise<ValidationResult> => {
  const channel = po.channel_name as ChannelName;
  const issues: ValidationIssue[] = [];
  const result = (location: ValidatedLocation | null, lines: ValidatedLine[], totals: ValidationResult['totals']): ValidationResult => ({
    channel,
    channelDisplayName: master?.channel.displayName ?? '',
    poNumber: po.po_number,
    status: issues.length ? VALIDATION_STATUS.NEEDS_REVIEW : VALIDATION_STATUS.VALID,
    issues,
    location,
    lines,
    totals,
    validatedAt: now.toISOString(),
  });
  const noTotals = { poValue: '' as Num, ourValue: '' as Num, difference: '' as Num };

  if (!master) {
    issues.push(validationIssue(ISSUE_TYPE.OTHER, { field: ISSUE_FIELDS.CHANNEL }, VALIDATION_TEXT.CHANNEL_NOT_CONFIGURED(po.channel_name)));
    return result(null, [], noTotals);
  }

  // OCR completeness: without a PO number or lines nothing else can be checked properly.
  if (!po.po_number) issues.push(validationIssue(ISSUE_TYPE.OCR_ISSUE, { field: ISSUE_FIELDS.PO_NUMBER }, VALIDATION_TEXT.OCR_NO_PO_NUMBER));
  if (!po.line_items.length) issues.push(validationIssue(ISSUE_TYPE.OCR_ISSUE, { field: ISSUE_FIELDS.LINE_ITEMS }, VALIDATION_TEXT.OCR_NO_LINES));

  // PO-level checks.
  if (po.needs_review) issues.push(validationIssue(ISSUE_TYPE.OTHER, { field: ISSUE_FIELDS.PO_TYPE }, VALIDATION_TEXT.FOC_REVIEW((po.review_reasons ?? []).join(', '))));
  if (po.revised) issues.push(validationIssue(ISSUE_TYPE.OTHER, { field: ISSUE_FIELDS.REVISED }, VALIDATION_TEXT.REVISED(po.revision_of)));
  if (po.po_number && (await master.poExists(po.po_number))) {
    issues.push(validationIssue(ISSUE_TYPE.DUPLICATE_PO, { field: ISSUE_FIELDS.PO_NUMBER, actual: po.po_number }, master.channel.displayName, po.po_number));
  }
  const today = todayIst(now);
  if (po.expiry_date && po.expiry_date < today) {
    issues.push(validationIssue(ISSUE_TYPE.PO_EXPIRED, { field: ISSUE_FIELDS.EXPIRY_DATE, actual: po.expiry_date }, po.expiry_date, today));
  }
  let location = findLocation(po, master, issues, overrides.locationId);
  // the reviewer's warehouse for this PO (facility selection): an active one, else the master's stays
  if (location && overrides.facilityCode && overrides.facilityCode !== location.facilityCode) {
    const picked = master.facilities.find(overrides.facilityCode);
    if (picked?.isActive) location = { ...location, masterFacilityCode: location.facilityCode, facilityCode: picked.code, facilityId: picked.id };
  }
  // Billed to one of our warehouses, mapped to another (2026-11-06): review (ADDRESS_MISMATCH, the reviewer decides)
  // a channel whose own-GSTIN reading is new (Flipkart Qcom) is checked only with its facility switch on (2026-12-24)
  const checkAddress = !FACILITY_PICK.CHECK_ONLY_WHEN_ON.includes(channel) || !!master.facilityPick;
  const wrongWarehouse = location && checkAddress ? addressMismatch(po, channel, location, master) : null;
  if (wrongWarehouse) issues.push(wrongWarehouse);
  // The location's Uniware channel differs from the channel's own location sheet (Myntra, 2026-11-03): review (OTHER)
  const expectedUniware = location ? EXPECTED_UNIWARE_CHANNEL[channel]?.[location.locationCode] : undefined;
  if (location && expectedUniware && location.uniwareChannel !== expectedUniware) {
    issues.push(validationIssue(ISSUE_TYPE.OTHER, { field: ISSUE_FIELDS.CHANNEL }, VALIDATION_TEXT.UNIWARE_CHANNEL_DIFFERS(location.locationCode, location.uniwareChannel, expectedUniware)));
  }

  // Line checks.
  const lines = po.line_items.map((l) => {
    const key = String(l.line_no);
    return validateLine(l, master, channel, issues, overrides.pepCodeByLine?.get(key), { price: overrides.priceFromByLine?.get(key), mrp: overrides.mrpFromByLine?.get(key) });
  });

  // PO total: only when every line is mapped and priced; otherwise the line issues already explain why.
  const tolerance = CHANNEL_TOLERANCES[channel];
  const priced = lines.filter((l) => l.poLineValue !== '' && l.ourRate !== '' && l.chargedQty !== '');
  if (priced.length !== lines.length) {
    return result(location, lines, noTotals);
  }
  const poValue = round2(priced.reduce((s, l) => s + (l.poLineValue as number), 0));
  // a freebie line counts at the PO's own value on both sides (its punch price is rounded up to Rs 0.01)
  const ourValue = round2(priced.reduce((s, l) => s + (l.freebie ? (l.poLineValue as number) : (l.chargedQty as number) * (l.ourRate as number)), 0));
  const difference = round2(poValue - ourValue);
  const allowed = poTotalAllowed(tolerance, ourValue);
  // Lines the reviewer kept at OUR price (price check) explain their part of the difference: only the rest counts.
  const explained = round2(priced.reduce((s, l) => s + (l.priceFrom === PRICE_CHOICE.OURS ? (l.chargedQty as number) * ((l.poUnitPrice as number) - (l.ourRate as number)) : 0), 0));
  if (Math.abs(round2(difference - explained)) > allowed) {
    issues.push(validationIssue(ISSUE_TYPE.TOTAL_MISMATCH, { field: ISSUE_FIELDS.PO_VALUE, expected: ourValue, actual: poValue }, poValue, ourValue, allowed));
  }
  return result(location, lines, { poValue, ourValue, difference });
};
