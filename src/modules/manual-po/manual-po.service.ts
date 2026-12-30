import { randomUUID } from 'crypto';
import { AppDataSource } from '../../config/data-source';
import {
  BRAND_NAMES, ERROR_CODES, MANUAL_PO, MANUAL_PO_BRAND, MANUAL_PO_COLUMNS, NEW_PO_STATUS, NO_BRAND, OTHERS_CHANNEL, PO_IMPORTED_FROM,
  SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, TABLES,
} from '../../constants';
import { CACHE_NS } from '../../constants/cache';
import { AppState, DetailsPurchaseOrder, MasterPurchaseOrder, ShipmentLog } from '../../entities';
import { appError } from '../../utils/AppError';
import { forgetCache } from '../cache/cache.service';
import { channelChoice, ChannelChoice } from '../pepims-sync/mapping';
import { flushChanges } from '../po-overview/po-overview.live';
import { todayIst } from '../po-validation/validate-po';
import { ManualPoDraft, readManualPos } from './manual-po.rules';

/*
 * PO upload in the PEPIMS format (2026-12-30; constants/manual-po.ts). check = the plan, nothing saved; apply = the same
 * check again, then every PO of the file in one transaction. The rows are what PEPIMS writes (Active, planning
 * Confirmed, updated values = the PO's), grouped as the PEPIMS sync groups a name it does not know (channel Others /
 * Bulk Marketing / Bulk Institutional + the name in partyName), so the same PO typed into PEPIMS too is LINKED by the
 * sync (same channel + PO number), not added twice.
 */

export interface ManualPoPlan extends ManualPoDraft {
  group: string | null;
  /** The warehouse picked for it ('' = not picked yet). */
  facility: string;
}
export interface ManualPoCheck {
  fileName: string;
  counts: { pos: number; lines: number; withErrors: number };
  /** Every PO is clean and has its warehouse: Save is possible. */
  ready: boolean;
  pos: ManualPoPlan[];
}
interface Facility { id: number; code: string }
interface Prepared { check: ManualPoCheck; choices: Map<string, ChannelChoice>; facilities: Map<string, Facility>; skus: Map<string, { code: string; brand: string }> }

const settings = async (): Promise<{ enabled: boolean }> => {
  const row = await AppDataSource.getRepository(AppState).findOneBy({ key: MANUAL_PO.SETTINGS_KEY });
  return { enabled: row?.value?.enabled !== false };
};
export const saveManualPoSettings = async (body: Record<string, unknown>): Promise<{ enabled: boolean }> => {
  if (typeof body.enabled !== 'boolean') throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails({ enabled: 'enabled must be true or false' });
  await AppDataSource.getRepository(AppState).save({ key: MANUAL_PO.SETTINGS_KEY, value: { enabled: body.enabled }, updatedAt: new Date() });
  return { enabled: body.enabled };
};

const activeFacilities = async (): Promise<Facility[]> =>
  (await AppDataSource.query<{ id: number; code: string }[]>(`SELECT id, code FROM ${TABLES.MASTER_FACILITIES} WHERE is_active = 1 ORDER BY code`))
    .map((f) => ({ id: Number(f.id), code: f.code }));

/** What the screen needs: the switch, the columns (template + header names) and the warehouses. */
export const manualPoFormat = async () => ({
  ...(await settings()), columns: MANUAL_PO_COLUMNS, maxRows: MANUAL_PO.MAX_ROWS, facilities: (await activeFacilities()).map((f) => f.code),
});

const key = (v: string): string => v.trim().toLowerCase();

/** Our channel names (display names + other spellings, any case) and the exact display names. */
const channelNames = async () => {
  const rows = await AppDataSource.query<{ name: string; aliases: unknown }[]>(`SELECT display_name name, db_aliases aliases FROM ${TABLES.MASTER_CHANNELS}`);
  const aliases = new Map<string, string>();
  for (const r of rows) {
    const list: unknown = typeof r.aliases === 'string' ? JSON.parse(r.aliases) : r.aliases;
    for (const a of [r.name, ...(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [])]) aliases.set(key(a), r.name);
  }
  return { display: new Set(rows.map((r) => r.name)), aliases };
};

