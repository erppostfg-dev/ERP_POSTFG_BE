import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { ERROR_CODES, errorMessage, OPW_PICKLIST, TABLES } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { AppState, OpwPicklist } from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { readSaleOrder, type SoDetail } from '../po-uniware-sync/sale-order';
import { poUniwareClient, refusalMessages, UniwareHttpError, type UniwarePoster } from '../po-uniware-sync/uniware-client';
import type { OpwActor } from './opw-masters.service';

/*
 * Open PO Working: picklists in Uniware (rollout item 9, 2026-12-17, user: "do the picklist part by looking at create
 * shipment and create picklist, both in the Uniware API lists"). Uniware docs used:
 *   - shippingPackage/create { saleOrderCode, saleOrderItemCodes[] } -> shippingPackageCode (Facility header);
 *   - picker/picklist/manual/create { shippingPackageCodes[], destination INVOICING | STAGING } or
 *     picker/picklist/staging/manual/create { shippingPackageCodes[] } (staging to invoicing) -> picklist { code }.
 * Flow (planner ticks POs on Open PO Working, one warehouse):
 *   1. PREVIEW (reads only, any viewer, works with the switch off): saleorder/get per PO -> ready (a shipping package
 *      in CREATED), needs a package (allocated items not in a package yet), already picking (skipped, never twice),
 *      not allocated / not in Uniware / no code / another warehouse (skipped with why).
 *   2. CREATE (switch OPW_PICKLIST_ENABLED + permission "Open PO Working: picklists in Uniware"): the preview is read
 *      AGAIN (fresh), shipping packages made for the 'needs a package' POs, then ONE picklist for every ready package.
 *      Destination (2026-12-24): the press's own choice, else the warehouse's default, else the general default.
 *      One create per warehouse at a time. Every press = one opw_picklists row (who, POs, packages, Uniware's code or
 *      error). POST_FG never cancels or edits a picklist / package: undo stays with the warehouse in Uniware.
 *   3. ALLOCATE FIRST (2026-12-29, PM's 'Allocate inventory'; own switch OPW_ALLOCATE_ENABLED, asked per press): a PO with no
 *      stock allocated and no package gets saleOrder/b2b/allocate/inventory for all its open items, then is READ AGAIN: what
 *      Uniware holds decides, never its answer alone (also after a timeout). Only part allocated = left out + said so.
 * Our own table + app_state + these three Uniware writes only; never the PO tables.
 */

type Raw = Record<string, unknown>;
type Destination = (typeof OPW_PICKLIST.DEFAULTS)['destination'];
type State = (typeof OPW_PICKLIST.STATE)[keyof typeof OPW_PICKLIST.STATE];
/** destination = the general default; warehouses = a default per warehouse code (wins over the general one). */
export interface PicklistSettings { destination: Destination; maxPos: number; warehouses: Record<string, Destination> }
export interface PreviewRow {
  uid: number; poNumber: string; channel: string; warehouse: string; saleOrderCode: string | null;
  state: State; reason: string | null;
  /** Shipping packages already in CREATED (go into the picklist as they are). */
  packages: string[];
  /** Allocated sale order items not in a package yet (a package is made for them first). */
  items: string[];
  units: number;
  /** Not allocated at all: the items an 'allocate first' press asks Uniware for. */
  toAllocate?: { items: string[]; units: number };
}

const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const msg = errorMessage as (c: string, ...a: unknown[]) => string;
const ID_RE = /^[1-9]\d{0,17}$/;
const busy = new Set<string>();
const DESTINATIONS = Object.values(OPW_PICKLIST.DESTINATION) as string[];
const plain = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/<[\s\S]*/, '').replace(/:\s*$/, '').trim();
type Step = keyof typeof OPW_PICKLIST.STEP;

