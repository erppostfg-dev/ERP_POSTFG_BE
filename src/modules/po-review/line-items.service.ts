import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, ISSUE_STATUS, LINE_ITEMS, PO_VERIFY_STATE, UPLOAD_STATUS } from '../../constants';
import { DetailsChannel, DetailsPurchaseOrder, MasterFacility, MasterPincode, MasterPurchaseOrder, MasterSku, PoIssue, PoUpload } from '../../entities';
import { appError } from '../../utils/AppError';
import { readS3Json } from '../email-intake/s3-mirror.service';
import { verifyStates } from '../po-verify/po-verify.service';
import { Num, ProcessedLine, ProcessedPo } from '../po-processing/common/processed-po';
import { discontinuedCodes } from '../masters/sku-shared-fields';

/*
 * Line items download (user, 2026-10-26): every line of the ticked processed POs, one row per line, for the screen to
 * save as CSV or Excel. Reads only (nothing is marked, the Uniware hand-off is untouched).
 *   DB: details_purchase_orders (what was saved: our SKU, qty, GMV, PO value) + the PO header + its verification.
 *   S3: the JSON the PO was saved from (master.document: corrected.json after a review, else processed.json) for what
 *       the DB does not keep (EAN, channel MRP, landing rate, unit cost, HSN, GST, free qty...). Joined on position:
 *       srNo N = line_items[N - 1] (po-save poRows numbers the validated lines, one per PO line, in order).
 * A PO whose JSON cannot be read still gives its DB lines (S3 columns empty, s3Missing = true), so one bad file never
 * blocks the download.
 */

export interface LineItemRow {
  uploadId: string;
  poNumber: string | null;
  poDate: string | null;
  channel: string | null;
  location: string | null;
  facility: string | null;
  saleOrderCode: string | null;
  processedAt: string | null;
  srNo: string | null;
  lineNo: Num | null;
  pepSkuCode: string | null;
  channelSkuCode: string | null;
  ean: string | null;
  skuName: string | null;
  description: string | null;
  brand: string | null;
  hsn: string | null;
  qty: number | null;
  freeQty: Num | null;
  channelMrp: Num | null;
  /** Our MRP and rate as saved: GMV / qty and PO value / charged qty. */
  ourMrp: number | null;
  ourRate: number | null;
  landingRate: Num | null;
  unitCost: Num | null;
  gstPercent: Num | null;
  lineTotal: Num | null;
  margin: Num | null;
  gmv: number | null;
  poValue: number | null;
  /** True only when the PO was verified (Verify & approve); false otherwise (user, 2026-10-26: just True / False). */
  isVerified: boolean;
  s3Missing: boolean;
  /** 2026-12-17: the SKU is Discontinued in the shared SKU list (a label only). */
  discontinued: boolean;
  // ---- Finance verification file (2026-12-22, PM): every column filled; rules in financeTax() ----
  /** The Uniware customer code the sale order was made for. */
  uniwareCustomerCode: string | null;
  /** Our warehouse's state (master_facilities.state; null = not filled in the warehouse master). */
  fromState: string | null;
  /** The delivery location's state (its own state, else its pincode's state; null = neither known). */
  toState: string | null;
  /** GST % used for the split: our PEP SKU master's GST, else the PO line's. */
  taxPercent: number | null;
  /** Percent: IGST = the full rate when the two states differ; CGST + SGST = half each in the same state; null = unknown. */
  cgst: number | null; sgst: number | null; igst: number | null;
  /** Our price per unit (what the sale order bills: PO value / charged qty, with GST) and without GST. */
  puWithTax: number | null; puWithoutTax: number | null;
  /** PO value of the line with GST (as saved) and without GST. */
  poValueWithTax: number | null; poValueWithoutTax: number | null;
  /** What could not be filled (state missing, GST unknown ...): shown in the file so Finance knows why a cell is empty. */
  gaps: string[];
}

const round2 = (x: number) => Math.round(x * 100) / 100;
/** A state name compared loosely (case, spaces, dots, '&' / 'and'). */
const stateKey = (s: string | null | undefined): string => (s ?? '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');
/** The PEP SKU master's GST text ('18', '05', '2.5') as a number; null = not set. */
const gstOf = (v: string | null | undefined): number | null => {
  const n = Number(String(v ?? '').trim());
  return v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(n) && n >= 0 && n <= 40 ? n : null;
};
/**
 * Finance verification columns (2026-12-22, PM): IGST = the full GST % when our warehouse and the delivery are in different
 * states; CGST + SGST = half each when they are in the same state. PU w/ Tax = our billed price per unit (PO value / charged
 * qty); w/o Tax = that / (1 + GST %). Anything unknown stays null and is named in `gaps`. PURE.
 */
