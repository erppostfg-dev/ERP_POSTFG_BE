import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import {
  ERROR_CODES, LOSES_QUANTITY_CHANNELS, SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, TABLES, UNIWARE_CREATE, UNIWARE_CREATE_OPEN, UNIWARE_CREATE_STATUS, UNIWARE_CREATE_TAKEN_OUT, UPLOAD_SOURCE, UPLOAD_STATUS,
  UniwareCreateStatus,
} from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { BulkOrder, BulkOrderReceiver, MasterPurchaseOrder, PoUpload, ShipmentLog, UniwareCreate } from '../../entities';
import { appError } from '../../utils/AppError';
import { ensurePincodes, pincodeInfo, stateOf } from '../pincodes/pincodes';
import { logError } from '../../utils/classify-error';
import { log } from '../../utils/logger';
import { openS3File } from '../email-intake/s3-mirror.service';
import { flushChanges } from '../po-overview/po-overview.live';
import { bumpReview } from '../po-review/po-review.live';
import { runGentle } from '../po-uniware-sync/pacing';
import { readSaleOrder } from '../po-uniware-sync/sale-order';
import { runPoSyncPass } from '../po-uniware-sync/sync.service';
import { isThrottled, poUniwareClient, refusalMessages, refusedWithoutReason, UniwarePoster } from '../po-uniware-sync/uniware-client';
import { unverifiedIds } from '../po-verify/po-verify.service';
import { isMotherWarehouse } from '../bulk-orders/bulk-process.service';
import { buildCreateRequest, type BuildOptions, type CreateKind, type CreateRequest } from './payload';
import { sentUnits, testCodeOf, testReport, toTestPayload, uniwareUnits } from './test-mode';
import { shortUnits } from './units';
import { sendSystemNotices } from '../notices/notices.service';
import { assertCreateOn, getSoSettings } from '../so-actions/so-settings';
import { soLockOf, soRecordsOf } from '../so-actions/so-state';
import { forgetCache } from '../cache/cache.service';
import { CACHE_NS } from '../../constants/cache';

/*
 * Create in Uniware (2026-11-09, constants/uniware-create.ts): the ONE write to Uniware. queueCreates (Processed tab,
 * editor) checks every ticked PO and queues it; the worker creates them CONCURRENCY at a time. Per PO:
 *   1. saleorder/get first: Uniware already has the code -> "exists", nothing sent (a retry never makes a second order);
 *   2. the request from the PO's sale order CSV (S3) (payload.ts): B2B (customer code, no address) for channel POs and
 *      bulk orders from a mother warehouse; a bulk order from a child warehouse sends its delivery address (2026-12-02);
 *      anything missing -> failed, nothing sent;
 *   3. saleOrder/create; on any error saleorder/get again: there -> created; Uniware refused -> failed with its own
 *      messages; network / timeout -> queued again (MAX_ATTEMPTS in all); a 429 stops the round (the rest next round);
 *   4. created / exists: the upload is marked uploaded (who asked, when), History says so (source tool_api), the screens
 *      are told and the status sync reads the PO at once.
 * Restart-safe: a row left "creating" goes back to "queued" when the worker starts. OFF unless UNIWARE_CREATE_ENABLED.
 */

const LOG = '[uniware-create]';

export interface CreateActor { id: number; email: string }
export interface Refused { uploadId: string; reason: string }

const readText = async (s3Url: string): Promise<string> => {
  const f = await openS3File(s3Url);
  if (!f) throw new Error(`sale order CSV not found in S3 (${s3Url})`);
  const chunks: Buffer[] = [];
  for await (const c of f.body) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks).toString('utf8');
};

// 2026-12-02: B2B orders send no address, so no phone; an address order takes the receiver's phone (env as fallback)
// ---- the request (Processed tab) ---------------------------------------------------------------------------------------

/** One ticked PO with what it needs, or why it cannot go (the same checks for Create and Preview). */
interface Checked {
  id: string;
  upload: PoUpload | undefined;
  po: MasterPurchaseOrder | undefined;
  reason: string | null;
}

