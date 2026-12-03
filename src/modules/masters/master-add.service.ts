import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { readSettings } from '../d2c-transfers/settings';
import { testCodesOf } from '../d2c-transfers/test-mode';
import {
  ERROR_CODES, errorMessage, FK_ONLY_CHANNEL_IDS, IST_OFFSET_MS, MASTER_ADD, MASTER_LOG_ACTION, MASTER_LOG_SOURCE, MASTER_LOG_TYPE, MasterLogType, REVIEW_RECHECK,
  STOCK_BUCKETS, STOCK_FEEDS, STOCK_FORMULAS, STOCK_NOT_COUNTED, TABLES,
} from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { ActivityLog, DetailsChannel, MasterChannel, MasterChannelSku, MasterSku } from '../../entities';
import { appError } from '../../utils/AppError';
import { runJob } from '../../utils/log-call';
import { log } from '../../utils/logger';
import { recheckInReview } from '../po-review/recheck.service';
import { addedWith, logMasterChanges } from './master-log';
import { NewChannelSku, requestChannelSkuAdd } from './margin-requests';
import { forgetPoIssues } from '../po-issues/po-issues.cache';
import { forgetMasters } from './masters.cache';
import { ensureCommonSku } from '../common/registry';

/*
 * The Add forms of the Masters pages (user, 2026-10-27): PEP SKU, channel SKU, channel, channel location.
 *   - admin / developer only (the route checks the role);
 *   - EVERY field of the form is required and checked (format, range, the row not already there, what it points to
 *     exists); every problem is returned at once as VALIDATION_FAILED details { field, code, message }, nothing saved;
 *   - one transaction per add, with an activity_log AUDIT row and a master_change_logs "created" row (2026-10-28: the
 *     row's History; the optional `remark` of the form is kept there);
 *   - after a channel SKU or a location is added, that channel's POs in review are re-checked in the background
 *     (a mapping that was missing closes their issues at once).
 * Only ACTIVE rows count as duplicates of a channel SKU / location (2026-10-28): a wrong key is fixed by switching
 * the row off and adding the right one. Edit / switch off: master-edit.service.ts. Nothing is ever deleted.
 */

export type Problem = { field: string; code: string; message: string };
export interface Actor { id: number; email: string }
type Body = Record<string, unknown>;

/** Field checks: every problem collected, so the form shows them all at once. */
export const checker = (body: unknown) => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Body;
  const problems: Problem[] = [];
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...args: unknown[]) =>
    problems.push({ field, code, message: (errorMessage as (c: string, ...a: unknown[]) => string)(ERROR_CODES[code], ...args) });
  const has = (field: string) => problems.some((p) => p.field === field);
  /** Required text, trimmed; null when missing or bad. */
  const text = (field: string, max: number = MASTER_ADD.TEXT_MAX): string | null => {
    const v = b[field];
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return bad(field, 'FIELD_REQUIRED', field), null;
    if (typeof v !== 'string' && typeof v !== 'number') return bad(field, 'FIELD_NOT_TEXT', field), null;
    const s = String(v).trim();
    if (s.length > max) return bad(field, 'FIELD_TOO_LONG', field, max), null;
    return s;
  };
  const format = (field: string, f: { re: RegExp; rule: string }, upper = false): string | null => {
    const s = text(field);
    if (s === null) return null;
    const v = upper ? s.toUpperCase() : s;
    return f.re.test(v) ? v : (bad(field, 'FIELD_BAD_FORMAT', field, f.rule), null);
  };
  /** Required number above 0 (or within min..max). */
  const number = (field: string, range?: { min: number; max: number; int?: boolean }): number | null => {
    const v = b[field];
    if (v === undefined || v === null || v === '') return bad(field, 'FIELD_REQUIRED', field), null;
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/,/g, '').trim()) : NaN;
    if (!Number.isFinite(n)) return bad(field, 'FIELD_NOT_NUMBER', field), null;
    if (range ? n < range.min || n > range.max : n <= 0) return range ? bad(field, 'FIELD_OUT_OF_RANGE', field, range.min, range.max) : bad(field, 'FIELD_NOT_POSITIVE', field), null;
    if (range?.int && !Number.isInteger(n)) return bad(field, 'FIELD_NOT_INT_RANGE', field, range.min, range.max), null;
    return n;
  };
  const oneOf = (field: string, allowed: readonly string[]): string | null => {
    const s = text(field);
    if (s === null) return null;
    const hit = allowed.find((a) => a.toLowerCase() === s.toLowerCase());
    return hit ?? (bad(field, 'FIELD_NOT_ONE_OF', field, allowed.join(', ')), null);
  };
  const bool = (field: string): boolean | null => {
    const v = b[field];
    if (typeof v === 'boolean') return v;
    return bad(field, 'FIELD_REQUIRED', field), null;
  };
  /** Required list of texts (at least one). */
  const list = (field: string): string[] | null => {
    const v = b[field];
    const items = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : null;
    if (!items) return bad(field, 'FIELD_REQUIRED', field), null;
    const out = [...new Set(items.map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!out.length) return bad(field, 'FIELD_REQUIRED', field), null;
    if (out.some((x) => x.length > MASTER_ADD.TEXT_MAX)) return bad(field, 'FIELD_TOO_LONG', field, MASTER_ADD.TEXT_MAX), null;
    return out;
  };
  /** The optional remark of the save (2026-10-28): null when empty. */
  const remark = (): string | null => {
    const v = b.remark;
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return null;
    if (typeof v !== 'string') return bad('remark', 'FIELD_NOT_TEXT', 'remark'), null;
    return v.trim().length > MASTER_ADD.REMARK_MAX ? (bad('remark', 'FIELD_TOO_LONG', 'remark', MASTER_ADD.REMARK_MAX), null) : v.trim();
  };
  const done = () => {
    if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  };
  return { bad, has, text, format, number, oneOf, bool, list, remark, done };
};

