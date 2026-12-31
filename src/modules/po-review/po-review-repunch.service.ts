import { applyBulkChange, applyBulkChannel, bulkChannelOf, BulkChangeLine, bulkUniwareChannels, knownSpelling } from '../bulk-orders/bulk-process.service';
import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import {
  ACCEPTABLE_ISSUE_TYPES,
  SO_CANCEL_STATUS,
  type SoCancelStatus,
  ChannelName,
  ERROR_CODES,
  FACILITY_PICK,
  FACILITY_SOURCE,
  LOG_SOURCE,
  PO_ACTIVE_STATUS,
  PO_REVIEW_REMARK_MAX,
  PO_VERIFY_ACTION,
  PRICE_CHOICE,
  REPUNCH,
  REPUNCH_REASON_LABEL,
  RepunchReason,
  REVIEW_FIX_FIELD,
  REVIEW_SUBMISSION_STATUS,
  REVIEW_SUBMISSION_TYPE,
  SHIPMENT_LOG_ACTION,
  SHIPMENT_LOG_SOURCE,
  SO_ACTION,
  TABLES,
  UPLOAD_SOURCE,
  UPLOAD_STATUS,
SoSettings, SO_REASON_LABEL, SoApproval, SoReason, soReasonsFor, SO_SWITCH, SoSwitchPlan, } from '../../constants';
import {
  DetailsPurchaseOrder,
  MasterPurchaseOrder,
  PoFacilityException,
  PoReviewSubmission,
  PoUpload,
  PoVerification,
  ReviewFixes,
  ShipmentLog,
  User,
} from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { readS3Json, readS3Text, siblingS3Url, writeS3Text } from '../email-intake/s3-mirror.service';
import { flushChanges } from '../po-overview/po-overview.live';
import { Num, ProcessedPo } from '../po-processing/common/processed-po';
import { csvOf, poRows } from '../po-pipeline/po-save.service';
import { issueKey } from '../po-pipeline/po-uploads.service';
import { ChannelMasterData, MasterDataReader, matchKey } from '../po-validation/master-data';
import { todayIst, validatePo, ValidationResult } from '../po-validation/validate-po';
import { Actor, corrected, LineCorrection, rejectSubmission, ResubmitResult } from './po-review-actions.service';
import { bumpReview } from './po-review.live';
import { PoReviewLocation, PoReviewSkuOption, skuOptionsOf, toLocation } from './po-review.service';
import { getSoSettings } from '../so-actions/so-settings';
import { autoCreateRepunched } from '../so-actions/so-auto-create';
import { bulkFollow, cancelStatuses, kickSoCancel, recordUniwareCancel, rejectSoRequest, returnSoRequest, soActionOf } from '../so-actions/so-cancel.service';
import { newApproval, notifyAsked, readStage, StageResult } from '../so-actions/so-stage';
import { SoUniwareState, soReady } from '../so-actions/so-state';
import { trySwitchFacility } from '../so-actions/so-switch';

/** A reason's words: the re-punch v2 list (2026-12-23) or the older list of requests made before it. */
const reasonLabel = (r: string): string => SO_REASON_LABEL[r as SoReason] ?? REPUNCH_REASON_LABEL[r as RepunchReason] ?? r;

/*
 * Re-punch a processed PO's sale order (user 2026-11-03): the sale order failed in Uniware (Uniware error, SKU not
 * found, wrong location, cancellation revert ...), so it must go in again under a NEW code: the same code + _1, _2 ...
 * up to REPUNCH.MAX, added here (never typed). The person may also change what goes in: the location, and per line the
 * SKU, qty, sale price, MRP, or remove the line (no new lines). The SAME checks as review run on the result; acceptable
 * issues (expired PO, total off ...) are accepted with a remark. 2026-12-28: also the warehouse, apart from the location
 * (this PO only, any active one); nothing picked = the warehouse the PO ships from now stays (a changed location brings its own).
 *   GET  /po-review/:uploadId/repunch         the sale order now (lines, location), the next code, history, choices.
 *   POST /po-review/:uploadId/repunch/check   what the edits give (lines, totals, issues), nothing saved.
 *   POST /po-review/:uploadId/repunch         -> po_review_submissions row (type approval, pending, fixes.repunch):
 *        the Approvals page shows it as kind "repunch". Nothing else changes until it is approved.
 *   approve: checks again; the SAME saved PO (uid) gets the new code, header values and lines (what it was before is
 *        kept in S3 repunch_<n>.json, the old CSV too), a new Uniware CSV, and is back to "Pending download"; a verified
 *        PO stays verified only when the code alone changed (verification counts for the code it was done on). No longer passing -> the request is closed as returned, nothing changed.
 *   reject: the request is closed; the PO stays exactly as it was.
 * Built from processed.json + the corrections that made the current sale order (the approval that saved it), so
 * every earlier review fix and re-punch carries over. No new table: the submission rows are the history.
 */

export interface RepunchLineEdit {
  lineNo: string;
  pepCode?: string;
  qty?: number;
  /** The sale order price with tax (Uniware Selling Price). */
  rate?: number;
  mrp?: number;
}

/** An issue accepted as it is, by what it is (re-punch issues are not po_issues rows). */
export interface RepunchAccept {
  type: string;
  lineNo: string | null;
  field: string | null;
  remark: string;
}

export interface RepunchBody {
  reason: SoReason;
  note: string;
  locationId?: string;
  /** Ship from this active warehouse (2026-12-28), not the location's. */
  facilityCode?: string;
  /** Bulk orders (2026-12-31): send it on this Uniware channel. */
  uniwareChannel?: string;
  lines: RepunchLineEdit[];
  removeLines: string[];
  accept: RepunchAccept[];
}

/** What makes a sale order from processed.json: stored on the submission (`changes`) and replayed on approval. */
interface Plan {
  locationId?: string;
  /** The warehouse the sale order ships from. */
  facilityCode?: string;
  lines: LineCorrection[];
  removeLines: string[];
  accept: RepunchAccept[];
}
interface StoredPlan extends Plan {
  repunch: true;
  reason: string;
  note: string | null;
  fromPoUid: string;
  fromCode: string;
  toCode: string;
  attempt: number;
  /** Step 2: a bulk order's lines lowered / removed on approval. */
  bulkChange?: BulkChangeLine[];
  /** 2026-12-31: a bulk order's Uniware channel changed on approval. */
  channelChange?: { from: string; to: string };
  /** Step 3: only the warehouse changes on an order still CREATED in Uniware = try the facility switch first. */
  switchFacility?: SoSwitchPlan;
}

export interface RepunchLine {
  lineNo: string;
  channelSkuCode: string;
  description: string;
  pepCode: string;
  punchCode: string;
  skuName: string;
  qty: Num;
  rate: Num;
  mrp: Num;
  lineValue: Num;
  removed: boolean;
}

export interface RepunchIssue {
  type: string;
  field: string | null;
  lineNo: string | null;
  message: string;
  canAccept: boolean;
  accepted: boolean;
}