const checkIds = async (ids: string[]): Promise<Checked[]> => {
  if (!ids.length) throw appError(ERROR_CODES.UPLOAD_IDS_REQUIRED);
  if (ids.length > UNIWARE_CREATE.MAX_IDS) throw appError(ERROR_CODES.UNIWARE_CREATE_TOO_MANY, UNIWARE_CREATE.MAX_IDS);
  const uploads = await AppDataSource.getRepository(PoUpload).findBy({ id: In(ids) });
  const pos = await AppDataSource.getRepository(MasterPurchaseOrder).find({
    select: ['uid', 'orderNo1', 'facility', 'transferCode', 'locationId', 'channel', 'poNumber'],
    where: { uid: In(uploads.map((u) => u.poUid).filter((x): x is string => !!x)) },
  });
  const open = await AppDataSource.getRepository(UniwareCreate).find({ select: ['uploadId'], where: { uploadId: In(ids), status: In([...UNIWARE_CREATE_OPEN]) } });
  const unverified = new Set(await unverifiedIds(ids));
  const soRecords = await soRecordsOf(ids);
  return ids.map((id) => {
    const soLock = soLockOf(soRecords.get(id));
    const upload = uploads.find((x) => String(x.id) === id);
    const po = upload?.poUid ? pos.find((p) => String(p.uid) === String(upload.poUid)) : undefined;
    const reason = !upload ? 'no such upload'
      : upload.status !== UPLOAD_STATUS.COMPLETED || !upload.uniwareCsvUrl ? 'not processed: no sale order yet'
        : !po?.orderNo1 || !po.facility || po.transferCode ? 'its saved PO has no sale order code or facility'
          : !env.uniwareTest.on && unverified.has(id) ? 'not verified yet'
            : !env.uniwareTest.on && upload.uniwareUploadedAt ? 'already marked uploaded into Uniware'
              : open.some((o) => String(o.uploadId) === id) ? 'already being created'
                : !env.uniwareTest.on && soLock ? soLock.message
                  : null;
    return { id, upload, po, reason };
  });
};

/**
 * The saleOrder/create request of one PO from its CSV in S3 (payload.ts). 2026-12-02 (user: "everything B2B"; bulk: "the
 * warehouse decides"): channel POs + bulk orders from a MOTHER warehouse = B2B (customer code, no address); a bulk
 * order from a CHILD warehouse = its delivery address + the receiver's phone (fallback UNIWARE_ORDER_PHONE).
 * 2026-12-03: an order with several receivers has one sale order PER RECEIVER: that receiver's address goes in it. An
 * older several-receivers order made as ONE sale order (several addresses) is not sent from a child warehouse.
 * 2026-12-18: every bulk order = one item per unit (also mother warehouse); channel POs keep line + quantity.
 * 2026-12-31: a bulk order on a channel that keeps the quantity (QUANTITY_CHANNELS) = line + quantity too.
 */
const requestFor = async (upload: Pick<PoUpload, 'id' | 'source' | 'uniwareCsvUrl'>, po: Pick<MasterPurchaseOrder, 'facility'>, fallbackPhone: string) => {
  const csv = await readText(upload.uniwareCsvUrl!);
  // dev test mode only: one way for every order (UNIWARE_TEST_SHAPE); prod: the rules below
  const test: BuildOptions = env.uniwareTest.on && env.uniwareTest.shape ? { shape: env.uniwareTest.shape } : {};
  if (upload.source !== UPLOAD_SOURCE.BULK) return buildCreateRequest(csv, null, test);
  // 2026-12-18: a bulk order from a MOTHER warehouse (customer code) also goes one item per unit (Uniware made 1 of 400)
  if (po.facility && await isMotherWarehouse(po.facility)) return buildCreateRequest(csv, null, { perUnit: true, ...test });
  // the receiver(s) carrying this sale order, and its order
  const mine = await AppDataSource.getRepository(BulkOrderReceiver).find({ where: { uploadId: String(upload.id) } });
  const o = mine.length
    ? await AppDataSource.getRepository(BulkOrder).findOneBy({ id: String(mine[0].orderId) })
    : await AppDataSource.getRepository(BulkOrder).findOne({ where: { uploadId: String(upload.id) } });
  if (!o) return { missing: ['its bulk order was not found'] };
  if (mine.length > 1) return { missing: [`${mine.length} receivers (several addresses) on one sale order from a child warehouse: create it in Uniware by hand, or send it back and process it again (one sale order per receiver)`] };
  const all = await AppDataSource.getRepository(BulkOrderReceiver).count({ where: { orderId: String(o.id) } });
  const to = all > 1 && mine.length === 1 ? mine[0] : o;
  // the state of the pincode list when the pincode is on it (2026-12-08): Uniware refused typed states ("jammu", "Kolkata")
  await ensurePincodes();
  const known = pincodeInfo(to.pincode);
  // an unknown pincode with a typed state that is not a state (orders before 2026-12-08: "Noida") = fix the order first
  const state = known?.state ?? stateOf(to.state);
  if (!state) return { missing: [`a real state: "${to.state}" (pincode ${to.pincode}) is not a state: edit the order's address, pick the state, then Try again`] };
  return buildCreateRequest(csv, {
    name: to.receiverName, line1: to.addressLine, city: to.city || known?.city || '', state, pincode: to.pincode, gstin: o.gstin,
    phone: to.receiverPhone || fallbackPhone || null,
  }, test);
};