const prepare = async (body: Record<string, unknown>): Promise<Prepared> => {
  if (!(await settings()).enabled) throw appError(ERROR_CODES.MANUAL_PO_OFF);
  const rows = Array.isArray(body.rows) ? body.rows.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object') : [];
  if (rows.length > MANUAL_PO.MAX_ROWS) throw appError(ERROR_CODES.MANUAL_PO_TOO_MANY, rows.length, MANUAL_PO.MAX_ROWS);
  const drafts = readManualPos(rows, todayIst(new Date()));
  if (!drafts.length) throw appError(ERROR_CODES.MANUAL_PO_EMPTY);
  const picked = (body.facilities && typeof body.facilities === 'object' ? body.facilities : {}) as Record<string, unknown>;

  const poNumbers = [...new Set(drafts.map((d) => d.poNumber).filter(Boolean))];
  const codes = [...new Set(drafts.flatMap((d) => d.lines.map((l) => l.skuCode)).filter(Boolean))];
  const [names, facilityList, existing, skuRows] = await Promise.all([
    channelNames(),
    activeFacilities(),
    poNumbers.length
      ? AppDataSource.query<{ uid: string; channel: string | null; poNumber: string; partyName: string | null }[]>(
        `SELECT uid, channel, poNumber, partyName FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE poNumber IN (?)`, [poNumbers])
      : [],
    codes.length
      ? AppDataSource.query<{ code: string; brand: string | null }[]>(`SELECT pep_code code, brand_name brand FROM ${TABLES.MASTER_SKUS} WHERE pep_code IN (?)`, [codes])
      : [],
  ]);
  const facilities = new Map(facilityList.map((f) => [f.code, f]));
  const skus = new Map(skuRows.map((s) => [key(s.code), { code: s.code, brand: s.brand ?? '' }]));
  const choices = new Map<string, ChannelChoice>();
  const inFile = new Map<string, string>();

  const pos = drafts.map((d): ManualPoPlan => {
    // PEPIMS's grouping; a name that is one of our channels (any spelling) is refused
    const choice = d.platform ? channelChoice(d.platform, { channels: names.display, facilities: new Map(), statuses: new Map(), partners: new Map(), locations: new Map() }) : null;
    const ours = names.aliases.get(key(d.platform)) ?? (choice && !choice.partyName ? choice.channel : null);
    if (d.platform && !choice) d.errors.unshift(`Platform "${d.platform}" is a test name: not saved`);
    else if (ours === OTHERS_CHANNEL.NAME) d.errors.unshift('Platform: write the vendor or buyer\'s name, not "Others"');
    else if (ours) d.errors.unshift(`"${d.platform}" is our channel ${ours}: its POs come in by email, the robots or Manual Upload, not by this format`);
    else if (choice && d.poNumber) {
      choices.set(d.key, choice);
      const poKey = `${key(choice.channel)}|${key(d.poNumber)}`;
      const twin = inFile.get(poKey);
      if (twin) d.errors.push(`PO Number ${d.poNumber} is also used by "${twin}" in this file: a PO number can be saved once`);
      else inFile.set(poKey, d.platform);
    }
    for (const e of existing.filter((x) => key(x.poNumber) === key(d.poNumber))) {
      const who = `${e.partyName ?? e.channel ?? 'no channel'}, UID ${e.uid}`;
      if (choice && key(e.channel ?? '') === key(choice.channel)) d.errors.push(`PO Number ${d.poNumber} is already in POST FG (${who})`);
      else d.warnings.push(`PO Number ${d.poNumber} is also in POST FG for another channel (${who}): check it is not the same PO`);
    }
    for (const l of d.lines) if (l.skuCode && !skus.has(key(l.skuCode))) d.warnings.push(`Row ${l.row}: ${l.skuCode} is not in our SKU master`);
    const wanted = picked[d.key];
    const facility = typeof wanted === 'string' ? wanted : '';
    if (facility && !facilities.has(facility)) d.errors.push(`Warehouse "${facility}" is not an active warehouse`);
    return { ...d, group: choices.get(d.key)?.poGroup ?? null, facility };
  });
  const withErrors = pos.filter((p) => p.errors.length).length;
  const fileName = typeof body.fileName === 'string' ? body.fileName.trim().slice(0, MANUAL_PO.FILE_NAME_MAX) : '';
  return {
    check: {
      fileName, counts: { pos: pos.length, lines: pos.reduce((n, p) => n + p.lines.length, 0), withErrors },
      ready: !withErrors && pos.every((p) => !!p.facility), pos,
    },
    choices, facilities, skus,
  };
};