/** The body has a non-empty value for an optional field. */
const hasValue = (body: unknown, field: string): boolean => {
  const v = body && typeof body === 'object' ? (body as Body)[field] : undefined;
  return v !== undefined && v !== null && v !== '';
};

const audit = (m: EntityManager, by: Actor, what: string) =>
  m.getRepository(ActivityLog).insert({ userId: by.id, method: 'AUDIT', path: what.slice(0, 255), status: 200, durationMs: 0, createdOn: new Date(Date.now() + IST_OFFSET_MS) });

/** The row's History: one "created" entry with every value it was added with. */
const logCreated = (m: EntityManager, by: Actor, type: MasterLogType, recordId: unknown, rowKey: string, values: Record<string, unknown>, remark: string | null) =>
  logMasterChanges(m, [{ type, recordId: recordId === undefined ? null : String(recordId), rowKey, action: MASTER_LOG_ACTION.CREATED, newValue: addedWith(values) }],
    by, MASTER_LOG_SOURCE.SCREEN, remark);

/** Re-check the channel's POs in review after a mapping was added (background; failures only logged). */
export const recheckChannel = (channel: string) => {
  // after the commit: a new channel SKU / location may make "still a problem?" fixed at once (2026-10-29)
  forgetPoIssues();
  void forgetMasters(); // the cached Masters lists (2026-11-10)
  void runJob('recheck', () => recheckInReview({ channels: [channel], trigger: REVIEW_RECHECK.TRIGGER.MASTER_ADD }), { channel }).catch(() => undefined);
};

const one = async <T>(m: EntityManager, sql: string, p: unknown[]): Promise<T | undefined> => ((await m.query(sql, p)) as T[])[0];

// ---- dropdowns -----------------------------------------------------------------------------------------------------