/** A Uniware failure in plain words: what we tried, why it failed, what to do (shown as is in the FE). */
export const uniwareProblem = (err: unknown, step: Step): string => {
  const what = OPW_PICKLIST.STEP[step];
  const P = OPW_PICKLIST.PROBLEM;
  const refused = refusalMessages(err);
  if (refused) {
    const why = refused.filter(Boolean).join(' | ');
    return (!why || why.startsWith('{') ? P.noReason(what, why || 'empty') : P.refused(what, why)).slice(0, 2000);
  }
  if (err instanceof UniwareHttpError) {
    if (/login failed/i.test(err.message)) return P.login;
    if (err.status === 401 || err.status === 403) return P.forbidden(what, err.status);
    if (err.status === 404) return P.notFound(what);
    if (err.status === 429) return P.busy(what);
    if (err.status >= 500) return P.server(what, err.status);
    return P.http(what, err.status);
  }
  const text = plain(err);
  if (/timeout|aborted|fetch failed|ECONN|ENOTFOUND|socket/i.test(text)) return P.noAnswer(what);
  return P.refused(what, text).slice(0, 2000);
};

/** The Uniware client, or a clear 503 when this server has no Uniware login. */
const uniware = (api?: UniwarePoster): UniwarePoster => {
  if (api) return api;
  try {
    return poUniwareClient();
  } catch {
    throw appError(ERROR_CODES.OPW_PICKLIST_NO_UNIWARE);
  }
};

// ---- settings --------------------------------------------------------------------------------------------------------

const readSettings = async (): Promise<PicklistSettings> => {
  const row = await AppDataSource.getRepository(AppState).findOneBy({ key: OPW_PICKLIST.SETTINGS_KEY });
  const saved = (row?.value ?? {}) as Partial<PicklistSettings>;
  return { ...OPW_PICKLIST.DEFAULTS, ...saved, warehouses: { ...(saved.warehouses ?? {}) } };
};

/** The destination a press uses at this warehouse when the person picks none: the warehouse's own, else the general one. */
const defaultFor = (s: PicklistSettings, warehouse: string | null): { destination: Destination; source: string } => {
  const own = warehouse ? s.warehouses[warehouse] : undefined;
  return own ? { destination: own, source: OPW_PICKLIST.DEST_SOURCE.WAREHOUSE } : { destination: s.destination, source: OPW_PICKLIST.DEST_SOURCE.DEFAULT };
};

const destinationProblem = (field: string) => ({ field, code: 'FIELD_NOT_ONE_OF', message: msg(ERROR_CODES.FIELD_NOT_ONE_OF, field, DESTINATIONS.join(', ')) });

/**
 * PUT /po-working/picklists/settings (admin / developer): { destination?, maxPos?, warehouses? }. warehouses =
 * { <warehouse code>: <destination> | null } changes only the warehouses named (null = back to the general default).
 */
export const savePicklistSettings = async (body: unknown, by: OpwActor): Promise<PicklistSettings> => {
  const b = (body && typeof body === 'object' ? body : {}) as Raw;
  const problems: { field: string; code: string; message: string }[] = [];
  const next = await readSettings();
  if (b.destination !== undefined) {
    if (!DESTINATIONS.includes(txt(b.destination))) problems.push(destinationProblem('destination'));
    else next.destination = txt(b.destination) as Destination;
  }
  if (b.warehouses !== undefined) {
    if (!b.warehouses || typeof b.warehouses !== 'object' || Array.isArray(b.warehouses)) {
      problems.push({ field: 'warehouses', code: 'FIELD_NOT_OBJECT', message: OPW_PICKLIST.WAREHOUSES_PROBLEM.notObject });
    } else {
      for (const [rawCode, value] of Object.entries(b.warehouses as Raw)) {
        const code = rawCode.trim();
        const field = `warehouses.${code || '(empty)'}`;
        if (!code || code.length > 64) { problems.push({ field, code: 'FIELD_BAD_CODE', message: OPW_PICKLIST.WAREHOUSES_PROBLEM.badCode }); continue; }
        if (value === null || value === '') { delete next.warehouses[code]; continue; }
        if (!DESTINATIONS.includes(txt(value))) { problems.push(destinationProblem(field)); continue; }
        next.warehouses[code] = txt(value) as Destination;
      }
      if (Object.keys(next.warehouses).length > OPW_PICKLIST.WAREHOUSE_DEST_MAX) {
        problems.push({ field: 'warehouses', code: 'FIELD_TOO_MANY', message: OPW_PICKLIST.WAREHOUSES_PROBLEM.tooMany(OPW_PICKLIST.WAREHOUSE_DEST_MAX) });
      }
    }
  }
  if (b.maxPos !== undefined) {
    const n = Number(b.maxPos);
    if (!Number.isInteger(n) || n < 1 || n > OPW_PICKLIST.MAX_POS_LIMIT) problems.push({ field: 'maxPos', code: 'FIELD_NOT_INT_RANGE', message: msg(ERROR_CODES.FIELD_NOT_INT_RANGE, 'maxPos', 1, OPW_PICKLIST.MAX_POS_LIMIT) });
    else next.maxPos = n;
  }
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);
  await AppDataSource.getRepository(AppState).save({ key: OPW_PICKLIST.SETTINGS_KEY, value: { ...next } });
  const own = Object.entries(next.warehouses).map(([w, d]) => `${w} ${d}`).join(', ') || 'none';
  log.info(LOG_SOURCE.API, `[po-working] picklist settings saved by ${by.email} (destination ${next.destination}, warehouses: ${own}, max ${next.maxPos} POs)`);
  return next;
};