export const checkManualPos = async (body: Record<string, unknown>): Promise<ManualPoCheck> => (await prepare(body)).check;

const brandOf = (code: string, sku: { brand: string } | undefined): string => {
  const b = (sku?.brand ?? '').trim();
  return NO_BRAND.includes(b) ? (MANUAL_PO_BRAND.PREFIX[code.slice(0, 3).toUpperCase()] ?? MANUAL_PO_BRAND.OTHER) : (BRAND_NAMES[b.toLowerCase()] ?? b);
};

export const applyManualPos = async (body: Record<string, unknown>, userId: number): Promise<{ pos: { uid: string; poNumber: string; platform: string }[] }> => {
  const { check, choices, facilities, skus } = await prepare(body);
  if (check.counts.withErrors) throw appError(ERROR_CODES.MANUAL_PO_HAS_ERRORS, check.counts.withErrors).withDetails(check);
  const noWarehouse = check.pos.filter((p) => !p.facility).length;
  if (noWarehouse) throw appError(ERROR_CODES.MANUAL_PO_NO_WAREHOUSE, noWarehouse).withDetails(check);

  const now = new Date();
  const batchId = randomUUID();
  const saved: { uid: string; poNumber: string; platform: string }[] = [];
  try {
    await AppDataSource.transaction(async (m) => {
      for (const p of check.pos) {
        const choice = choices.get(p.key)!;
        const lines = p.lines.map((l) => {
          const sku = skus.get(key(l.skuCode));
          return { ...l, skuCode: sku?.code ?? l.skuCode, brandName: brandOf(l.skuCode, sku) };
        });
        const po = await m.getRepository(MasterPurchaseOrder).save(m.getRepository(MasterPurchaseOrder).create({
          entryDate: todayIst(now), poDate: p.poDate, facility: p.facility, facilityId: facilities.get(p.facility)!.id,
          channel: choice.channel, poGroup: choice.poGroup, partyName: choice.partyName, location: p.location, poNumber: p.poNumber,
          totalUnits: p.totals.qty, brandName: lines[0].brandName, statusActive: NEW_PO_STATUS.ACTIVE, statusPlanning: NEW_PO_STATUS.PLANNING,
          importedFrom: PO_IMPORTED_FROM.MANUAL, createdAt: now, updatedAt: now,
        }));
        await m.getRepository(DetailsPurchaseOrder).insert(lines.map((l) => ({
          srNo: l.srNo, skuName: l.productName, skuCode: l.skuCode, channelSkuCode: l.labelCode || null, qty: l.qty, gmv: l.gmv, poValue: l.poValue,
          updatedQty: l.qty, updatedGmv: l.gmv, updatedPoValue: l.poValue, brandName: l.brandName, poNumber: p.poNumber, shipmentOrderId: po.uid,
          createdAt: now, updatedAt: now,
        })));
        await m.getRepository(ShipmentLog).insert({
          shipmentUid: po.uid, userId, action: SHIPMENT_LOG_ACTION.CREATED, source: SHIPMENT_LOG_SOURCE.BULK_CSV, batchId, remark: MANUAL_PO.REMARK(check.fileName),
        });
        saved.push({ uid: String(po.uid), poNumber: p.poNumber, platform: p.platform });
      }
    });
  } catch (err) {
    // the same PO saved by someone else (or a second click) since the check: the unique key stops it, nothing is saved
    if ((err as { code?: string }).code === 'ER_DUP_ENTRY') throw appError(ERROR_CODES.MANUAL_PO_JUST_ADDED);
    throw err;
  }
  void forgetCache(CACHE_NS.PO_OVERVIEW_FILTERS);
  void forgetCache(CACHE_NS.PO_OVERVIEW_COUNTS);
  void flushChanges();
  return { pos: saved };
};