/** What the four forms pick from: channels, active facilities, PEP SKUs (for the channel SKU form), fixed lists. */
export const formOptions = async () => {
  const [channels, facilities, skus, types] = await Promise.all([
    AppDataSource.query(`SELECT id, display_name name, is_active active FROM ${TABLES.MASTER_CHANNELS} ORDER BY display_name`) as Promise<{ id: number; name: string; active: number }[]>,
    AppDataSource.query(`SELECT code, name FROM ${TABLES.MASTER_FACILITIES} WHERE is_active = 1 ORDER BY code`) as Promise<{ code: string; name: string | null }[]>,
    AppDataSource.query(`SELECT pep_code code, product_name name, brand_name brand, mrp, ean_code ean FROM ${TABLES.MASTER_SKUS} ORDER BY pep_code`) as Promise<{ code: string; name: string | null; brand: string | null; mrp: string | null; ean: string | null }[]>,
    AppDataSource.query(`SELECT DISTINCT product_type v FROM ${TABLES.MASTER_SKUS} WHERE product_type IS NOT NULL AND product_type <> '' ORDER BY 1`) as Promise<{ v: string }[]>,
  ]);
  return {
    // the Bulk Orders rows (OFF, only for the saved PO's channel FK) are not a channel to add masters to
    channels: channels.filter((c) => !FK_ONLY_CHANNEL_IDS.includes(Number(c.id))).map((c) => ({ id: Number(c.id), name: c.name, active: !!Number(c.active) })),
    facilities,
    pepSkus: skus.map((s) => ({ ...s, mrp: s.mrp === null ? null : Number(s.mrp) })),
    productTypes: types.map((t) => t.v),
    gstRates: MASTER_ADD.GST_RATES,
    appointment: MASTER_ADD.APPOINTMENT,
    buyerTypes: MASTER_ADD.BUYER_TYPES,
    states: MASTER_ADD.STATES,
    // a warehouse's in-transit stock settings (2026-11-02): bucket (with its defaults), feed and units formula
    stockBuckets: STOCK_BUCKETS,
    stockFeeds: STOCK_FEEDS,
    stockFormulas: Object.entries(STOCK_FORMULAS).map(([value, f]) => ({ value, label: f.label })),
    stockNotCounted: STOCK_NOT_COUNTED,
    // local D2C test mode (env.d2c.testOnly): the edit forms lock the D2C fields of rows that are not TEST_FACILITY rows
    d2cTestMode: { testOnly: env.d2c.testOnly, testFacilities: env.d2c.testOnly ? testCodesOf(await readSettings()) : [] },
  };
};

// ---- PEP SKU (master_skus) -----------------------------------------------------------------------------------------

export const addPepSku = async (body: unknown, by: Actor) => AppDataSource.transaction((m) => addPepSkuIn(m, body, by));

/** The same add inside the caller's transaction (Masters bulk upload, 2026-11-27). */
export const addPepSkuIn = async (m: EntityManager, body: unknown, by: Actor) => {
  const c = checker(body);
  const v = {
    pepCode: c.text('pepCode'), productName: c.text('productName'), brand: c.text('brand'), productType: c.text('productType'),
    mrp: c.number('mrp'), gstTaxType: c.oneOf('gstTaxType', MASTER_ADD.GST_RATES), eanCode: c.format('eanCode', MASTER_ADD.EAN),
    hsnCode: c.format('hsnCode', MASTER_ADD.HSN), lengthMm: c.number('lengthMm'), widthMm: c.number('widthMm'), heightMm: c.number('heightMm'),
    weightG: c.number('weightG'), shelfLife: c.number('shelfLife', { min: 1, max: 3650, int: true }), isActive: c.bool('isActive'),
  };
  const remark = c.remark();
  {
    if (v.pepCode && (await one(m, `SELECT id FROM ${TABLES.MASTER_SKUS} WHERE LOWER(pep_code) = LOWER(?) LIMIT 1`, [v.pepCode]))) c.bad('pepCode', 'FIELD_ALREADY_EXISTS', 'pepCode', v.pepCode);
    c.done();
    const now = new Date();
    // shared registry first (2026-12-02, Release A): the code's common_skus id, in this transaction
    const commonSkuId = await ensureCommonSku(m, v.pepCode!, { productName: v.productName });
    const r = await m.getRepository(MasterSku).insert({
      pepCode: v.pepCode!, productName: v.productName, brandName: v.brand, productType: v.productType, mrp: v.mrp, gstTaxType: v.gstTaxType,
      eanCode: v.eanCode, hsnCode: v.hsnCode, lengthMm: v.lengthMm, widthMm: v.widthMm, heightMm: v.heightMm,
      weightG: v.weightG, shelfLife: v.shelfLife, isActive: v.isActive, createdAt: now, updatedAt: now,
      commonSkuId: commonSkuId === null ? null : String(commonSkuId),
    });
    await audit(m, by, `masters: added PEP SKU ${v.pepCode}`);
    await logCreated(m, by, MASTER_LOG_TYPE.PEP_SKU, r.identifiers[0]?.id, v.pepCode!, v, remark);
    log.info(LOG_SOURCE.APP, `[masters] ${by.email} added PEP SKU ${v.pepCode}`);
    return { id: String(r.identifiers[0]?.id ?? ''), pepCode: v.pepCode };
  }
};

// ---- Channel SKU (master_channel_skus) -----------------------------------------------------------------------------