/** GET /po-working/picklists: switch, settings, the newest presses, warehouses of recent POs (for the Settings card). */
export const picklistOverview = async () => {
  const runs = await AppDataSource.query<Raw[]>(
    `SELECT p.id, p.facility_code AS warehouse, p.destination, p.status, p.po_uids AS poUids, p.lines, p.package_codes AS packageCodes,
            p.picklist_code AS picklistCode, p.error, p.created_at AS createdAt, p.finished_at AS finishedAt, u.email AS byEmail
       FROM ${TABLES.OPW_PICKLISTS} p LEFT JOIN ${TABLES.USERS} u ON u.id = p.user_id
      ORDER BY p.id DESC LIMIT ${OPW_PICKLIST.LIST_MAX}`);
  const recent = await AppDataSource.query<Raw[]>(
    `SELECT facility FROM ${TABLES.MASTER_PURCHASE_ORDERS}
      WHERE poDate >= CURDATE() - INTERVAL ${OPW_PICKLIST.WAREHOUSE_LIST_DAYS} DAY AND facility IS NOT NULL AND facility <> ''
      GROUP BY facility ORDER BY COUNT(*) DESC LIMIT ${OPW_PICKLIST.WAREHOUSE_LIST_MAX}`);
  const settings = await readSettings();
  const warehouses = [...new Set([...recent.map((r) => txt(r.facility).trim()), ...Object.keys(settings.warehouses)])].filter(Boolean);
  return { enabled: env.opwPicklist.enabled, settings, destinations: DESTINATIONS, warehouses, runs };
};

// ---- preview ---------------------------------------------------------------------------------------------------------

const cleanUids = (body: unknown, max: number): number[] => {
  const b = (body && typeof body === 'object' ? body : {}) as Raw;
  const list = Array.isArray(b.poUids) ? [...new Set(b.poUids.map((v) => txt(v).trim()))] : [];
  if (!list.length || list.length > max || list.some((u) => !ID_RE.test(u))) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'poUids', code: 'FIELD_NOT_ID_LIST', message: msg(ERROR_CODES.FIELD_NOT_ID_LIST, 'poUids', max) }]);
  }
  return list.map(Number);
};