/** Queues the ticked POs that can be created; the others come back with the reason. */
export const queueCreates = async (ids: string[], by: CreateActor): Promise<{ queued: string[]; refused: Refused[] }> => {
  await assertCreateOn();
  const checked = await checkIds(ids);
  const refused: Refused[] = checked.filter((c) => c.reason).map((c) => ({ uploadId: c.id, reason: c.reason! }));
  const rows: Partial<UniwareCreate>[] = checked.filter((c) => !c.reason).map(({ id, po }) => ({
    uploadId: id, poUid: String(po!.uid), saleOrderCode: po!.orderNo1!, facility: po!.facility!, status: UNIWARE_CREATE_STATUS.QUEUED, requestedBy: by.id,
  }));
  if (rows.length) {
    await AppDataSource.getRepository(UniwareCreate).insert(rows);
    log.info(LOG_SOURCE.APP, `${LOG} ${by.email} queued ${rows.length} PO(s): ${rows.map((r) => r.saleOrderCode).join(', ')}`);
    bumpReview();
    kickUniwareCreate();
  }
  return { queued: rows.map((r) => String(r.uploadId)), refused };
};

export interface PreviewItem {
  uploadId: string;
  poNumber: string | null;
  saleOrderCode: string | null;
  /** Would it be sent now (all checks pass and nothing is missing)? */
  wouldSend: boolean;
  /** Why it would not be sent (a check, or what the request lacks). */
  problems: string[];
  /** UNIWARE_ORDER_PHONE set? (only an address order without a receiver phone needs it) */
  phoneSet: boolean;
  summary: {
    /** 2026-12-02: b2b = customer code, no address (Uniware takes the customer's); address = bulk from a child warehouse. */
    kind: CreateKind;
    channel: string; customerCode: string | null; facility: string; displayOrderCode: string; poDate: string | null;
    units: number; value: number; gstin: string | null;
    address: { name: string; line1: string; city: string; state: string; pincode: string | null; phone: string } | null;
    lines: { sku: string; units: number; price: number; value: number }[];
  } | null;
  /** The exact JSON that would go to saleOrder/create. */
  request: Record<string, unknown> | null;
}

/**
 * Preview (2026-11-09, user: "give me preview"): the same checks and the same request as Create, for ticked POs, but
 * NOTHING is sent to Uniware and NOTHING is written (no queue row, no mark, no History). Works with Create switched off
 * (also on a laptop): it only reads the database and the CSVs in S3.
 */