/** The channel code is already an active row of that channel (only active rows count, 2026-10-28). */
export const channelCodeTaken = async (m: EntityManager, channelId: number, channelCode: string): Promise<boolean> =>
  !!(await one(m, `SELECT id FROM ${TABLES.MASTER_CHANNEL_SKUS} WHERE channel_id = ? AND LOWER(TRIM(channel_code)) = LOWER(?) AND is_active = 1 LIMIT 1`, [channelId, channelCode]));

/**
 * Adds the row (when the margin request is approved: one approval since 2026-11-10): the insert + its activity and History rows, in
 * the caller's transaction. The caller re-checks the channel's POs in review once committed (recheckChannel).
 */
export const insertChannelSku = async (m: EntityManager, by: Actor, v: NewChannelSku, remark: string | null): Promise<string> => {
  const r = await m.getRepository(MasterChannelSku).insert({
    pepCode: v.pepCode, pepSkuId: v.pepSkuId, channelId: v.channelId, channelName: v.channelName, channelCode: v.channelCode,
    productName: v.productName, brandName: v.brand, mrp: v.mrp, margin: v.margin, rateAfterMargin: v.rateAfterMargin, eanCode: v.eanCode,
  });
  const id = String(r.identifiers[0]?.id ?? '');
  await audit(m, by, `masters: added channel SKU ${v.channelName} ${v.channelCode} -> ${v.pepCode}`);
  await logCreated(m, by, MASTER_LOG_TYPE.CHANNEL_SKU, id, `${v.channelName} | ${v.channelCode}`,
    { channel: v.channelName, channelCode: v.channelCode, pepCode: v.pepCode, productName: v.productName, brand: v.brand, mrp: v.mrp,
      marginPercent: Math.round(v.margin * 10000) / 100, rateAfterMargin: v.rateAfterMargin, eanCode: v.eanCode }, remark);
  log.info(LOG_SOURCE.APP, `[masters] ${by.email} mapped ${v.channelName} ${v.channelCode} -> ${v.pepCode}`);
  return id;
};

/**
 * POST /masters/channel-skus: the row is checked as before, then saved as a MARGIN REQUEST (2026-11-06, two-layer
 * approval of margins): it is added to master_channel_skus when it is approved. Since 2026-11-10 (user) a new channel SKU
 * needs ONE approval (Operations Manager / admin / developer); changes to existing rows keep two.
 */
export const addChannelSku = async (body: unknown, by: Actor) => AppDataSource.transaction((m) => addChannelSkuIn(m, body, by));

/** The same add inside the caller's transaction (Masters bulk upload, 2026-11-27: every row of a file, all or nothing). */
export const addChannelSkuIn = async (m: EntityManager, body: unknown, by: Actor) => {
  const c = checker(body);
  const v = {
    channelId: c.number('channelId', { min: 1, max: 2_147_483_647, int: true }), channelCode: c.text('channelCode'), pepCode: c.text('pepCode'),
    productName: c.text('productName'), brand: c.text('brand'), mrp: c.number('mrp'), marginPercent: c.number('marginPercent', { min: 0, max: 100 }),
    rateAfterMargin: c.number('rateAfterMargin'), eanCode: c.format('eanCode', MASTER_ADD.EAN),
  };
  const remark = c.remark();
  if (v.mrp !== null && v.rateAfterMargin !== null && v.rateAfterMargin > v.mrp) c.bad('rateAfterMargin', 'FIELD_OUT_OF_RANGE', 'rateAfterMargin', 0, v.mrp);
  {
    const channel = v.channelId ? await one<{ id: number; display_name: string }>(m, `SELECT id, display_name FROM ${TABLES.MASTER_CHANNELS} WHERE id = ?`, [v.channelId]) : undefined;
    if (v.channelId && !channel) c.bad('channelId', 'FIELD_NOT_FOUND', 'channelId', String(v.channelId));
    const sku = v.pepCode ? await one<{ id: number; pep_code: string }>(m, `SELECT id, pep_code FROM ${TABLES.MASTER_SKUS} WHERE LOWER(pep_code) = LOWER(?) LIMIT 1`, [v.pepCode]) : undefined;
    if (v.pepCode && !sku) c.bad('pepCode', 'FIELD_NOT_FOUND', 'pepCode', v.pepCode);
    if (channel && v.channelCode && (await channelCodeTaken(m, channel.id, v.channelCode))) {
      c.bad('channelCode', 'FIELD_ALREADY_EXISTS', 'channelCode', `${channel.display_name} ${v.channelCode}`);
    }
    c.done();
    const row: NewChannelSku = {
      channelId: channel!.id, channelName: channel!.display_name, channelCode: v.channelCode!, pepCode: sku!.pep_code, pepSkuId: Number(sku!.id),
      productName: v.productName, brand: v.brand, mrp: v.mrp, margin: Math.round((v.marginPercent! / 100) * 10000) / 10000,
      rateAfterMargin: v.rateAfterMargin, eanCode: v.eanCode,
    };
    const requestId = await requestChannelSkuAdd(m, row, by, remark);
    log.info(LOG_SOURCE.APP, `[masters] ${by.email} asked to map ${row.channelName} ${row.channelCode} -> ${row.pepCode} (margin request #${requestId})`);
    return { requestId, channel: row.channelName };
  }
};