/** One PO's sale order -> what a picklist can do with it. */
export const classifySaleOrder = (so: SoDetail | null): Pick<PreviewRow, 'state' | 'reason' | 'packages' | 'items' | 'units' | 'toAllocate'> => {
  if (!so) return { state: OPW_PICKLIST.STATE.NOT_IN_UNIWARE, reason: OPW_PICKLIST.REASON.not_in_uniware, packages: [], items: [], units: 0 };
  const picked = so.packages.filter((p) => OPW_PICKLIST.PACKAGE_PICKED.includes(p.status));
  if (picked.length) return { state: OPW_PICKLIST.STATE.PICKED, reason: OPW_PICKLIST.REASON.picked(picked.map((p) => p.code).join(', ')), packages: [], items: [], units: 0 };
  const packages = so.packages.filter((p) => p.status === OPW_PICKLIST.PACKAGE_READY).map((p) => p.code);
  const qtyOf = (i: SoDetail['items'][number]) => Math.max(1, i.total - i.cancelled);
  // Uniware does not always name the package on the item (live 2026-12-28): what the packages hold per SKU decides then
  const live = so.packages.filter((p) => p.status !== OPW_PICKLIST.PACKAGE_DEAD);
  const unknown = live.some((p) => !p.lines?.length && !so.items.some((i) => i.packageCode === p.code));
  const packed = new Map<string, number>();
  for (const l of live.flatMap((p) => p.lines ?? [])) packed.set(l.sku.toLowerCase(), (packed.get(l.sku.toLowerCase()) ?? 0) + l.qty);
  for (const i of so.items) if (i.packageCode) packed.set(i.itemSku.toLowerCase(), (packed.get(i.itemSku.toLowerCase()) ?? 0) - qtyOf(i));
  const loose: SoDetail['items'] = [];
  const inPackages = so.items.filter((i) => i.packageCode && packages.includes(i.packageCode));
  for (const i of so.items) {
    if (i.statusCode !== OPW_PICKLIST.ITEM_ALLOCATED || i.packageCode) continue;
    const have = packed.get(i.itemSku.toLowerCase()) ?? 0;
    if (have > 0 || unknown) { packed.set(i.itemSku.toLowerCase(), have - qtyOf(i)); inPackages.push(i); } else loose.push(i);
  }
  const units = [...loose, ...inPackages].reduce((a, i) => a + qtyOf(i), 0);
  if (loose.length) return { state: OPW_PICKLIST.STATE.NEEDS_PACKAGE, reason: null, packages, items: loose.map((i) => i.code), units };
  if (packages.length) return { state: OPW_PICKLIST.STATE.READY, reason: null, packages, items: [], units };
  const open = live.length ? [] : so.items.filter((i) => OPW_PICKLIST.ITEM_UNALLOCATED.includes(i.statusCode) && !i.packageCode && i.total > i.cancelled);
  return {
    state: OPW_PICKLIST.STATE.NOT_ALLOCATED, reason: OPW_PICKLIST.REASON.not_allocated, packages: [], items: [], units: 0,
    ...(open.length ? { toAllocate: { items: open.map((i) => i.code), units: open.reduce((a, i) => a + qtyOf(i), 0) } } : {}),
  };
};

const readRows = async (uids: number[], api: UniwarePoster): Promise<{ warehouse: string | null; rows: PreviewRow[] }> => {
  const pos = await AppDataSource.query<Raw[]>(
    `SELECT uid, poNumber, channel, facility, orderNo1 FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE uid IN (${uids.map(() => '?').join(',')})`, uids);
  const byUid = new Map(pos.map((p) => [Number(p.uid), p]));
  const missing = uids.filter((u) => !byUid.has(u));
  if (missing.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'poUids', code: 'FIELD_NOT_FOUND', message: msg(ERROR_CODES.FIELD_NOT_FOUND, 'PO', missing.slice(0, 5).join(', ')) }]);
  const ordered = uids.map((u) => byUid.get(u)!);
  // one picklist = one warehouse: the one most of the ticked POs belong to (ties: the first ticked)
  const counts = new Map<string, number>();
  for (const p of ordered) { const w = txt(p.facility).trim(); if (w) counts.set(w, (counts.get(w) ?? 0) + 1); }
  const warehouse = [...counts.entries()].reduce<[string, number] | null>((best, e) => (!best || e[1] > best[1] ? e : best), null)?.[0] ?? null;
  const rows: PreviewRow[] = [];
  for (const p of ordered) {
    const base = { uid: Number(p.uid), poNumber: txt(p.poNumber), channel: txt(p.channel), warehouse: txt(p.facility).trim(), saleOrderCode: txt(p.orderNo1).trim() || null, packages: [], items: [], units: 0 };
    if (!base.saleOrderCode) { rows.push({ ...base, state: OPW_PICKLIST.STATE.NO_CODE, reason: OPW_PICKLIST.REASON.no_code }); continue; }
    if (base.warehouse !== warehouse) { rows.push({ ...base, state: OPW_PICKLIST.STATE.OTHER_WAREHOUSE, reason: OPW_PICKLIST.REASON.other_warehouse(base.warehouse || '—', warehouse ?? '—') }); continue; }
    try {
      rows.push({ ...base, ...classifySaleOrder(await readSaleOrder(api, base.saleOrderCode, base.warehouse)) });
    } catch (err) {
      rows.push({ ...base, state: OPW_PICKLIST.STATE.ERROR, reason: uniwareProblem(err, 'read') });
    }
  }
  return { warehouse, rows };
};