export const previewCreates = async (ids: string[]): Promise<{ createEnabled: boolean; items: PreviewItem[] }> => {
  const checked = await checkIds(ids);
  const phone = env.uniwareCreate.orderPhone;
  const items: PreviewItem[] = [];
  for (const c of checked) {
    const base = { uploadId: c.id, poNumber: c.po?.poNumber ?? c.upload?.poNumber ?? null, saleOrderCode: c.po?.orderNo1 ?? null, phoneSet: !!phone };
    if (c.reason || !c.upload?.uniwareCsvUrl || !c.po) {
      items.push({ ...base, wouldSend: false, problems: [c.reason ?? 'no sale order CSV'], summary: null, request: null });
      continue;
    }
    try {
      // the phone of an address order: a placeholder when not set, reported as phoneSet (not a problem of the PO)
      const built = await requestFor(c.upload, c.po, phone || UNIWARE_CREATE.PREVIEW_PHONE);
      const problems = [...built.missing];
      const r = built.request;
      if (r && r.saleOrderCode !== c.po.orderNo1) problems.push(`the CSV says ${r.saleOrderCode}, the PO ${c.po.orderNo1 ?? '-'}`);
      const so = (r?.payload.saleOrder ?? null);
      const addr = (so?.addresses as Record<string, string>[] | undefined)?.[0];
      const lines = ((so?.saleOrderItems as { itemSku: string; quantity: number; sellingPrice: number; totalPrice: number }[] | undefined) ?? [])
        .map((i) => ({ sku: i.itemSku, units: i.quantity, price: i.sellingPrice, value: Math.round(i.sellingPrice * i.quantity * 100) / 100 }));
      items.push({
        ...base, wouldSend: !problems.length && !!r, problems,
        summary: r && so ? {
          kind: r.kind,
          channel: String(so.channel), customerCode: (so.customerCode as string | undefined) ?? null, facility: r.facility, displayOrderCode: String(so.displayOrderCode),
          poDate: (so.displayOrderDateTime as string | undefined)?.slice(0, 10) ?? null, units: r.items, value: r.value,
          gstin: (so.customerGSTIN as string | undefined) ?? null,
          address: addr ? { name: addr.name, line1: addr.addressLine1, city: addr.city, state: addr.state, pincode: addr.pincode ?? null, phone: addr.phone } : null,
          lines,
        } : null,
        request: r ? r.payload : null,
      });
    } catch (err) {
      items.push({ ...base, wouldSend: false, problems: [err instanceof Error ? err.message : String(err)], summary: null, request: null });
    }
  }
  return { createEnabled: env.uniwareCreate.enabled, items };
};

/** Of these uploads, the bulk orders whose CSV would lose its quantity in Uniware (LOSES_QUANTITY_CHANNELS). */
const csvLosesQuantity = async (ids: string[]): Promise<string[]> => {
  if (!ids.length) return [];
  const found = await AppDataSource.query<{ id: string | number }[]>(
    `SELECT o.upload_id id FROM ${TABLES.BULK_ORDERS} o WHERE o.upload_id IN (?) AND o.uniware_channel IN (?)
      UNION SELECT r.upload_id FROM ${TABLES.BULK_ORDER_RECEIVERS} r JOIN ${TABLES.BULK_ORDERS} o ON o.id = r.order_id WHERE r.upload_id IN (?) AND o.uniware_channel IN (?)`,
    [ids, LOSES_QUANTITY_CHANNELS, ids, LOSES_QUANTITY_CHANNELS],
  );
  return found.map((r) => String(r.id));
};

/** The latest request of each upload asked (Processed tab), and whether the button is on. */
export const createStates = async (ids: string[]) => {
  const rows = ids.length
    ? await AppDataSource.getRepository(UniwareCreate).find({
      select: ['id', 'uploadId', 'saleOrderCode', 'status', 'attempts', 'error', 'items', 'orderValue', 'requestedAt', 'finishedAt'],
      where: { uploadId: In(ids) }, order: { id: 'DESC' },
    })
    : [];
  const latest = new Map<string, UniwareCreate>();
  for (const r of rows) if (!latest.has(String(r.uploadId))) latest.set(String(r.uploadId), r);
  const [settings, csvLoses] = await Promise.all([getSoSettings(), csvLosesQuantity(ids)]);
  return {
    enabled: settings.createOnServer && settings.createEnabled, csvLoses,
    items: [...latest.values()].map((r) => ({
      uploadId: String(r.uploadId), saleOrderCode: r.saleOrderCode, status: r.status, attempts: r.attempts, error: r.error,
      items: r.items, orderValue: r.orderValue === null ? null : Number(r.orderValue), requestedAt: r.requestedAt, finishedAt: r.finishedAt,
    })),
  };
};