// ---- Channel (master_channels) -------------------------------------------------------------------------------------

export const addChannel = async (body: unknown, by: Actor) => AppDataSource.transaction((m) => addChannelIn(m, body, by));

/** The same add inside the caller's transaction (Masters bulk upload, 2026-11-27). */
export const addChannelIn = async (m: EntityManager, body: unknown, by: Actor) => {
  const c = checker(body);
  const v = { displayName: c.text('displayName'), slug: c.format('slug', MASTER_ADD.SLUG), aliases: c.list('aliases'), isActive: c.bool('isActive') };
  const remark = c.remark();
  {
    const all = (await m.query(`SELECT id, slug, display_name, db_aliases FROM ${TABLES.MASTER_CHANNELS}`)) as { id: number; slug: string; display_name: string; db_aliases: string[] | string | null }[];
    const lc = (s: string) => s.trim().toLowerCase();
    const taken = new Map<string, string>();
    for (const ch of all) {
      const aliases = Array.isArray(ch.db_aliases) ? ch.db_aliases : ch.db_aliases ? (JSON.parse(ch.db_aliases) as string[]) : [];
      for (const n of [ch.display_name, ch.slug, ...aliases]) taken.set(lc(n), ch.display_name);
    }
    if (v.displayName && all.some((ch) => lc(ch.display_name) === lc(v.displayName!))) c.bad('displayName', 'FIELD_ALREADY_EXISTS', 'displayName', v.displayName);
    if (v.slug && all.some((ch) => lc(ch.slug) === lc(v.slug!))) c.bad('slug', 'FIELD_ALREADY_EXISTS', 'slug', v.slug);
    // another channel's name / alias would make PO intake pick the wrong channel
    const clash = (v.aliases ?? []).find((a) => taken.has(lc(a)));
    if (clash) c.bad('aliases', 'FIELD_ALREADY_EXISTS', 'aliases', `${clash} (used by ${taken.get(lc(clash))})`);
    c.done();
    const r = await m.getRepository(MasterChannel).insert({ displayName: v.displayName!, slug: v.slug!, dbAliases: v.aliases!, hasProcessor: false, isActive: v.isActive! });
    await audit(m, by, `masters: added channel ${v.displayName} (${v.slug})`);
    await logCreated(m, by, MASTER_LOG_TYPE.CHANNEL, r.identifiers[0]?.id, v.displayName!, v, remark);
    log.info(LOG_SOURCE.APP, `[masters] ${by.email} added channel ${v.displayName}`);
    return { id: Number(r.identifiers[0]?.id ?? 0), displayName: v.displayName };
  }
};

// ---- Channel location (details_channels) ---------------------------------------------------------------------------

export const addChannelLocation = async (body: unknown, by: Actor) => {
  const result = await AppDataSource.transaction((m) => addChannelLocationIn(m, body, by));
  recheckChannel(result.channel);
  return result;
};