export interface RepunchResult {
  location: PoReviewLocation | null;
  /** The warehouse this result ships from (the location's own one unless another was picked). */
  shipFrom: string | null;
  lines: RepunchLine[];
  totals: ValidationResult['totals'];
  issues: RepunchIssue[];
}

const keyOf = (type: string, lineNo: string | number | null | undefined, field: string | null | undefined) =>
  issueKey(type, lineNo === null || lineNo === undefined || lineNo === '' ? null : Number(lineNo), field ?? null);

/** Saved POs of this channel + PO number other than the current one and the cancelled ones (Inactive / sent back). */
const otherLivePos = (channel: string, uid: string) => async (poNumber: string) =>
  (await AppDataSource.getRepository(MasterPurchaseOrder)
    .createQueryBuilder('o')
    .where('o.channel = :channel AND o.poNumber = :poNumber AND o.uid <> :uid', { channel, poNumber, uid })
    .andWhere('(o.statusActive IS NULL OR o.statusActive <> :inactive)', { inactive: PO_ACTIVE_STATUS.INACTIVE })
    .andWhere(`o.uid NOT IN (SELECT v.po_uid FROM ${TABLES.PO_VERIFICATIONS} v WHERE v.action = :sentBack AND v.po_uid IS NOT NULL)`, { sentBack: PO_VERIFY_ACTION.SENT_BACK })
    .getCount()) > 0;

/** The sale order as it is now: its corrections + the warehouse it ships from (picked in review / Processed, or the master's then). */
const currentPlan = async (upload: PoUpload, facility: string | null): Promise<Plan> => ({ ...(await savedPlan(upload)), facilityCode: facility ?? undefined });

/** The corrections that made the CURRENT sale order: the approval that saved it (review or re-punch), else none. */
const savedPlan = async (upload: PoUpload): Promise<Plan> => {
  const s = await AppDataSource.getRepository(PoReviewSubmission).findOne({
    where: { uploadId: upload.id, type: REVIEW_SUBMISSION_TYPE.APPROVAL, status: REVIEW_SUBMISSION_STATUS.APPROVED, poUid: upload.poUid ?? '' },
    order: { id: 'DESC' },
  });
  const c = (s?.changes ?? null) as (Partial<StoredPlan> & { lines?: LineCorrection[] }) | null;
  if (!s || !c) return { lines: [], removeLines: [], accept: [] };
  if (c.repunch) return { locationId: c.locationId, lines: c.lines ?? [], removeLines: c.removeLines ?? [], accept: c.accept ?? [] };
  // a review approval: its corrections, and the issues the reviewer accepted stay accepted
  return {
    locationId: c.locationId,
    lines: c.lines ?? [],
    removeLines: [],
    accept: (s.fixes?.issues ?? []).filter((i) => i.how === 'accepted').map((i) => ({ type: i.type, lineNo: i.lineNo, field: i.field, remark: i.remark ?? '' })),
  };
};

/** The current plan + this request's edits (a price / MRP typed here is the sale order's: the channel's value wins). */
const merged = (base: Plan, body: RepunchBody): Plan => {
  const by = new Map(base.lines.map((l) => [l.lineNo, { ...l }]));
  for (const e of body.lines) {
    const l: LineCorrection = by.get(e.lineNo) ?? { lineNo: e.lineNo };
    if (e.pepCode !== undefined) l.pepCode = e.pepCode;
    if (e.qty !== undefined) l.qty = e.qty;
    if (e.rate !== undefined) Object.assign(l, { rate: e.rate, priceFrom: PRICE_CHOICE.CHANNEL, updateMaster: undefined });
    if (e.mrp !== undefined) Object.assign(l, { mrp: e.mrp, mrpFrom: PRICE_CHOICE.CHANNEL, updateMaster: undefined });
    by.set(e.lineNo, l);
  }
  const accept = new Map(base.accept.map((a) => [keyOf(a.type, a.lineNo, a.field), a]));
  for (const a of body.accept) accept.set(keyOf(a.type, a.lineNo, a.field), a);
  return {
    locationId: body.locationId ?? base.locationId,
    // another location without a picked warehouse = that location's own warehouse
    facilityCode: body.facilityCode ?? (body.locationId ? undefined : base.facilityCode),
    lines: [...by.values()],
    removeLines: [...new Set([...base.removeLines, ...body.removeLines])],
    accept: [...accept.values()],
  };
};

interface Built {
  po: ProcessedPo;
  processedUrl: string;
  master: ChannelMasterData | null;
  fixedPo: ProcessedPo;
  v: ValidationResult;
  result: RepunchResult;
  open: RepunchIssue[];
  now: Date;
}

/** Validates the plan on processed.json exactly as review does; nothing is written. */
const build = async (upload: PoUpload, plan: Plan, po?: ProcessedPo): Promise<Built> => {
  const processedUrl = upload.ocrResult?.processed_json;
  const read = po ?? (typeof processedUrl === 'string' ? await readS3Json<ProcessedPo>(processedUrl) : undefined);
  if (!read || typeof processedUrl !== 'string') throw appError(ERROR_CODES.PROCESSED_JSON_MISSING, upload.id);
  const master = await new MasterDataReader(AppDataSource).forChannel(read.channel_name as ChannelName);
  const channel = master?.channel.displayName ?? read.channel_name;

  if (plan.locationId && !master?.locations.some((l) => String(l.id) === plan.locationId)) {
    throw appError(ERROR_CODES.LOCATION_NOT_IN_CHANNEL, plan.locationId, channel);
  }
  const lineNos = new Set(read.line_items.map((l) => String(l.line_no)));
  for (const no of [...plan.lines.map((l) => l.lineNo), ...plan.removeLines]) {
    if (!lineNos.has(no)) throw appError(ERROR_CODES.LINE_NOT_IN_PO, no);
  }
  for (const c of plan.lines) {
    if (c.pepCode !== undefined && !master?.skusByPep.has(matchKey(c.pepCode))) throw appError(ERROR_CODES.SKU_NOT_IN_MASTER, c.pepCode, channel);
  }
  const removed = new Set(plan.removeLines);
  const fixedPo = corrected(read, plan.lines);
  fixedPo.line_items = fixedPo.line_items.filter((l) => !removed.has(String(l.line_no)));
  if (!fixedPo.line_items.length) throw appError(ERROR_CODES.REPUNCH_NO_LINES);

  const pick = <T>(f: (l: LineCorrection) => T | undefined) =>
    new Map(plan.lines.flatMap((l): [string, T][] => { const x = f(l); return x === undefined ? [] : [[l.lineNo, x]]; }));
  const now = new Date();
  const live = master && upload.poUid ? { ...master, poExists: otherLivePos(master.channel.displayName, upload.poUid) } : master;
  const v = await validatePo(fixedPo, live, now, {
    locationId: plan.locationId,
    facilityCode: plan.facilityCode,
    pepCodeByLine: pick((l) => l.pepCode),
    priceFromByLine: pick((l) => l.priceFrom),
    mrpFromByLine: pick((l) => l.mrpFrom),
  });

  const accepted = new Set(plan.accept.map((a) => keyOf(a.type, a.lineNo, a.field)));
  const issues = v.issues.map((i): RepunchIssue => {
    const canAccept = ACCEPTABLE_ISSUE_TYPES.includes(i.type);
    return {
      type: i.type,
      field: i.field ?? null,
      lineNo: i.lineNo === '' || i.lineNo === undefined || i.lineNo === null ? null : String(i.lineNo),
      message: i.message,
      canAccept,
      accepted: canAccept && accepted.has(keyOf(i.type, i.lineNo, i.field)),
    };
  });
  const checked = new Map(v.lines.map((l) => [String(l.lineNo), l]));
  const loc = v.location ? master?.locations.find((d) => d.channelLocationCode === v.location!.locationCode && d.uniwareCustomerCode === v.location!.customerCode) : undefined;
  const lines = read.line_items.map((l): RepunchLine => {
    const c = checked.get(String(l.line_no));
    const qty = c ? c.qty : l.qty;
    const rate = c?.ourRate ?? '';
    return {
      lineNo: String(l.line_no),
      channelSkuCode: l.channel_sku_code,
      description: l.description,
      pepCode: c?.pepCode ?? '',
      punchCode: c?.punchCode || c?.pepCode || '',
      skuName: c?.skuName ?? '',
      qty,
      rate,
      mrp: c?.ourMrp ?? '',
      lineValue: c && c.chargedQty !== '' && rate !== '' ? Math.round(Number(c.chargedQty) * Number(rate) * 100) / 100 : '',
      removed: removed.has(String(l.line_no)),
    };
  });
  return {
    po: read, processedUrl, master, fixedPo, v, now,
    result: { location: loc ? toLocation(loc) : null, shipFrom: v.location?.facilityCode ?? null, lines, totals: v.totals, issues },
    open: issues.filter((i) => !i.accepted),
  };
};