// ---- one PO ------------------------------------------------------------------------------------------------------------

const finish = async (row: UniwareCreate, status: UniwareCreateStatus, extra: Partial<UniwareCreate> = {}, note = '') => {
  const now = new Date();
  const done = status === UNIWARE_CREATE_STATUS.CREATED || status === UNIWARE_CREATE_STATUS.EXISTS;
  await AppDataSource.transaction(async (m) => {
    await m.getRepository(UniwareCreate).update({ id: row.id }, { status, finishedAt: status === UNIWARE_CREATE_STATUS.QUEUED ? null : now, ...extra });
    if (!done) return;
    // in Uniware now: the upload counts as uploaded (as the person who asked), History says how it got there
    await m.getRepository(PoUpload).createQueryBuilder().update()
      .set({ uniwareUploadedAt: now, uniwareUploadedBy: row.requestedBy })
      .where('id = :id AND uniware_uploaded_at IS NULL', { id: row.uploadId }).execute();
    void forgetCache(CACHE_NS.PO_OVERVIEW_COUNTS); // PO Overview list totals (2026-11-27): the PO now shows there
    await m.getRepository(ShipmentLog).insert({
      shipmentUid: row.poUid, userId: row.requestedBy, action: SHIPMENT_LOG_ACTION.UNIWARE_UPLOADED, source: SHIPMENT_LOG_SOURCE.TOOL_API,
      remark: `${row.saleOrderCode} ${status === UNIWARE_CREATE_STATUS.CREATED ? 'created in Uniware (API)' : 'already in Uniware: nothing sent'}${note}`,
    });
  });
  bumpReview();
  if (done) {
    void flushChanges();
    // its Uniware status at once (read-only)
    await runPoSyncPass({ uids: [row.poUid], manual: true }).catch((err) => logError(LOG_SOURCE.APP, `${LOG} status read of ${row.saleOrderCode} failed`, err));
  }
};

/*
 * channelProductId (the channel's SKU, 2026-12-14) is not in Uniware's create docs. Safety net (user 2026-12-14: try it on
 * prod, safely): Uniware refuses an order that carries it -> the same order is sent once more WITHOUT it, so no create
 * fails because of it. Only THAT order (2026-12-28: one refusal used to stop the channel SKU for every order until a
 * restart: 46 orders went without it). Refused without a reason -> first the same request again (all 4 were such).
 */
const hasChannelSku = (payload: Record<string, unknown>): boolean =>
  ((payload.saleOrder as { saleOrderItems?: Record<string, unknown>[] } | undefined)?.saleOrderItems ?? []).some((i) => 'channelProductId' in i);
const withoutChannelSku = (payload: Record<string, unknown>): Record<string, unknown> => {
  const so = payload.saleOrder as Record<string, unknown>;
  const items = (so.saleOrderItems as Record<string, unknown>[]).map(({ channelProductId: _drop, ...rest }) => rest);
  return { ...payload, saleOrder: { ...so, saleOrderItems: items } };
};
const errorText = (err: unknown): string => (refusalMessages(err) ?? [err instanceof Error ? err.message : String(err)]).join(' | ').slice(0, 2000);

const SHAPE_LABEL = { quantity: 'SKU + qty', perUnit: 'one row per unit', '': 'as prod' } as const;

/**
 * DEV TEST MODE (test-mode.ts): the same request as prod, moved to the test facility / channel as TEST-<code>-<row>;
 * then read back and compared unit by unit. Nothing of the PO is marked or changed; the result goes to the bell of who
 * asked + the log + this queue row (created = all units there, failed = short / refused, with the reason).
 */