/** POST /po-working/picklists/preview (viewer): { poUids } -> per PO what a picklist would do. Reads only. */
export const previewPicklist = async (body: unknown, client?: UniwarePoster) => {
  const settings = await readSettings();
  const uids = cleanUids(body, settings.maxPos);
  const { warehouse, rows } = await readRows(uids, uniware(client));
  const go = rows.filter((r) => r.state === OPW_PICKLIST.STATE.READY || r.state === OPW_PICKLIST.STATE.NEEDS_PACKAGE);
  const def = defaultFor(settings, warehouse);
  return {
    enabled: env.opwPicklist.enabled, warehouse, destination: def.destination, destinationSource: def.source, destinations: DESTINATIONS,
    rows, canGo: go.length, units: go.reduce((a, r) => a + r.units, 0),
    allocateEnabled: env.opwPicklist.allocateEnabled, canAllocate: rows.filter((r) => r.toAllocate).length, allocateUnits: rows.reduce((a, r) => a + (r.toAllocate?.units ?? 0), 0),
  };
};

// ---- create ----------------------------------------------------------------------------------------------------------

/**
 * DEV ONLY (Uniware test mode, 2026-12-29; NEVER to prod): which call allocates stock? shippingPackage/create first, the B2B
 * allocate call only when nothing is allocated after it. Every answer + what the sale order holds after it = `tried`.
 */
const allocateTrial = async (api: UniwarePoster, r: PreviewRow, warehouse: string) => {
  const want = r.toAllocate!;
  const tried: string[] = [];
  const calls: [string, string, unknown, string | undefined][] = [
    ['shippingPackage/create', OPW_PICKLIST.PATH.CREATE_PACKAGE, { saleOrderCode: r.saleOrderCode, saleOrderItemCodes: want.items }, warehouse],
    ['b2b/allocate/inventory', OPW_PICKLIST.PATH.ALLOCATE_B2B, {
      saleOrderCodes: [r.saleOrderCode], warehouseCode: warehouse,
      inventoryAllocations: [{ soiCodes: want.items, packageCode: `${r.saleOrderCode}${OPW_PICKLIST.NEW_PACKAGE_SUFFIX}` }],
    }, undefined],
  ];
  for (const [name, path, payload, facility] of calls) {
    let answer: string;
    try {
      answer = `OK ${JSON.stringify(await api.post(path, payload, facility)).slice(0, 500)}`;
    } catch (err) {
      answer = `NOT OK ${uniwareProblem(err, 'allocate').slice(0, 500)}`;
    }
    const so = await readSaleOrder(api, r.saleOrderCode!, warehouse).catch(() => null);
    const holds = so ? `items ${so.items.map((i) => `${i.code}=${i.statusCode}`).join(',')}; packages ${so.packages.map((p) => `${p.code}=${p.status}`).join(',') || 'none'}` : 'could not be read';
    tried.push(`${name}: ${answer} -> ${holds}`);
    if (!so) return { tried, error: OPW_PICKLIST.PROBLEM.allocateUnread };
    const allocated = want.items.every((c) => so.items.some((i) => i.code === c && i.statusCode === OPW_PICKLIST.ITEM_ALLOCATED));
    if (allocated) return { ...classifySaleOrder(so), toAllocate: undefined, made: so.packages.map((p) => p.code).join(', ') || undefined, tried };
  }
  return { tried, error: `Test: neither call allocated the stock. ${tried.join(' || ')}`.slice(0, 2000) };
};