/** The same add inside the caller's transaction (Masters bulk upload, 2026-11-27); the caller re-checks the channel. */
export const addChannelLocationIn = async (m: EntityManager, body: unknown, by: Actor) => {
  const c = checker(body);
  const v = {
    channelId: c.number('channelId', { min: 1, max: 2_147_483_647, int: true }), locationCode: c.text('locationCode'),
    uniwareCustomerCode: c.text('uniwareCustomerCode'), uniwareChannelCode: c.text('uniwareChannelCode'), facilityCode: c.text('facilityCode'),
    consigneeName: c.text('consigneeName'), consigneeGstNumber: c.format('consigneeGstNumber', MASTER_ADD.GSTIN, true),
    consigneeState: c.oneOf('consigneeState', MASTER_ADD.STATES), consigneePinCode: c.format('consigneePinCode', MASTER_ADD.PIN),
    shippingAddress: c.text('shippingAddress', MASTER_ADD.ADDRESS_MAX), billingAddress: c.text('billingAddress', MASTER_ADD.ADDRESS_MAX),
    buyerType: c.oneOf('buyerType', MASTER_ADD.BUYER_TYPES), buyerGstNumber: c.format('buyerGstNumber', MASTER_ADD.GSTIN, true), buyerState: c.oneOf('buyerState', MASTER_ADD.STATES),
    buyerPinCode: c.format('buyerPinCode', MASTER_ADD.PIN), tallyLedgerName: c.text('tallyLedgerName'), appointmentChannel: c.oneOf('appointmentChannel', MASTER_ADD.APPOINTMENT),
    // D2C internal transfers (2026-11-03): optional receiving facility (master_facilities.id) of a transfer location
    transferFacilityId: hasValue(body, 'transferFacilityId') ? c.number('transferFacilityId', { min: 1, max: 2_147_483_647, int: true }) : null,
  };
  const remark = c.remark();
  {
    const channel = v.channelId ? await one<{ id: number; display_name: string }>(m, `SELECT id, display_name FROM ${TABLES.MASTER_CHANNELS} WHERE id = ?`, [v.channelId]) : undefined;
    if (v.channelId && !channel) c.bad('channelId', 'FIELD_NOT_FOUND', 'channelId', String(v.channelId));
    // facility codes are exact (upper / lower case = main / child warehouse)
    const facility = v.facilityCode ? await one<{ id: number; code: string }>(m, `SELECT id, code FROM ${TABLES.MASTER_FACILITIES} WHERE code = ? AND is_active = 1`, [v.facilityCode]) : undefined;
    if (v.facilityCode && !facility) c.bad('facilityCode', 'FIELD_NOT_FOUND', 'facilityCode', v.facilityCode);
    if (v.transferFacilityId && !(await one(m, `SELECT id FROM ${TABLES.MASTER_FACILITIES} WHERE id = ? AND is_active = 1`, [v.transferFacilityId]))) {
      c.bad('transferFacilityId', 'FIELD_NOT_FOUND', 'transferFacilityId', String(v.transferFacilityId));
    }
    if (channel && v.locationCode && (await one(m, `SELECT id FROM ${TABLES.DETAILS_CHANNELS} WHERE channel_id = ? AND LOWER(TRIM(channel_location_code)) = LOWER(?) AND is_active = 1 LIMIT 1`, [channel.id, v.locationCode]))) {
      c.bad('locationCode', 'FIELD_ALREADY_EXISTS', 'locationCode', `${channel.display_name} ${v.locationCode}`);
    }
    c.done();
    const now = new Date();
    const r = await m.getRepository(DetailsChannel).insert({
      channelId: channel!.id, channelName: channel!.display_name, channelLocationCode: v.locationCode, uniwareCustomerCode: v.uniwareCustomerCode,
      channelCode: v.uniwareChannelCode, facilityCode: facility!.code, facilityId: facility!.id, consigneeName: v.consigneeName,
      consigneeGstNumber: v.consigneeGstNumber, consigneeState: v.consigneeState, consigneePinCode: v.consigneePinCode,
      finalShippingAddress: v.shippingAddress, finalBillingAddress: v.billingAddress, buyerType: v.buyerType, buyerGstNumber: v.buyerGstNumber,
      buyerState: v.buyerState, buyerPinCode: v.buyerPinCode, tallyLedgerName: v.tallyLedgerName, appointmentChannel: v.appointmentChannel,
      transferFacilityId: v.transferFacilityId, isActive: true, createdAt: now, updatedAt: now,
    });
    await audit(m, by, `masters: added location ${channel!.display_name} ${v.locationCode} (${facility!.code})`);
    await logCreated(m, by, MASTER_LOG_TYPE.LOCATION, r.identifiers[0]?.id, `${channel!.display_name} | ${v.locationCode}`,
      { ...v, channelId: undefined, transferFacilityId: v.transferFacilityId ?? undefined, channel: channel!.display_name }, remark);
    log.info(LOG_SOURCE.APP, `[masters] ${by.email} added location ${channel!.display_name} ${v.locationCode}`);
    return { id: String(r.identifiers[0]?.id ?? ''), channel: channel!.display_name };
  }
};