const testCreateOne = async (row: UniwareCreate, api: UniwarePoster) => {
  const upload = await AppDataSource.getRepository(PoUpload).findOne({ select: ['id', 'uniwareCsvUrl', 'source'], where: { id: row.uploadId } });
  const po = await AppDataSource.getRepository(MasterPurchaseOrder).findOne({ select: ['uid', 'orderNo1', 'facility', 'channel'], where: { uid: row.poUid } });
  if (!upload?.uniwareCsvUrl || !po) return finishTest(row, false, 'TEST: the PO or its sale order CSV is gone');
  const built = await requestFor(upload, po, env.uniwareCreate.orderPhone);
  if (!built.request) return finishTest(row, false, `TEST: not sent, missing: ${built.missing.join('; ')}`);
  const { request } = built;
  const code = testCodeOf(row.saleOrderCode, row.id);
  const facility = env.uniwareTest.facility;
  let payload = toTestPayload(request.payload, code);
  const sizes = { items: request.items, orderValue: request.value.toFixed(2) };
  try {
    try {
      await api.post(UNIWARE_CREATE.CREATE_SO, payload, facility);
    } catch (err) {
      if (isThrottled(err) || refusalMessages(err) === null || !hasChannelSku(payload)) throw err;
      if (await readSaleOrder(api, code, facility).catch(() => null)) throw err;
      payload = withoutChannelSku(payload);
      await api.post(UNIWARE_CREATE.CREATE_SO, payload, facility);
    }
  } catch (err) {
    if (isThrottled(err)) throw err;
    if (!(await readSaleOrder(api, code, facility).catch(() => null))) return finishTest(row, false, `TEST ${code} in ${facility}: Uniware refused it: ${errorText(err)}`, sizes);
  }
  const back = await readSaleOrder(api, code, facility).catch(() => null);
  const rep = testReport(code, SHAPE_LABEL[env.uniwareTest.shape], sentUnits(payload), back ? uniwareUnits(back) : null);
  return finishTest(row, rep.ok, rep.text, sizes);
};

const finishTest = async (row: UniwareCreate, ok: boolean, text: string, extra: Partial<UniwareCreate> = {}) => {
  await AppDataSource.getRepository(UniwareCreate).update({ id: row.id }, {
    status: ok ? UNIWARE_CREATE_STATUS.CREATED : UNIWARE_CREATE_STATUS.FAILED, finishedAt: new Date(), error: text.slice(0, 2000), ...extra,
  });
  (ok ? log.info : log.warn)(LOG_SOURCE.APP, `${LOG} ${text}`);
  await sendSystemNotices([row.requestedBy], text, UNIWARE_CREATE.TEST_LINK).catch((err) => logError(LOG_SOURCE.APP, `${LOG} test notice failed`, err));
  bumpReview();
};

/** saleOrder/create of one order with the safety net above; true = created without the channel SKU. */
const sendOrder = async (api: UniwarePoster, row: UniwareCreate, payload: Record<string, unknown>, facility: string): Promise<boolean> => {
  const send = (body: Record<string, unknown>) => api.post(UNIWARE_CREATE.CREATE_SO, body, facility);
  // another try only after a clear refusal of an order with the channel SKU that is really not in Uniware
  const mayTryAgain = async (err: unknown) => !isThrottled(err) && refusalMessages(err) !== null && hasChannelSku(payload)
    && !(await readSaleOrder(api, row.saleOrderCode, row.facility).catch(() => null));
  let refusal: unknown;
  try {
    await send(payload);
    return false;
  } catch (err) {
    if (!(await mayTryAgain(err))) throw err;
    refusal = err;
  }
  if (refusedWithoutReason(refusal)) {
    try {
      await send(payload);
      return false;
    } catch (err) {
      if (!(await mayTryAgain(err))) throw err;
      refusal = err;
    }
  }
  await send(withoutChannelSku(payload));
  logError(LOG_SOURCE.APP, `${LOG} ${row.saleOrderCode}: Uniware refused the order with channelProductId (${errorText(refusal)}), created it without the channel SKU (only this order)`, refusal);
  return true;
};

/**
 * Created: marked uploaded, then (2026-12-31) a bulk order sent as line + quantity is read back. Fewer units in Uniware =
 * in History, in the log and a bell notice to the person who asked. The read-back never fails the create.
 */