/** Re-punch: the shared checks (so-state) + the re-punch limit. */
const ready = async (uploadId: string) => {
  const r = await soReady(uploadId);
  return { ...r, blocked: r.blocked ?? r.limit };
};

/** A bulk order's sale order is re-punched with the same lines and address (its rows come from the order, not a PO file). */
const isBulk = (u: Pick<PoUpload, 'source'>) => u.source === UPLOAD_SOURCE.BULK;
const EMPTY_RESULT: RepunchResult = { location: null, shipFrom: null, lines: [], totals: { poValue: '', ourValue: '', difference: '' }, issues: [] };
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The CSV of a bulk sale order with the new code in place of the old one (whole cells only). */
export const csvWithCode = (csv: string, from: string, to: string): string =>
  csv.replace(new RegExp(`(^|,|")${escapeRe(from)}(?=,|"|\\r?\\n|$)`, 'gm'), (_m, lead: string) => `${lead}${to}`);

/** The CSV with another value in its Channel column (every line). */
export const csvWithChannel = (csv: string, to: string): string => {
  const rows = csv.split(/(\r?\n)/);
  const cells = (line: string): string[] => {
    const out = [''];
    let quoted = false;
    for (const ch of line) {
      if (ch === '"') quoted = !quoted;
      if (ch === ',' && !quoted) out.push('');
      else out[out.length - 1] += ch;
    }
    return out;
  };
  const bare = (c: string) => c.replace(/^\uFEFF/, '').replace(/^"|"$/g, '').trim();
  const at = cells(rows[0] ?? '').findIndex((c) => bare(c) === 'Channel');
  if (at < 0) throw new Error('the sale order CSV has no Channel column');
  return rows.map((line, i) => (i === 0 || i % 2 || !line.trim() ? line : cells(line).map((c, k) => (k === at ? to : c)).join(','))).join('');
};

/** The channel a request asks for (null = none / the same); only a one-receiver bulk order can change it here. */
const channelChangeOf = async (upload: PoUpload, body: RepunchBody): Promise<{ from: string; to: string } | null> => {
  if (!body.uniwareChannel) return null;
  const from = isBulk(upload) ? await bulkChannelOf(String(upload.poUid)) : null;
  if (!from) throw appError(ERROR_CODES.REPUNCH_CHANNEL_FIXED);
  const to = knownSpelling(await bulkUniwareChannels(), body.uniwareChannel);
  return to === from ? null : { from, to };
};

/** Old -> new per line and the location, for the approver (only what this request changes). */
const diffOf = (before: Built, after: Built): Pick<ReviewFixes, 'location' | 'lines'> & { facility: { from: string | null; to: string } | null; removed: RepunchLine[] } => {
  const was = new Map(before.result.lines.map((l) => [l.lineNo, l]));
  const lines = after.result.lines
    .filter((l) => !l.removed)
    .map((l) => {
      const b = was.get(l.lineNo);
      const changes: { field: string; from: unknown; to: unknown }[] = [];
      const add = (field: string, from: string | number | undefined, to: string | number) => {
        if (String(from ?? '') !== String(to)) changes.push({ field, from: from === '' ? null : (from ?? null), to: to === '' ? null : to });
      };
      add(REVIEW_FIX_FIELD.SKU, b?.punchCode, l.punchCode);
      add(REVIEW_FIX_FIELD.QTY, b?.qty, l.qty);
      add(REVIEW_FIX_FIELD.RATE, b?.rate, l.rate);
      add(REVIEW_FIX_FIELD.MRP, b?.mrp, l.mrp);
      return { lineNo: l.lineNo, channelSku: l.channelSkuCode || null, description: l.description || null, changes };
    })
    .filter((l) => l.changes.length);
  const from = before.result.location?.locationCode ?? null;
  const to = after.result.location?.locationCode ?? null;
  const ship = after.result.shipFrom;
  return {
    location: from !== to ? { from, to } : null,
    facility: ship && ship !== before.result.shipFrom ? { from: before.result.shipFrom, to: ship } : null,
    lines,
    removed: after.result.lines.filter((l) => l.removed && !was.get(l.lineNo)?.removed),
  };
};

/** A picked warehouse must be an active one (validatePo would quietly keep the location's). */
const assertPicked = (body: RepunchBody, b: Built) => {
  if (body.facilityCode && b.v.location && b.v.location.facilityCode !== body.facilityCode) throw appError(ERROR_CODES.FACILITY_NOT_ACTIVE, body.facilityCode);
};

/** Shipped from another warehouse than the location's master one = one po_facility_exceptions row (analytics), as in Processed. */
const recordException = async (m: EntityManager, s: PoReviewSubmission, upload: PoUpload, plan: StoredPlan, v: ValidationResult, by: Actor) => {
  const f = s.fixes?.facility;
  if (!f || !v.location?.masterFacilityCode) return;
  await m.getRepository(PoFacilityException).insert({
    uploadId: upload.id, poUid: plan.fromPoUid, channel: upload.channel ?? '', poNumber: upload.poNumber ?? v.poNumber,
    locationId: plan.locationId ? Number(plan.locationId) : null, locationCode: v.location.locationCode || null, masterFacility: v.location.masterFacilityCode,
    fromFacility: f.from, toFacility: f.to, reason: 'other', note: `Re-punch: ${f.reasonLabel}${f.note ? `: ${f.note}` : ''}`.slice(0, FACILITY_PICK.NOTE_MAX),
    updateMaster: false, masterUpdated: false, source: FACILITY_SOURCE.PROCESSED, createdBy: s.submittedBy ?? by.id, createdByEmail: null,
  });
};