export const financeTax = (a: { fromState: string | null; toState: string | null; gst: number | null; poValue: number | null; chargedQty: number }) => {
  const gaps: string[] = [];
  if (!a.fromState) gaps.push('Warehouse state missing');
  if (!a.toState) gaps.push('Delivery state missing');
  if (a.gst === null) gaps.push('GST % unknown');
  const same = a.fromState && a.toState ? stateKey(a.fromState) === stateKey(a.toState) : null;
  const g = a.gst;
  const split = g === null || same === null ? { cgst: null, sgst: null, igst: null }
    : same ? { cgst: round2(g / 2), sgst: round2(g / 2), igst: 0 } : { cgst: 0, sgst: 0, igst: g };
  const puWithTax = a.poValue === null || a.chargedQty <= 0 ? null : round2(a.poValue / a.chargedQty);
  const off = (v: number | null) => (v === null || g === null ? null : round2(v / (1 + g / 100)));
  return { ...split, puWithTax, puWithoutTax: off(puWithTax), poValueWithTax: a.poValue, poValueWithoutTax: off(a.poValue), gaps };
};
const per = (total: number | null, units: number): number | null => (total === null || !units ? null : round2(total / units));
const numOrNull = (v: Num | undefined): number => (typeof v === 'number' ? v : Number(v) || 0);

/** Runs fn over items, at most `limit` at a time, results in the same order. */
const inBatches = async <T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

const readPo = async (url: string | null): Promise<ProcessedPo | undefined> => {
  if (!url) return undefined;
  try {
    return await readS3Json<ProcessedPo>(url);
  } catch {
    return undefined;
  }
};