const finishCreated = async (row: UniwareCreate, api: UniwarePoster, request: CreateRequest, sizes: Partial<UniwareCreate>, note = '') => {
  const short = request.checkUnits
    ? shortUnits(request.items, await readSaleOrder(api, row.saleOrderCode, row.facility).catch(() => null))
    : null;
  await finish(row, UNIWARE_CREATE_STATUS.CREATED, sizes, `${note}${short ? `. CHECK: ${short}` : ''}`);
  if (!short) return;
  logError(LOG_SOURCE.APP, `${LOG} ${row.saleOrderCode}: ${short} after the create (channel does not keep the quantity?)`, new Error(short));
  await sendSystemNotices([row.requestedBy], `${row.saleOrderCode} was created, but ${short}. Please check it in Uniware before it is packed.`, UNIWARE_CREATE.SHORT_LINK)
    .catch((err) => logError(LOG_SOURCE.APP, `${LOG} units notice of ${row.saleOrderCode} failed`, err));
};

/** Works one claimed row; throws only a 429 (the round stops). */
const createOne = async (row: UniwareCreate, api: UniwarePoster) => {
  if (env.uniwareTest.on) return testCreateOne(row, api);
  // 1. already there?
  if (await readSaleOrder(api, row.saleOrderCode, row.facility)) return finish(row, UNIWARE_CREATE_STATUS.EXISTS);

  // 2. the request
  const upload = await AppDataSource.getRepository(PoUpload).findOne({ select: ['id', 'uniwareCsvUrl', 'source'], where: { id: row.uploadId } });
  const po = await AppDataSource.getRepository(MasterPurchaseOrder).findOne({ select: ['uid', 'orderNo1', 'facility', 'channel'], where: { uid: row.poUid } });
  if (!upload?.uniwareCsvUrl || !po) return finish(row, UNIWARE_CREATE_STATUS.FAILED, { error: 'the PO or its sale order CSV is gone' });
  if (po.orderNo1 !== row.saleOrderCode) return finish(row, UNIWARE_CREATE_STATUS.FAILED, { error: `the PO's sale order code changed to ${po.orderNo1 ?? '-'}: ask again` });
  const built = await requestFor(upload, po, env.uniwareCreate.orderPhone);
  if (!built.request) return finish(row, UNIWARE_CREATE_STATUS.FAILED, { error: `not sent, missing: ${built.missing.join('; ')}` });
  const { request } = built;
  if (request.saleOrderCode !== row.saleOrderCode) return finish(row, UNIWARE_CREATE_STATUS.FAILED, { error: `the CSV says ${request.saleOrderCode}, the PO ${row.saleOrderCode}` });
  const sizes = { items: request.items, orderValue: request.value.toFixed(2) };

  // 3. create; any error -> read back
  try {
    const noChannelSku = await sendOrder(api, row, request.payload, request.facility);
    log.info(LOG_SOURCE.APP, `${LOG} created ${row.saleOrderCode} (${request.items} unit(s), ${request.value})`);
    return await finishCreated(row, api, request, sizes, noChannelSku ? ' without the channel SKU (Uniware refused it)' : '');
  } catch (err) {
    if (isThrottled(err)) throw err;
    const there = await readSaleOrder(api, row.saleOrderCode, row.facility).catch(() => null);
    if (there) return finishCreated(row, api, request, sizes);
    const refused = refusalMessages(err) !== null;
    const again = !refused && row.attempts < UNIWARE_CREATE.MAX_ATTEMPTS;
    logError(LOG_SOURCE.APP, `${LOG} ${row.saleOrderCode} ${refused ? 'refused by Uniware' : again ? 'failed, will try again' : 'failed'}`, err);
    return finish(row, again ? UNIWARE_CREATE_STATUS.QUEUED : UNIWARE_CREATE_STATUS.FAILED, { ...sizes, error: errorText(err) });
  }
};

// ---- the worker --------------------------------------------------------------------------------------------------------

let running = false;
let again = false;
let timer: NodeJS.Timeout | undefined;