const incomplete = (open: RepunchIssue[]) =>
  appError(ERROR_CODES.REVIEW_INCOMPLETE, Math.max(open.length, 1)).withDetails({
    openIssues: open.map((i) => ({ type: i.type, field: i.field, lineNo: i.lineNo, message: i.message })),
  });

// ---- read ----------------------------------------------------------------------------------------------------------

export interface RepunchView extends RepunchResult {
  settings: SoSettings;
  uploadId: string;
  poNumber: string | null;
  channel: string | null;
  /** The original PO file, for the panel's viewer. */
  fileName: string;
  fileType: string | null;
  currentCode: string;
  nextCode: string;
  attempt: number;
  max: number;
  /** Why it cannot be re-punched now (in Uniware, one waiting, limit), or null. */
  blocked: { code: string; message: string } | null;
  /** Cancel / re-punch (2026-12-16): why a cancel is not possible (null = it is), Uniware's last answer for the code,
   *  the PO Overview cancel statuses to pick, bulk (re-punched with the same lines, no edits). */
  cancelBlocked: { code: string; message: string } | null;
  uniware: SoUniwareState;
  cancelStatuses: string[];
  bulk: boolean;
  /** Bulk (2026-12-31): its Uniware channel (null = cannot be changed here: several receivers) and the ones to pick from. */
  uniwareChannel: string | null;
  channelOptions: string[];
  pendingSubmissionId: string | null;
  reasons: { value: SoReason; label: string }[];
  /** Re-punch v2 step 1: the cancel reasons, and the order's stage in Uniware now (who approves; why not), null when blocked. */
  cancelReasons: { value: SoReason; label: string }[];
  stage: StageResult | null;
  locations: PoReviewLocation[];
  skuOptions: PoReviewSkuOption[];
  /** Active warehouses to ship from (2026-12-28; empty for bulk = code only). */
  facilityOptions: { code: string; name: string | null }[];
  /** Step 3 (PM point 2 + Uniware admin 5): the PO's other sale orders POST FG made (Octavos <PO>/1, /2; bulk receivers). */
  linked: LinkedSaleOrder[];
  /** Step 3: the warehouse the sale order is in now (a location of another warehouse = facility switch when still CREATED). */
  facility: string | null;
  history: {
    submissionId: string; status: string; action: string; fromCode: string; toCode: string; reason: string; note: string | null;
    by: string | null; at: string; decidedBy: string | null; decidedAt: string | null; remark: string | null;
  }[];
}

export interface LinkedSaleOrder { uploadId: string; poNumber: string | null; saleOrderCode: string | null; facility: string | null; receiverNo: number | null; receiverName: string | null }

/** Base PO number: Octavos-style split codes '<PO>/1', '<PO>/2' share it (one display code each in Uniware). */
const basePo = (po: string): string => po.replace(/\/\d{1,2}$/, '');

/**
 * The other sale orders of this PO from OUR records (Uniware's search does not return the siblings of a display code,
 * Uniware admin 24 Dec): same channel + same base PO number, and the other receivers of the same bulk order.
 */
export const linkedSaleOrders = async (upload: PoUpload): Promise<LinkedSaleOrder[]> => {
  const out = new Map<string, LinkedSaleOrder>();
  const po = upload.poNumber ?? '';
  if (po && upload.channel) {
    const base = basePo(po);
    const rows = await AppDataSource.query<{ id: string | number; po_number: string | null; code: string | null; facility: string | null }[]>(
      `SELECT u.id, u.po_number, o.orderNo1 code, o.facility FROM ${TABLES.PO_UPLOADS} u
         LEFT JOIN ${TABLES.MASTER_PURCHASE_ORDERS} o ON o.uid = u.po_uid
        WHERE u.channel = ? AND u.status = ? AND u.id <> ? AND (u.po_number = ? OR u.po_number LIKE ?) ORDER BY u.po_number LIMIT 20`,
      [upload.channel, UPLOAD_STATUS.COMPLETED, upload.id, base, `${base.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`],
    );
    for (const x of rows) if (x.po_number === base || basePo(x.po_number ?? '') === base) out.set(String(x.id), { uploadId: String(x.id), poNumber: x.po_number, saleOrderCode: x.code, facility: x.facility, receiverNo: null, receiverName: null });
  }
  const recs = await AppDataSource.query<{ upload_id: string | number | null; receiver_no: number; receiver_name: string; code: string | null; facility_code: string | null; po_number: string | null }[]>(
    `SELECT r.upload_id, r.receiver_no, r.receiver_name, r.sale_order_code code, r.facility_code, u.po_number FROM ${TABLES.BULK_ORDER_RECEIVERS} r
       LEFT JOIN ${TABLES.PO_UPLOADS} u ON u.id = r.upload_id
      WHERE r.order_id IN (SELECT order_id FROM ${TABLES.BULK_ORDER_RECEIVERS} WHERE upload_id = ?) AND r.upload_id IS NOT NULL AND r.upload_id <> ? ORDER BY r.receiver_no`,
    [upload.id, upload.id],
  );
  for (const x of recs) {
    const key = String(x.upload_id);
    if (!out.has(key)) out.set(key, { uploadId: key, poNumber: x.po_number, saleOrderCode: x.code, facility: x.facility_code, receiverNo: x.receiver_no, receiverName: x.receiver_name });
  }
  return [...out.values()];
};

type HistoryRow = { id: string | number; status: string; fixes: ReviewFixes | string | null; submitted_at: Date; decided_at: Date | null; decision_remark: string | null; sub: string | null; dec_email: string | null };