/** Allocate one PO's stock in Uniware, then read the sale order again: that reading, not the answer, says what happened. */
const allocateFirst = async (api: UniwarePoster, r: PreviewRow, warehouse: string): Promise<Partial<PreviewRow> & { made?: string; error?: string }> => {
  const want = r.toAllocate!;
  if (env.uniwareTest.on) return allocateTrial(api, r, warehouse);
  let failure = '';
  try {
    await api.post(OPW_PICKLIST.PATH.ALLOCATE_B2B, {
      saleOrderCodes: [r.saleOrderCode], warehouseCode: warehouse,
      inventoryAllocations: [{ soiCodes: want.items, packageCode: `${r.saleOrderCode}${OPW_PICKLIST.NEW_PACKAGE_SUFFIX}` }],
    });
  } catch (err) {
    failure = uniwareProblem(err, 'allocate');
  }
  let now: ReturnType<typeof classifySaleOrder>;
  try {
    now = classifySaleOrder(await readSaleOrder(api, r.saleOrderCode!, warehouse));
  } catch {
    return { error: [failure, OPW_PICKLIST.PROBLEM.allocateUnread].filter(Boolean).join(' ') };
  }
  const got = now.state === OPW_PICKLIST.STATE.READY || now.state === OPW_PICKLIST.STATE.NEEDS_PACKAGE ? now.units : 0;
  const made = now.packages.join(', ') || undefined;
  if (got >= want.units) return { ...now, toAllocate: undefined, made };
  if (got > 0) return { made, error: OPW_PICKLIST.PROBLEM.allocatePart(got, want.units) };
  return { error: failure || OPW_PICKLIST.PROBLEM.allocateNothing };
};

/**
 * POST /po-working/picklists (switch + permission): { poUids, destination?, allocate? } -> fresh read, (allocate: true =
 * stock allocated first for the POs that have none; own switch), packages for loose items,
 * ONE picklist. No destination = the warehouse's default (else the general one).
 */