/** The line rows of the given processed POs, in the order asked, each PO's lines by srNo. */
export const lineItems = async (ids: string[]): Promise<LineItemRow[]> => {
  if (!ids.length) throw appError(ERROR_CODES.UPLOAD_IDS_REQUIRED);
  if (ids.length > LINE_ITEMS.MAX_IDS) throw appError(ERROR_CODES.LINE_ITEMS_TOO_MANY, LINE_ITEMS.MAX_IDS);

  const uploads = await AppDataSource.getRepository(PoUpload).findBy({ id: In(ids) });
  const ok = uploads.filter((u) => u.status === UPLOAD_STATUS.COMPLETED && u.poUid);
  const bad = ids.filter((id) => !ok.some((u) => String(u.id) === id));
  if (bad.length) throw appError(ERROR_CODES.LINE_ITEMS_NOT_PROCESSED, bad.join(', '));

  const poUids = ok.map((u) => u.poUid!);
  const [masters, details] = await Promise.all([
    AppDataSource.getRepository(MasterPurchaseOrder).findBy({ uid: In(poUids) }),
    AppDataSource.getRepository(DetailsPurchaseOrder).findBy({ shipmentOrderId: In(poUids) }),
  ]);
  const masterOf = new Map(masters.map((m) => [String(m.uid), m]));
  const linesOf = new Map<string, DetailsPurchaseOrder[]>();
  for (const d of details) linesOf.set(String(d.shipmentOrderId), [...(linesOf.get(String(d.shipmentOrderId)) ?? []), d]);

  const ordered = ids.map((id) => ok.find((u) => String(u.id) === id)!);
  const verify = new Map((await verifyStates(ids)).items.map((v) => [v.uploadId, v.state === PO_VERIFY_STATE.VERIFIED]));
  const discontinued = await discontinuedCodes();
  // Finance columns: warehouse state, delivery location (customer code, state, pincode -> state), our SKU GST: 4 small reads
  const facilityIds = [...new Set(masters.map((m) => m.facilityId).filter((x): x is number => x !== null))];
  const facilityCodes = [...new Set(masters.map((m) => m.facility).filter((x): x is string => !!x))];
  const locationIds = [...new Set(masters.map((m) => m.locationId).filter((x): x is string => !!x))];
  const skuCodes = [...new Set(details.map((d) => d.skuCode).filter((x): x is string => !!x))];
  const [facilities, locations, skus] = await Promise.all([
    facilityIds.length || facilityCodes.length
      ? AppDataSource.getRepository(MasterFacility).find({ select: { id: true, code: true, state: true }, where: [...(facilityIds.length ? [{ id: In(facilityIds) }] : []), ...(facilityCodes.length ? [{ code: In(facilityCodes) }] : [])] })
      : Promise.resolve([] as MasterFacility[]),
    locationIds.length
      ? AppDataSource.getRepository(DetailsChannel).find({ select: { id: true, consigneeState: true, consigneePinCode: true, uniwareCustomerCode: true }, where: { id: In(locationIds) } })
      : Promise.resolve([] as DetailsChannel[]),
    skuCodes.length
      ? AppDataSource.getRepository(MasterSku).find({ select: { pepCode: true, gstTaxType: true }, where: { pepCode: In(skuCodes) } })
      : Promise.resolve([] as MasterSku[]),
  ]);
  const pins = [...new Set(locations.map((l) => l.consigneePinCode?.trim()).filter((x): x is string => !!x && /^\d{6}$/.test(x)))];
  const pinState = new Map((pins.length ? await AppDataSource.getRepository(MasterPincode).find({ select: { pincode: true, state: true }, where: { pincode: In(pins) } }) : []).map((p) => [p.pincode, p.state]));
  const facById = new Map(facilities.map((f) => [f.id, f]));
  const facByCode = new Map(facilities.map((f) => [f.code, f]));
  const locById = new Map(locations.map((l) => [String(l.id), l]));
  const gstBySku = new Map(skus.map((s) => [s.pepCode.toLowerCase(), gstOf(s.gstTaxType)]));
  // The PO's own JSON from S3, a few at a time (the slow part).
  const files = await inBatches(ordered, LINE_ITEMS.S3_PARALLEL, (u) => {
    const m = masterOf.get(String(u.poUid));
    const processed = u.ocrResult?.processed_json;
    return readPo(m?.document ?? (typeof processed === 'string' ? processed : null));
  });

  return ordered.flatMap((u, i) => {
    const m = masterOf.get(String(u.poUid));
    const po = files[i];
    const lines = (linesOf.get(String(u.poUid)) ?? []).sort((a, b) => Number(a.srNo) - Number(b.srNo));
    const fac = (m?.facilityId !== null && m?.facilityId !== undefined ? facById.get(m.facilityId) : undefined) ?? (m?.facility ? facByCode.get(m.facility) : undefined);
    const loc = m?.locationId ? locById.get(String(m.locationId)) : undefined;
    const fromState = fac?.state?.trim() || null;
    const toState = loc?.consigneeState?.trim() || (loc?.consigneePinCode ? pinState.get(loc.consigneePinCode.trim()) ?? null : null);
    return lines.map((d): LineItemRow => {
      const l: ProcessedLine | undefined = po?.line_items?.[Number(d.srNo) - 1];
      const qty = d.qty ?? 0;
      const gst = (d.skuCode ? gstBySku.get(d.skuCode.toLowerCase()) ?? null : null) ?? (l?.gst === undefined || l?.gst === null || l?.gst === '' ? null : gstOf(String(l.gst)));
      const tax = financeTax({ fromState, toState, gst, poValue: d.poValue, chargedQty: qty - numOrNull(l?.free_qty) });
      return {
        uploadId: String(u.id),
        poNumber: m?.poNumber ?? u.poNumber,
        poDate: m?.poDate ?? null,
        channel: m?.channel ?? u.channel,
        location: m?.location ?? null,
        facility: m?.facility ?? null,
        saleOrderCode: m?.orderNo1 ?? null,
        processedAt: u.completedAt ? u.completedAt.toISOString() : null,
        srNo: d.srNo,
        lineNo: l?.line_no ?? null,
        pepSkuCode: d.skuCode,
        channelSkuCode: d.channelSkuCode ?? l?.channel_sku_code ?? null,
        ean: l?.ean ?? null,
        skuName: d.skuName,
        description: l?.description ?? null,
        brand: d.brandName,
        hsn: l?.hsn ?? null,
        qty: d.qty,
        freeQty: l?.free_qty ?? null,
        channelMrp: l?.channel_mrp ?? null,
        ourMrp: per(d.gmv, qty),
        ourRate: per(d.poValue, qty - numOrNull(l?.free_qty)),
        landingRate: l?.landing_rate ?? null,
        unitCost: l?.unit_cost ?? null,
        gstPercent: l?.gst ?? null,
        lineTotal: l?.line_total ?? null,
        margin: l?.margin ?? null,
        gmv: d.gmv,
        poValue: d.poValue,
        isVerified: verify.get(String(u.id)) ?? false,
        s3Missing: !po,
        discontinued: !!d.skuCode && discontinued.has(d.skuCode.toLowerCase()),
        uniwareCustomerCode: m?.customerCode ?? loc?.uniwareCustomerCode ?? null,
        fromState, toState, taxPercent: gst,
        ...tax,
      };
    });
  });
};