export const getRepunch = async (uploadId: string): Promise<RepunchView> => {
  const r = await ready(uploadId);
  const bulk = isBulk(r.upload);
  const b = bulk ? null : await build(r.upload, await currentPlan(r.upload, r.facility));
  const rows = await AppDataSource.query<HistoryRow[]>(
    `SELECT s.id, s.status, s.fixes, s.submitted_at, s.decided_at, s.decision_remark, su.email sub, du.email dec_email
       FROM ${TABLES.PO_REVIEW_SUBMISSIONS} s
       LEFT JOIN ${TABLES.USERS} su ON su.id = s.submitted_by LEFT JOIN ${TABLES.USERS} du ON du.id = s.decided_by
      WHERE s.upload_id = ? AND s.type = ? AND (JSON_EXTRACT(s.fixes, '$.repunch') IS NOT NULL OR JSON_EXTRACT(s.fixes, '$.cancel') IS NOT NULL) ORDER BY s.id DESC`,
    [uploadId, REVIEW_SUBMISSION_TYPE.APPROVAL],
  );
  return {
    ...(b ? b.result : EMPTY_RESULT),
    uploadId,
    poNumber: r.upload.poNumber,
    channel: r.upload.channel,
    fileName: r.upload.fileName,
    fileType: r.upload.fileType,
    currentCode: r.code,
    nextCode: r.toCode,
    attempt: r.attempt,
    max: REPUNCH.MAX,
    blocked: r.blocked ? { code: r.blocked.code, message: r.blocked.message } : null,
    cancelBlocked: r.blocked && r.blocked !== r.limit ? { code: r.blocked.code, message: r.blocked.message } : null,
    uniware: r.state,
    cancelStatuses: await cancelStatuses(),
    bulk,
    uniwareChannel: bulk ? await bulkChannelOf(String(r.upload.poUid)) : null,
    channelOptions: bulk ? await bulkUniwareChannels() : [],
    // 2026-12-16: Settings > Sale orders (which tabs show, approval or straight away)
    settings: await getSoSettings(),
    pendingSubmissionId: r.pendingId,
    reasons: soReasonsFor(SO_ACTION.REPUNCH),
    cancelReasons: soReasonsFor(SO_ACTION.CANCEL),
    stage: r.blocked && r.blocked !== r.limit ? null : await readStage(r.code, r.facility, r.state),
    locations: (b?.master?.locations ?? []).map(toLocation),
    skuOptions: b ? skuOptionsOf(b.master) : [],
    facilityOptions: [...(b?.master?.facilities.byId.values() ?? [])].filter((f) => f.isActive).map((f) => ({ code: f.code, name: f.name })).sort((x, y) => x.code.localeCompare(y.code)),
    linked: await linkedSaleOrders(r.upload),
    facility: r.facility,
    history: rows.map((h) => {
      const f = (typeof h.fixes === 'string' ? JSON.parse(h.fixes) : h.fixes) as ReviewFixes | null;
      return {
        submissionId: String(h.id), status: h.status, action: soActionOf(f) ?? SO_ACTION.REPUNCH, fromCode: f?.repunch?.fromCode ?? f?.cancel?.fromCode ?? '', toCode: f?.repunch?.toCode ?? '',
        reason: f?.repunch?.reasonLabel ?? (f?.cancel ? `Cancel (${f.cancel.status})` : ''), note: f?.repunch?.note ?? f?.cancel?.note ?? null, by: h.sub, at: new Date(h.submitted_at).toISOString(),
        decidedBy: h.dec_email, decidedAt: h.decided_at ? new Date(h.decided_at).toISOString() : null, remark: h.decision_remark,
      };
    }),
  };
};

/** What the edits give, nothing saved (the panel's Check button). */
export const checkRepunch = async (uploadId: string, body: RepunchBody): Promise<RepunchResult & { nextCode: string; changes: ReturnType<typeof diffOf> }> => {
  const r = await ready(uploadId);
  if (r.blocked) throw r.blocked;
  await channelChangeOf(r.upload, body);
  if (isBulk(r.upload)) return { ...EMPTY_RESULT, nextCode: r.toCode, changes: { location: null, facility: null, lines: [], removed: [] } };
  const base = await currentPlan(r.upload, r.facility);
  const before = await build(r.upload, base);
  const after = await build(r.upload, merged(base, body), before.po);
  assertPicked(body, after);
  return { ...after.result, nextCode: r.toCode, changes: diffOf(before, after) };
};

// ---- request -------------------------------------------------------------------------------------------------------

export const requestRepunch = async (
  uploadId: string, body: RepunchBody, by: Actor, opts: { portal?: boolean; bulkChange?: BulkChangeLine[] } = {},
): Promise<{ status: string; submissionId: string; nextCode: string; approval: SoApproval }> => {
  const r = await ready(uploadId);
  if (r.blocked) throw r.blocked;
  const bulk = isBulk(r.upload);
  const channelChange = await channelChangeOf(r.upload, body);
  const base = bulk ? { lines: [], removeLines: [], accept: [] } as unknown as Plan : await currentPlan(r.upload, r.facility);
  const plan = bulk ? base : merged(base, body);
  let diff: ReturnType<typeof diffOf> = { location: null, facility: null, lines: [], removed: [] };
  let after: Built | null = null;
  if (!bulk) {
    const before = await build(r.upload, base);
    after = await build(r.upload, plan, before.po);
    assertPicked(body, after);
    if (after.open.length || !after.v.location) throw incomplete(after.open);
    diff = diffOf(before, after);
  }
  // re-punch v2 step 1: the order as it is in Uniware NOW decides whether it may go ahead and who approves
  const stage = await readStage(r.code, r.facility, r.state);
  if (stage.blocked) throw appError(ERROR_CODES.SO_STAGE_BLOCKED, r.code, stage.blocked);
  const approval = { ...newApproval(stage.info, body.reason, reasonLabel(body.reason)), ...(opts.portal ? { portal: true } : {}) };
  // step 2: a bulk order's lines lowered / removed (asked from the portal; checked by the caller)
  const bulkChange = bulk && opts.bulkChange?.length ? opts.bulkChange : undefined;
  // step 3: only the warehouse changes (picked, or another location's; same lines) and Uniware still has it CREATED = switch it
  const toFacility = after?.v.location?.facilityCode ?? null;
  const switchFacility: SoSwitchPlan | undefined = !bulk && (diff.location || diff.facility) && !diff.lines.length && !diff.removed.length && r.facility && toFacility
    && toFacility !== r.facility && stage.info.soStatus === SO_SWITCH.ORDER_STATUS ? { from: r.facility, to: toFacility } : undefined;
  const stored: StoredPlan = {
    // the warehouse as checked now: the approver gets exactly this one, even when the master changes meanwhile
    ...plan, ...(toFacility ? { facilityCode: toFacility } : {}), repunch: true, reason: body.reason, note: body.note ?? null, ...(bulkChange ? { bulkChange } : {}), ...(channelChange ? { channelChange } : {}), ...(switchFacility ? { switchFacility } : {}),
    fromPoUid: String(r.upload.poUid), fromCode: r.code, toCode: r.toCode, attempt: r.attempt,
  };
  const fixes: ReviewFixes = {
    location: diff.location,
    ...(diff.facility ? { facility: { ...diff.facility, reason: body.reason, reasonLabel: reasonLabel(body.reason), note: body.note ?? null, updateMaster: false } } : {}),
    lines: diff.lines,
    issues: (after?.result.issues ?? []).filter((i) => i.accepted).map((i) => ({
      issueId: '', type: i.type, lineNo: i.lineNo, field: i.field, message: i.message, how: 'accepted',
      remark: plan.accept.find((a) => keyOf(a.type, a.lineNo, a.field) === keyOf(i.type, i.lineNo, i.field))?.remark ?? null,
    })),
    repunch: {
      reason: body.reason, reasonLabel: reasonLabel(body.reason), note: body.note ?? null,
      fromCode: r.code, toCode: r.toCode, attempt: r.attempt, fromPoUid: String(r.upload.poUid),
      removedLines: diff.removed.map((l) => ({ lineNo: l.lineNo, channelSku: l.channelSkuCode || null, description: l.description || null })),
      codeOnly: !bulkChange && !channelChange && !diff.location && !diff.facility && !diff.lines.length && !diff.removed.length,
      ...(bulkChange ? { bulkChange } : {}),
      ...(channelChange ? { channelChange } : {}),
      ...(switchFacility ? { switchFacility } : {}),
    },
    approval,
  };
  let submissionId = '';
  await AppDataSource.transaction(async (m) => {
    const u = await m.getRepository(PoUpload).findOne({ where: { id: uploadId }, lock: { mode: 'pessimistic_write' } });
    if (!u || u.status !== UPLOAD_STATUS.COMPLETED || String(u.poUid) !== stored.fromPoUid) throw appError(ERROR_CODES.REPUNCH_NOT_READY, uploadId, u?.status ?? '');
    const repo = m.getRepository(PoReviewSubmission);
    const waiting = await repo.findOne({ select: ['id'], where: { uploadId, type: REVIEW_SUBMISSION_TYPE.APPROVAL, status: REVIEW_SUBMISSION_STATUS.PENDING } });
    if (waiting) throw appError(ERROR_CODES.REPUNCH_PENDING, uploadId, String(waiting.id));
    const row = await repo.save(repo.create({
      uploadId,
      type: REVIEW_SUBMISSION_TYPE.APPROVAL,
      status: REVIEW_SUBMISSION_STATUS.PENDING,
      poNumber: u.poNumber,
      channel: u.channel,
      changes: stored as unknown as Record<string, unknown>,
      fixes,
      submittedBy: by.id,
      submittedAt: new Date(),
      submitRemark: [reasonLabel(body.reason), body.note].filter(Boolean).join(': ').slice(0, PO_REVIEW_REMARK_MAX),
    }));
    submissionId = String(row.id);
  });
  log.info(LOG_SOURCE.APP, `[po-review] ${uploadId}: re-punch ${r.code} -> ${r.toCode} asked by ${by.email} (submission ${submissionId})`);
  bumpReview();
  await notifyAsked(SO_ACTION.REPUNCH, approval, r.code, r.upload.poNumber ?? '', by);
  return { status: REVIEW_SUBMISSION_STATUS.PENDING, submissionId, nextCode: r.toCode, approval };
};