export const createPicklist = async (body: unknown, by: OpwActor, client?: UniwarePoster) => {
  if (!env.opwPicklist.enabled) throw appError(ERROR_CODES.OPW_PICKLIST_OFF);
  const settings = await readSettings();
  const uids = cleanUids(body, settings.maxPos);
  const asked = txt((body as Raw | null)?.destination).trim();
  if (asked && !DESTINATIONS.includes(asked)) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([destinationProblem('destination')]);
  const allocate = (body as Raw | null)?.allocate === true;
  if (allocate && !env.opwPicklist.allocateEnabled) throw appError(ERROR_CODES.OPW_ALLOCATE_OFF);
  const api = uniware(client);
  const { warehouse, rows } = await readRows(uids, api);
  if (!warehouse || !rows.some((r) => r.state === OPW_PICKLIST.STATE.READY || r.state === OPW_PICKLIST.STATE.NEEDS_PACKAGE || (allocate && r.toAllocate))) throw appError(ERROR_CODES.OPW_PICKLIST_NOTHING);
  // Uniware test mode (dev only): only the test facility may get a picklist
  if (env.uniwareTest.on && warehouse !== env.uniwareTest.facility) throw appError(ERROR_CODES.OPW_PICKLIST_TEST_ONLY, warehouse, env.uniwareTest.facility);
  if (busy.has(warehouse)) throw appError(ERROR_CODES.OPW_PICKLIST_BUSY, warehouse);
  const destination = (asked || defaultFor(settings, warehouse).destination) as Destination;
  busy.add(warehouse);
  const repo = AppDataSource.getRepository(OpwPicklist);
  const run = await repo.save(repo.create({ facilityCode: warehouse, destination, status: OPW_PICKLIST.STATUS.RUNNING, poUids: uids, userId: by.id }));
  const lines: (PreviewRow & { made?: string; error?: string })[] = [];
  try {
    const codes: string[] = [];
    for (const row of rows) {
      const line: PreviewRow & { made?: string; error?: string } = { ...row };
      if (allocate && row.toAllocate) Object.assign(line, await allocateFirst(api, row, warehouse));
      const r: PreviewRow = { ...line };
      if (r.state === OPW_PICKLIST.STATE.NEEDS_PACKAGE) {
        try {
          const res = await api.post<{ shippingPackageCode?: string }>(OPW_PICKLIST.PATH.CREATE_PACKAGE, { saleOrderCode: r.saleOrderCode, saleOrderItemCodes: r.items }, warehouse);
          if (res.shippingPackageCode) { line.made = res.shippingPackageCode; line.packages = [...r.packages, res.shippingPackageCode]; }
        } catch (err) {
          // "Package already created": not a problem, use the package Uniware has (read again, it may be brand new)
          const exists = refusalMessages(err)?.some((m) => OPW_PICKLIST.PACKAGE_EXISTS.test(m));
          const again = exists && r.saleOrderCode ? classifySaleOrder(await readSaleOrder(api, r.saleOrderCode, warehouse).catch(() => null)) : null;
          if (again?.packages.length) line.packages = again.packages;
          else line.error = uniwareProblem(err, 'package');
        }
      }
      if (line.state === OPW_PICKLIST.STATE.READY || line.state === OPW_PICKLIST.STATE.NEEDS_PACKAGE) codes.push(...line.packages);
      lines.push(line);
    }
    const unique = [...new Set(codes)];
    const leftOut = lines.filter((l) => l.error).length;
    if (!unique.length) throw new Error(lines.map((l) => l.error).filter(Boolean).join(' | ') || errorMessage(ERROR_CODES.OPW_PICKLIST_NOTHING));
    const staging = destination === OPW_PICKLIST.DESTINATION.STAGING_TO_INVOICING;
    let res: { picklist?: { code?: string } } | null = null;
    let failure = '';
    try {
      res = await api.post<{ picklist?: { code?: string } }>(
        staging ? OPW_PICKLIST.PATH.PICKLIST_STAGING : OPW_PICKLIST.PATH.PICKLIST,
        staging ? { shippingPackageCodes: unique } : { shippingPackageCodes: unique, destination }, warehouse);
    } catch (err) {
      const made = lines.map((l) => l.made).filter(Boolean).join(', ');
      failure = [uniwareProblem(err, 'picklist'), made ? OPW_PICKLIST.PROBLEM.packagesMade(made) : ''].filter(Boolean).join(' ');
    }
    if (!res) {
      Object.assign(run, { status: OPW_PICKLIST.STATUS.FAILED, error: failure.slice(0, 2000), packageCodes: unique, lines, finishedAt: new Date() });
      await repo.save(run);
      log.warn(LOG_SOURCE.API, `[po-working] picklist create in Uniware failed at ${warehouse}, run ${run.id}, by ${by.email}: ${run.error ?? ''}`);
      return { run };
    }
    const code = txt(res.picklist?.code) || null;
    const notes = [code ? '' : OPW_PICKLIST.PROBLEM.noCode, leftOut ? OPW_PICKLIST.PROBLEM.someLeftOut(leftOut) : ''].filter(Boolean).join(' ') || null;
    Object.assign(run, { status: OPW_PICKLIST.STATUS.CREATED, picklistCode: code, packageCodes: unique, lines, error: notes, finishedAt: new Date() });
    await repo.save(run);
    log.info(LOG_SOURCE.API, `[po-working] picklist ${code ?? '?'} created in Uniware at ${warehouse} (${destination}): ${unique.length} package(s), run ${run.id}, by ${by.email}`);
  } catch (err) {
    Object.assign(run, { status: OPW_PICKLIST.STATUS.FAILED, error: (err instanceof Error ? err.message : String(err)).slice(0, 2000), lines, finishedAt: new Date() });
    await repo.save(run);
    log.warn(LOG_SOURCE.API, `[po-working] picklist create in Uniware failed at ${warehouse}, run ${run.id}, by ${by.email}: ${run.error ?? ''}`);
  } finally {
    busy.delete(warehouse);
  }
  return { run };
};