// ---- In Review POs (2026-11-03, user: "the same download in review, with a column of each line's issues") ----------

/** One line of a PO in review, as read (processed.json) + its open issues; PO-level issues on every line of that PO. */
export interface ReviewLineItemRow {
  uploadId: string;
  poNumber: string | null;
  poDate: string | null;
  channel: string | null;
  receivedAt: string | null;
  lineNo: Num | null;
  channelSkuCode: string | null;
  ean: string | null;
  description: string | null;
  hsn: string | null;
  qty: Num | null;
  freeQty: Num | null;
  channelMrp: Num | null;
  landingRate: Num | null;
  unitCost: Num | null;
  gstPercent: Num | null;
  lineTotal: Num | null;
  /** This line's open issues: type + what the check said. */
  issues: { type: string; details: string | null }[];
  /** The PO's open issues not tied to a line (location, total, expired ...), repeated on each of its lines. */
  poIssues: { type: string; details: string | null }[];
  s3Missing: boolean;
}

export const reviewLineItems = async (ids: string[]): Promise<ReviewLineItemRow[]> => {
  if (!ids.length) throw appError(ERROR_CODES.UPLOAD_IDS_REQUIRED);
  if (ids.length > LINE_ITEMS.MAX_IDS) throw appError(ERROR_CODES.LINE_ITEMS_TOO_MANY, LINE_ITEMS.MAX_IDS);
  const uploads = await AppDataSource.getRepository(PoUpload).find({
    select: { id: true, status: true, poNumber: true, poDate: true, channel: true, emailReceivedAt: true, createdAt: true, ocrResult: true },
    where: { id: In(ids) },
  });
  const ok = uploads.filter((u) => u.status === UPLOAD_STATUS.NEEDS_REVIEW);
  const bad = ids.filter((id) => !ok.some((u) => String(u.id) === id));
  if (bad.length) throw appError(ERROR_CODES.LINE_ITEMS_NOT_IN_REVIEW, bad.join(', '));
  const open = await AppDataSource.getRepository(PoIssue).find({
    select: { uploadId: true, lineNo: true, issueType: true, details: true },
    where: { uploadId: In(ids), status: ISSUE_STATUS.OPEN },
    order: { id: 'ASC' },
  });
  const ordered = ids.map((id) => ok.find((u) => String(u.id) === id)!);
  const files = await inBatches(ordered, LINE_ITEMS.S3_PARALLEL, (u) => {
    const url = u.ocrResult?.processed_json;
    return readPo(typeof url === 'string' ? url : null);
  });
  return ordered.flatMap((u, i) => {
    const po = files[i];
    const mine = open.filter((x) => String(x.uploadId) === String(u.id));
    const poIssues = mine.filter((x) => x.lineNo === null).map((x) => ({ type: x.issueType, details: x.details }));
    const base = {
      uploadId: String(u.id), poNumber: u.poNumber ?? po?.po_number ?? null, poDate: u.poDate ? String(u.poDate) : po?.po_date || null,
      channel: u.channel, receivedAt: (u.emailReceivedAt ?? u.createdAt)?.toISOString() ?? null, poIssues, s3Missing: !po,
    };
    const lines = po?.line_items ?? [];
    if (!lines.length) {
      return [{ ...base, lineNo: null, channelSkuCode: null, ean: null, description: null, hsn: null, qty: null, freeQty: null, channelMrp: null,
        landingRate: null, unitCost: null, gstPercent: null, lineTotal: null, issues: [] }];
    }
    return lines.map((l): ReviewLineItemRow => ({
      ...base,
      lineNo: l.line_no, channelSkuCode: l.channel_sku_code || null, ean: l.ean || null, description: l.description || null, hsn: l.hsn || null,
      qty: l.qty, freeQty: l.free_qty, channelMrp: l.channel_mrp, landingRate: l.landing_rate, unitCost: l.unit_cost, gstPercent: l.gst,
      lineTotal: l.line_total,
      issues: mine.filter((x) => x.lineNo !== null && String(x.lineNo) === String(l.line_no)).map((x) => ({ type: x.issueType, details: x.details })),
    }));
  });
};