// ---- decide (Approvals) --------------------------------------------------------------------------------------------

const lockedPending = async (m: EntityManager, id: string): Promise<PoReviewSubmission> => {
  const s = await m.getRepository(PoReviewSubmission).findOne({ where: { id, type: REVIEW_SUBMISSION_TYPE.APPROVAL }, lock: { mode: 'pessimistic_write' } });
  if (!s) throw appError(ERROR_CODES.SUBMISSION_NOT_FOUND, id);
  if (s.status !== REVIEW_SUBMISSION_STATUS.PENDING) throw appError(ERROR_CODES.SUBMISSION_NOT_PENDING, id, s.status);
  return s;
};

/** A sale order request (cancel or re-punch: its fixes carry `cancel` / `repunch`). */
export const isRepunch = async (id: string): Promise<boolean> => {
  const s = await AppDataSource.getRepository(PoReviewSubmission).findOne({ select: ['id', 'fixes'], where: { id, type: REVIEW_SUBMISSION_TYPE.APPROVAL } });
  return !!soActionOf(s?.fixes);
};

export const approveRepunch = async (id: string, by: Actor, remark?: string): Promise<ResubmitResult & { submissionId: string }> => {
  const s = await AppDataSource.getRepository(PoReviewSubmission).findOneBy({ id, type: REVIEW_SUBMISSION_TYPE.APPROVAL });
  if (!s) throw appError(ERROR_CODES.SUBMISSION_NOT_FOUND, id);
  if (s.status !== REVIEW_SUBMISSION_STATUS.PENDING) throw appError(ERROR_CODES.SUBMISSION_NOT_PENDING, id, s.status);
  const plan = s.changes as unknown as StoredPlan;
  const submitter = s.submittedBy ? await AppDataSource.getRepository(User).findOneBy({ id: s.submittedBy }) : null;

  let b: Built;
  let upload: PoUpload;
  let state: SoUniwareState;
  let facility: string | null;
  try {
    const u = await AppDataSource.getRepository(PoUpload).findOneBy({ id: s.uploadId });
    if (!u || u.status !== UPLOAD_STATUS.COMPLETED || String(u.poUid) !== plan.fromPoUid) throw appError(ERROR_CODES.REPUNCH_NOT_READY, s.uploadId, u?.status ?? '');
    upload = u;
    const st = await soReady(u.id);
    if (st.code !== plan.fromCode) throw appError(ERROR_CODES.REPUNCH_NOT_READY, s.uploadId, `now on ${st.code || 'no sale order'}`);
    if (st.blocked && st.blocked.code !== ERROR_CODES.REPUNCH_PENDING) throw st.blocked;
    state = st.state;
    facility = st.facility;
    if (isBulk(u)) return approveBulkRepunch(s, u, plan, by, remark, st.state, st.facility);
    b = await build(u, plan);
    if (b.open.length || !b.v.location) throw incomplete(b.open);
    if (plan.facilityCode && b.v.location.facilityCode !== plan.facilityCode) throw appError(ERROR_CODES.FACILITY_NOT_ACTIVE, plan.facilityCode);
  } catch (err) {
    // no longer possible / passing: the request is closed with the reason, the PO stays as it is (a technical error
    // such as S3 down leaves it pending for a retry)
    return returnSoRequest(id, err);
  }

  // step 3: the same code moved to the right warehouse in Uniware when it is still CREATED there; else re-punched
  let switchNote: SoSwitchPlan | undefined;
  if (plan.switchFacility) {
    const out = await trySwitchFacility(plan.fromCode, plan.switchFacility.from, plan.switchFacility.to);
    if (out.ok) return approveSwitched(s, upload, plan, b, by, remark, submitter?.email ?? by.email);
    switchNote = { ...plan.switchFacility, result: 'fallback', why: out.why, at: new Date().toISOString() };
    log.info(LOG_SOURCE.APP, `[po-review] re-punch ${id}: no facility switch for ${plan.fromCode} (${out.why}): re-punched`);
  }

  const { v, fixedPo, processedUrl, now } = b;
  const today = todayIst(now);
  const jsonUrl = siblingS3Url(processedUrl, REPUNCH.JSON_NAME(plan.attempt));
  const csvUrl = siblingS3Url(processedUrl, REPUNCH.CSV_NAME(v.poNumber, today, plan.attempt));
  let cancelStatus: SoCancelStatus | null = null;
  const rows = poRows(v, { today, now, poDate: fixedPo.po_date || null, expiryDate: fixedPo.expiry_date || null, document: jsonUrl });
  const code = plan.toCode;
  const reviewer = submitter?.email ?? by.email;
  const poUid = plan.fromPoUid;
  await AppDataSource.transaction(async (m) => {
    const locked = await lockedPending(m, id);
    const u = await m.getRepository(PoUpload).findOne({ where: { id: upload.id }, lock: { mode: 'pessimistic_write' } });
    if (!u || u.status !== UPLOAD_STATUS.COMPLETED || String(u.poUid) !== plan.fromPoUid) throw appError(ERROR_CODES.REPUNCH_NOT_READY, upload.id, u?.status ?? '');

    // The SAME saved PO is updated (one PO per channel + PO number: uq_master_po_channel_po_number): header values +
    // the new code, its lines made again. What it was before goes into repunch_<n>.json in S3 (with the old CSV kept).
    const orders = m.getRepository(MasterPurchaseOrder);
    const details = m.getRepository(DetailsPurchaseOrder);
    const was = { order: await orders.findOneBy({ uid: poUid }), lines: await details.findBy({ shipmentOrderId: poUid }) };
    const { createdAt: _c, entryDate: _e, statusActive: _a, statusPlanning: _p, ...header } = rows.master;
    await orders.save({ ...was.order, ...header, uid: poUid, orderNo1: code, updatedAt: now });
    await details.delete({ shipmentOrderId: poUid });
    await details.save(rows.details.map((d) => details.create({ ...d, shipmentOrderId: poUid })));
    await m.getRepository(ShipmentLog).insert({
      shipmentUid: poUid, userId: by.id, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: SHIPMENT_LOG_SOURCE.REVIEW, fieldName: REPUNCH.LOG_FIELD,
      oldValue: plan.fromCode, newValue: code,
      remark: REPUNCH.LOG_REMARK(plan.fromCode, code, reasonLabel(plan.reason)).slice(0, PO_REVIEW_REMARK_MAX),
    });

    if (s.fixes?.facility) {
      await m.getRepository(ShipmentLog).insert({
        shipmentUid: poUid, userId: by.id, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: SHIPMENT_LOG_SOURCE.REVIEW, fieldName: FACILITY_PICK.LOG_FIELD,
        oldValue: s.fixes.facility.from, newValue: s.fixes.facility.to, remark: FACILITY_PICK.LOG_REMARK(`re-punch, ${reasonLabel(plan.reason)}`, plan.note).slice(0, PO_REVIEW_REMARK_MAX),
      });
      await recordException(m, s, u, plan, v, by);
    }

    // same lines + location + warehouse: a verified PO stays verified (verification counts for the code it was done on)
    if (s.fixes?.repunch?.codeOnly) {
      const verified = await m.getRepository(PoVerification).findOne({ where: { uploadId: u.id, poUid, saleOrderCode: plan.fromCode, action: PO_VERIFY_ACTION.VERIFIED } });
      if (verified) {
        await m.getRepository(PoVerification).insert({
          uploadId: u.id, poUid, saleOrderCode: code, action: PO_VERIFY_ACTION.VERIFIED, remark: REPUNCH.VERIFY_KEPT(plan.fromCode),
          linesChecked: verified.linesChecked, lineCount: verified.lineCount, doneBy: verified.doneBy, doneAt: now,
        });
      }
    }
    await m.getRepository(PoReviewSubmission).save({
      ...locked, status: REVIEW_SUBMISSION_STATUS.APPROVED, decidedBy: by.id, decidedAt: new Date(), decisionRemark: remark ?? null, poUid, saleOrderCode: code,
      ...(switchNote && locked.fixes?.repunch ? { fixes: { ...locked.fixes, repunch: { ...locked.fixes.repunch, switchFacility: switchNote } } } : {}),
    });

    await writeS3Text(jsonUrl, `${JSON.stringify({ ...fixedPo, repunch: { by: reviewer, approvedBy: by.email, at: now.toISOString(), from: plan.fromCode, to: code, reason: plan.reason, note: plan.note, locationId: plan.locationId ?? null, lines: plan.lines, removeLines: plan.removeLines, before: was } }, null, 2)}\n`);
    await writeS3Text(csvUrl, csvOf(v, rows.master.poDate ?? null, code));
    // the new code is not in Uniware yet; the old one must be cancelled there first (locks the new one until then)
    await m.getRepository(PoUpload).update({ id: u.id }, { uniwareCsvUrl: csvUrl, csvDownloadedAt: null, csvDownloadedBy: null, uniwareUploadedAt: null, uniwareUploadedBy: null, completedAt: now });
    cancelStatus = await recordUniwareCancel(m, { upload, poUid, submissionId: id, action: SO_ACTION.REPUNCH, code: plan.fromCode, newCode: code, facility, state, by });
  });
  log.info(LOG_SOURCE.APP, `[po-review] re-punch ${id}: approved by ${by.email}: ${plan.fromCode} -> ${code}, CSV ${csvUrl}`);
  void flushChanges();
  bumpReview();
  kickSoCancel();
  // piece 7: the old code already cancelled / never in Uniware = the new one may go to Create in Uniware now
  if (cancelStatus === SO_CANCEL_STATUS.CANCELLED || cancelStatus === SO_CANCEL_STATUS.NOT_NEEDED) void autoCreateRepunched(String(upload.id), code, by);
  return { status: UPLOAD_STATUS.COMPLETED, poUid, saleOrderCode: code, uniwareCsv: csvUrl, resolvedIssues: [], submissionId: id, ...(switchNote ? { switchFallback: switchNote.why ?? '' } : {}) };
};