/** Takes a queued row for this server (another server may take it first). */
const claim = async (id: string): Promise<UniwareCreate | null> => {
  const r = await AppDataSource.getRepository(UniwareCreate).createQueryBuilder().update()
    .set({ status: UNIWARE_CREATE_STATUS.CREATING, startedAt: new Date(), attempts: () => 'attempts + 1' })
    .where('id = :id AND status = :queued', { id, queued: UNIWARE_CREATE_STATUS.QUEUED }).execute();
  return r.affected ? AppDataSource.getRepository(UniwareCreate).findOneBy({ id }) : null;
};

/**
 * Create in Uniware switched off (2026-12-31, user): waiting orders are taken out, so each order goes only one way (the CSV,
 * or Create again once it is on). One being sent right now finishes.
 */
export const takeOutQueued = async (): Promise<number> => {
  const r = await AppDataSource.getRepository(UniwareCreate).update(
    { status: UNIWARE_CREATE_STATUS.QUEUED }, { status: UNIWARE_CREATE_STATUS.FAILED, error: UNIWARE_CREATE_TAKEN_OUT, finishedAt: new Date() },
  );
  if (r.affected) {
    log.info(LOG_SOURCE.APP, `${LOG} switched off: ${r.affected} waiting order(s) taken out`);
    bumpReview();
  }
  return r.affected ?? 0;
};

/** One round over the queue; true = a 429 stopped it. */
export const runCreateRound = async (api: UniwarePoster = poUniwareClient()): Promise<{ throttled: boolean }> => {
  if (!(await getSoSettings()).createEnabled) {
    await takeOutQueued();
    return { throttled: false };
  }
  const queued = await AppDataSource.getRepository(UniwareCreate).find({ select: ['id'], where: { status: UNIWARE_CREATE_STATUS.QUEUED }, order: { id: 'ASC' }, take: 100 });
  const result = await runGentle(queued, { concurrency: UNIWARE_CREATE.CONCURRENCY, gapMs: UNIWARE_CREATE.CALL_GAP_MS }, async ({ id }) => {
    const row = await claim(id);
    if (!row) return;
    try {
      await createOne(row, api);
    } catch (err) {
      // 429: back in the queue for the next round; anything else unexpected: kept with its reason
      const throttled = isThrottled(err);
      await finish(row, throttled || row.attempts < UNIWARE_CREATE.MAX_ATTEMPTS ? UNIWARE_CREATE_STATUS.QUEUED : UNIWARE_CREATE_STATUS.FAILED, { error: errorText(err) })
        .catch((e) => logError(LOG_SOURCE.APP, `${LOG} could not save the state of ${row.saleOrderCode}`, e));
      if (throttled) throw err;
    }
  });
  return { throttled: result.throttled };
};

/** Starts a round now (or right after the one running). Never throws. */
export const kickUniwareCreate = (): void => {
  if (!env.uniwareCreate.enabled) return;
  if (running) {
    again = true;
    return;
  }
  running = true;
  void runCreateRound()
    .catch((err) => logError(LOG_SOURCE.APP, `${LOG} round failed`, err))
    .finally(() => {
      running = false;
      if (again) {
        again = false;
        kickUniwareCreate();
      }
    });
};

/** server.ts: rows left "creating" by a stop go back to the queue; then a round now and one every minute. */
export const startUniwareCreate = (): { stop: () => void } | undefined => {
  if (!env.uniwareCreate.enabled) return undefined;
  void AppDataSource.getRepository(UniwareCreate)
    .update({ status: UNIWARE_CREATE_STATUS.CREATING }, { status: UNIWARE_CREATE_STATUS.QUEUED })
    .then(() => kickUniwareCreate())
    .catch((err) => logError(LOG_SOURCE.APP, `${LOG} could not reset unfinished rows`, err));
  timer = setInterval(kickUniwareCreate, 60_000);
  log.info(LOG_SOURCE.APP, env.uniwareTest.on
    ? `${LOG} TEST MODE: every create goes to ${env.uniwareTest.facility} / ${env.uniwareTest.channel} as TEST-<code>-<n>, shape ${env.uniwareTest.shape || 'as prod'}`
    : `${LOG} on (creates sale orders in Uniware when asked)`);
  return { stop: () => clearInterval(timer) };
};