/**
 * Step 3: the sale order was moved to the right warehouse in Uniware (same code): the SAME saved PO takes the new
 * location / warehouse (lines unchanged), a new CSV for the record (same code), nothing to cancel in Uniware.
 */
const approveSwitched = async (
  s: PoReviewSubmission, upload: PoUpload, plan: StoredPlan, b: Built, by: Actor, remark: string | undefined, reviewer: string,
): Promise<ResubmitResult & { submissionId: string; switched: true }> => {
  const id = String(s.id);
  const sw = plan.switchFacility as SoSwitchPlan;
  const { v, fixedPo, processedUrl, now } = b;
  const today = todayIst(now);
  const jsonUrl = siblingS3Url(processedUrl, SO_SWITCH.JSON_NAME(plan.attempt));
  const csvUrl = siblingS3Url(processedUrl, SO_SWITCH.CSV_NAME(v.poNumber, today, plan.attempt));
  const code = plan.fromCode;
  const poUid = plan.fromPoUid;
  const rows = poRows(v, { today, now, poDate: fixedPo.po_date || null, expiryDate: fixedPo.expiry_date || null, document: jsonUrl });
  await AppDataSource.transaction(async (m) => {
    const locked = await lockedPending(m, id);
    const orders = m.getRepository(MasterPurchaseOrder);
    const details = m.getRepository(DetailsPurchaseOrder);
    const was = { order: await orders.findOneBy({ uid: poUid }), lines: await details.findBy({ shipmentOrderId: poUid }) };
    const { createdAt: _c, entryDate: _e, statusActive: _a, statusPlanning: _p, ...header } = rows.master;
    await orders.save({ ...was.order, ...header, uid: poUid, orderNo1: code, updatedAt: now });
    await details.delete({ shipmentOrderId: poUid });
    await details.save(rows.details.map((d) => details.create({ ...d, shipmentOrderId: poUid })));
    await m.getRepository(ShipmentLog).insert({
      shipmentUid: poUid, userId: by.id, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: SHIPMENT_LOG_SOURCE.REVIEW, fieldName: SO_SWITCH.LOG_FIELD,
      oldValue: sw.from, newValue: sw.to, remark: SO_SWITCH.LOG_REMARK(code, sw.from, sw.to).slice(0, PO_REVIEW_REMARK_MAX),
    });
    await recordException(m, s, upload, plan, v, by);
    const fixes = locked.fixes?.repunch ? { ...locked.fixes, repunch: { ...locked.fixes.repunch, toCode: code, switchFacility: { ...sw, result: 'switched' as const, why: null, at: now.toISOString() } } } : locked.fixes;
    await m.getRepository(PoReviewSubmission).save({
      ...locked, fixes, status: REVIEW_SUBMISSION_STATUS.APPROVED, decidedBy: by.id, decidedAt: now, decisionRemark: remark ?? null, poUid, saleOrderCode: code,
    });
    await writeS3Text(jsonUrl, `${JSON.stringify({ ...fixedPo, facilitySwitch: { by: reviewer, approvedBy: by.email, at: now.toISOString(), code, from: sw.from, to: sw.to, reason: plan.reason, note: plan.note, locationId: plan.locationId ?? null, before: was } }, null, 2)}\n`);
    await writeS3Text(csvUrl, csvOf(v, rows.master.poDate ?? null, code));
    // still the same order in Uniware: uploaded / downloaded marks stay; only the file on record changes
    await m.getRepository(PoUpload).update({ id: upload.id }, { uniwareCsvUrl: csvUrl });
  });
  log.info(LOG_SOURCE.APP, `[po-review] re-punch ${id}: ${code} moved ${sw.from} -> ${sw.to} in Uniware, approved by ${by.email}`);
  void flushChanges();
  bumpReview();
  return { status: UPLOAD_STATUS.COMPLETED, poUid, saleOrderCode: code, uniwareCsv: csvUrl, resolvedIssues: [], submissionId: id, switched: true };
};

/** Bulk order: the same lines + address under the new code (the CSV copied with the code changed), receiver / order follow. */
const approveBulkRepunch = async (
  s: PoReviewSubmission, upload: PoUpload, plan: StoredPlan, by: Actor, remark: string | undefined, state: SoUniwareState, facility: string | null,
): Promise<ResubmitResult & { submissionId: string }> => {
  const id = String(s.id);
  const oldCsv = upload.uniwareCsvUrl ? await readS3Text(upload.uniwareCsvUrl) : undefined;
  if (!oldCsv) throw appError(ERROR_CODES.REPUNCH_NOT_READY, upload.id, 'its sale order CSV is missing');
  const now = new Date();
  const code = plan.toCode;
  const poUid = plan.fromPoUid;
  const csvUrl = siblingS3Url(upload.uniwareCsvUrl!, REPUNCH.CSV_NAME(upload.poNumber ?? poUid, todayIst(now), plan.attempt));
  let cancelStatus: SoCancelStatus | null = null;
  await AppDataSource.transaction(async (m) => {
    const locked = await lockedPending(m, id);
    const orders = m.getRepository(MasterPurchaseOrder);
    const po = await orders.findOne({ where: { uid: poUid }, lock: { mode: 'pessimistic_write' } });
    if (!po || po.orderNo1 !== plan.fromCode) throw appError(ERROR_CODES.REPUNCH_NOT_READY, upload.id, 'changed meanwhile');
    await orders.update({ uid: poUid }, { orderNo1: code, updatedAt: now });
    await m.getRepository(ShipmentLog).insert({
      shipmentUid: poUid, userId: by.id, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: SHIPMENT_LOG_SOURCE.REVIEW, fieldName: REPUNCH.LOG_FIELD,
      oldValue: plan.fromCode, newValue: code, remark: REPUNCH.LOG_REMARK(plan.fromCode, code, reasonLabel(plan.reason)).slice(0, PO_REVIEW_REMARK_MAX),
    });
    await m.getRepository(PoReviewSubmission).save({ ...locked, status: REVIEW_SUBMISSION_STATUS.APPROVED, decidedBy: by.id, decidedAt: now, decisionRemark: remark ?? null, poUid, saleOrderCode: code });
    // step 2: a change asked from the portal = the lines lowered / removed + the PO and CSV made again; else the code only
    const ch = plan.channelChange;
    if (ch) await applyBulkChannel(m, String(upload.id), poUid, ch);
    const sameLines = plan.bulkChange?.length ? await applyBulkChange(m, upload, poUid, plan.bulkChange, code, by, now) : csvWithCode(oldCsv, plan.fromCode, code);
    const csv = ch ? csvWithChannel(sameLines, ch.to) : sameLines;
    await writeS3Text(csvUrl, csv);
    await m.getRepository(PoUpload).update({ id: upload.id }, { uniwareCsvUrl: csvUrl, csvDownloadedAt: null, csvDownloadedBy: null, uniwareUploadedAt: null, uniwareUploadedBy: null, completedAt: now });
    cancelStatus = await recordUniwareCancel(m, { upload, poUid, submissionId: id, action: SO_ACTION.REPUNCH, code: plan.fromCode, newCode: code, facility, state, by });
    await bulkFollow(m, poUid, SO_ACTION.REPUNCH, plan.fromCode, code, by, ch ? [plan.note, `Uniware channel ${ch.from} -> ${ch.to}`].filter(Boolean).join('. ') : plan.note);
  });
  log.info(LOG_SOURCE.APP, `[po-review] re-punch ${id} (bulk): approved by ${by.email}: ${plan.fromCode} -> ${code}, CSV ${csvUrl}`);
  void flushChanges();
  bumpReview();
  kickSoCancel();
  // piece 7: the old code already cancelled / never in Uniware = the new one may go to Create in Uniware now
  if (cancelStatus === SO_CANCEL_STATUS.CANCELLED || cancelStatus === SO_CANCEL_STATUS.NOT_NEEDED) void autoCreateRepunched(String(upload.id), code, by);
  return { status: UPLOAD_STATUS.COMPLETED, poUid, saleOrderCode: code, uniwareCsv: csvUrl, resolvedIssues: [], submissionId: id };
};

/** Reject from Approvals: a re-punch request is just closed (the PO stays as it is); any other submission as before. */
export const rejectDecision = async (id: string, remark: string, by: Actor): Promise<{ status: string; rejectedIssues: string[] }> => {
  if (!(await isRepunch(id))) return rejectSubmission(id, remark, by);
  return rejectSoRequest(id, remark, by);
};

/** Uploads with a re-punch waiting for approval: their (old) CSV must not be downloaded or marked meanwhile. */
export const repunchWaiting = async (uploadIds: string[]): Promise<{ uploadId: string; submissionId: string }[]> => {
  if (!uploadIds.length) return [];
  const rows = await AppDataSource.query<{ upload_id: string | number; id: string | number }[]>(
    `SELECT s.upload_id, s.id FROM ${TABLES.PO_REVIEW_SUBMISSIONS} s JOIN ${TABLES.PO_UPLOADS} u ON u.id = s.upload_id
      WHERE s.type = ? AND s.status = ? AND u.status = ? AND s.upload_id IN (${uploadIds.map(() => '?').join(', ')})`,
    [REVIEW_SUBMISSION_TYPE.APPROVAL, REVIEW_SUBMISSION_STATUS.PENDING, UPLOAD_STATUS.COMPLETED, ...uploadIds],
  );
  return rows.map((r) => ({ uploadId: String(r.upload_id), submissionId: String(r.id) }));
};
