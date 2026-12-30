import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { AppState } from '../../entities';
import { ERROR_CODES, OPW_STOCK, OPW_STOCK_COLUMNS, TABLES } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { eachCsvRow } from '../intransit/io';
import { istToday } from '../intransit/input-store';
import { readOpwSettings } from './opw-settings.service';
import { runEngineAfterStock } from './opw-engine.service';
import { peopleWithRoles } from './opw-planning';
import { sendSystemNotices } from '../notices/notices.service';
import { OpwDailyFile, OpwStockSource, s3StockSource } from './opw-stock-source';

/*
 * Open PO Working daily stock (step 2, 2026-12-07). The in-transit robot stores Uniware's daily exports in S3 every
 * morning; we READ three of them (opw-stock-source.ts) and keep what the engine needs in our own opw_* tables:
 *   Shelfwise Inventory  -> opw_stock_batches: mother warehouses only, summed per SKU x expiry x kind. Usable = GOOD
 *                           inventory on a shelf open for allocation AND sync; the rest is kept with its reason
 *                           (bad, QC rejected, allocation off, sync off) so the screen can show what was left out.
 *   Inventory Snapshot   -> opw_stock_skus: per SKU on hand / open sale / putaway / in transfer / open purchase.
 *   B2B Sale Orders      -> opw_so_lines: lines of sale orders not COMPLETE / CANCELLED (every facility);
 *                           step 4: the COMPLETE / CANCELLED ones -> opw_so_closed_pos (one row per PO x facility).
 *   Purchase_Order       -> opw_purchase_lines (optional file, step 4): open purchase lines of the mother warehouses
 *                           (CREATED / APPROVED, pending > 0) with their delivery date = stock coming in.
 * One load = one row in opw_stock_loads ('loading' -> 'loaded' | 'failed'); the screen reads the newest 'loaded'.
 * Fresh / aged is NOT stored: it is worked out when read from the expiry and the setting b2bMinShelfMonths, so a change
 * of the setting needs no reload. Self-healing: a failed load keeps the previous good one on the screen and the timer
 * tries again; the same S3 copies are never loaded twice (timer); two servers cannot load at once (MySQL lock).
 */

const LOG = 'OPW_STOCK';
const LOCK = 'opw:stock_load';
const K = OPW_STOCK.KIND;

export interface OpwStockActor { id: number | null }
type Cols = Record<string, string>;
type Row = Record<string, string>;

/** CSV text -> one object per line keyed by header; refuses a file missing a column we read. */
const eachRecord = (text: string, file: string, want: Cols, onRow: (r: Row) => void): number => {
  let header: string[] | null = null;
  let idx: Record<string, number> = {};
  let n = 0;
  eachCsvRow(text, ',', (cells) => {
    if (!header) {
      header = cells.map((c) => c.trim());
      const missing = Object.values(want).filter((c) => !header!.includes(c));
      if (missing.length) throw appError(ERROR_CODES.OPW_STOCK_BAD_FILE, file, `column(s) missing: ${missing.join(', ')}`);
      idx = Object.fromEntries(Object.values(want).map((c) => [c, header!.indexOf(c)]));
      return;
    }
    n++;
    onRow(Object.fromEntries(Object.entries(idx).map(([c, i]) => [c, (cells[i] ?? '').trim()])));
  });
  if (!header) throw appError(ERROR_CODES.OPW_STOCK_BAD_FILE, file, 'the file is empty');
  return n;
};

const int = (v: string | undefined): number => {
  const n = Number(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n) : 0;
};

/** Uniware expiry: 2027-11-30 (also 30/11/2027, with or without a time). null = none / unreadable. */
export const expiryOf = (v: string): { date: string | null; bad: boolean } => {
  const s = v.trim();
  if (!s) return { date: null, bad: false };
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, bad: false };
  m = /^(\d{2})[/-](\d{2})[/-](\d{4})/.exec(s);
  if (m) return { date: `${m[3]}-${m[2]}-${m[1]}`, bad: false };
  return { date: null, bad: true };
};

/** Uniware's export puts a ` before a long all-digit PO number (Blinkit) so Excel keeps every digit: not part of the number. */
const poNumberOf = (v: string): string => v.trim().replace(/^[`']+/, '').trim();

/** Uniware order time (IST) as MySQL text, or null. */
const orderAtOf = (v: string): string | null => {
  const s = v.trim();
  let m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(s);
  if (m) return `${m[1]} ${m[2]}`;
  m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}:\d{2}:\d{2})/.exec(s);
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}` : null;
};

export interface ParsedStock {
  batches: { facility: string; sku: string; expiry: string | null; kind: string; qty: number; blocked: number }[];
  skus: Map<string, { facility: string; sku: string; name: string | null; inventory: number; openSale: number; putaway: number; inTransfer: number; openPurchase: number }>;
  soLines: { code: string; po: string; sku: string; channelProduct: string | null; channel: string | null; facility: string | null; status: string; orderAt: string | null;
    total: number; unallocated: number; unfulfillable: number; allocated: number; cancelled: number; inProcess: number; complete: number }[];
  closedPos: { po: string; facility: string | null; code: string; status: string }[];
  purchases: { facility: string; sku: string; code: string; delivery: string | null; pending: number; status: string }[];
  counts: {
    warehouses: string[];
    warehousesWithoutStock: string[];
    shelfwise: { rows: number; keptRows: number };
    snapshot: { rows: number; keptRows: number };
    saleOrders: { rows: number; openLines: number; openPos: number; closedPos: number };
    purchases: { missing: boolean; rows: number; openLines: number; units: number };
    byWarehouse: Record<string, Record<string, number>>;
  };
}

/** Pure: the three files' texts -> rows to store. `mothers` = mother warehouse codes (exact case). */
export const parseStockFiles = (texts: { shelfwise: string; snapshot: string; saleOrders: string; purchases?: string | null }, mothers: string[]): ParsedStock => {
  const keep = new Set(mothers);
  const byWarehouse: Record<string, Record<string, number>> = Object.fromEntries(
    mothers.map((w) => [w, { [K.USABLE]: 0, [K.BAD]: 0, [K.QC_REJECTED]: 0, [K.ALLOCATION_OFF]: 0, [K.SYNC_OFF]: 0, noExpiry: 0, badExpiry: 0, blocked: 0 }]),
  );
  const batchMap = new Map<string, ParsedStock['batches'][number]>();
  const skus: ParsedStock['skus'] = new Map();
  const S = OPW_STOCK_COLUMNS.SHELFWISE;
  let swKept = 0;
  const swRows = eachRecord(texts.shelfwise, OPW_STOCK.FILES.SHELFWISE, S, (r) => {
    const facility = r[S.FACILITY];
    if (!keep.has(facility)) return;
    const qty = int(r[S.QTY]);
    if (!qty) return;
    swKept++;
    const sku = r[S.SKU];
    const type = r[S.TYPE].toUpperCase();
    const kind = type !== OPW_STOCK.GOOD_TYPE
      ? (type === 'QC_REJECTED' ? K.QC_REJECTED : K.BAD)
      : r[S.ALLOCATION].toLowerCase() !== OPW_STOCK.TRUE ? K.ALLOCATION_OFF
        : r[S.SYNC].toLowerCase() !== OPW_STOCK.TRUE ? K.SYNC_OFF : K.USABLE;
    const exp = expiryOf(r[S.EXPIRY]);
    const blocked = int(r[S.BLOCKED]);
    const w = byWarehouse[facility];
    w[kind] += qty;
    if (kind === K.USABLE) {
      w.blocked += blocked;
      if (!exp.date) w[exp.bad ? 'badExpiry' : 'noExpiry'] += qty;
    }
    const key = `${facility}\u0001${sku}\u0001${exp.date ?? ''}\u0001${kind}`;
    const b = batchMap.get(key);
    if (b) { b.qty += qty; b.blocked += blocked; } else batchMap.set(key, { facility, sku, expiry: exp.date, kind, qty, blocked });
    const sk = `${facility}\u0001${sku}`;
    if (!skus.has(sk)) skus.set(sk, { facility, sku, name: r[S.NAME] || null, inventory: 0, openSale: 0, putaway: 0, inTransfer: 0, openPurchase: 0 });
  });

  const N = OPW_STOCK_COLUMNS.SNAPSHOT;
  let snKept = 0;
  const snRows = eachRecord(texts.snapshot, OPW_STOCK.FILES.SNAPSHOT, N, (r) => {
    const facility = r[N.FACILITY];
    if (!keep.has(facility)) return;
    const v = { inventory: int(r[N.INVENTORY]), openSale: int(r[N.OPEN_SALE]), putaway: int(r[N.PUTAWAY]), inTransfer: int(r[N.IN_TRANSFER]), openPurchase: int(r[N.OPEN_PURCHASE]) };
    const sk = `${facility}\u0001${r[N.SKU]}`;
    const have = skus.get(sk);
    if (!have && !v.inventory && !v.openSale && !v.putaway && !v.inTransfer && !v.openPurchase) return;
    snKept++;
    if (have) Object.assign(have, v, { name: have.name ?? (r[N.NAME] || null) });
    else skus.set(sk, { facility, sku: r[N.SKU], name: r[N.NAME] || null, ...v });
  });

  const O = OPW_STOCK_COLUMNS.SALE_ORDERS;
  const closed = new Set<string>(OPW_STOCK.CLOSED_SO_STATUSES);
  const soLines: ParsedStock['soLines'] = [];
  const pos = new Set<string>();
  const closedMap = new Map<string, ParsedStock['closedPos'][number]>();
  const soRows = eachRecord(texts.saleOrders, OPW_STOCK.FILES.SALE_ORDERS, O, (r) => {
    const status = r[O.STATUS].toUpperCase();
    const po = poNumberOf(r[O.PO]);
    if (closed.has(status) && r[O.CODE] && po) {
      const k = `${po}\u0001${r[O.FACILITY]}`;
      if (!closedMap.has(k)) closedMap.set(k, { po, facility: r[O.FACILITY] || null, code: r[O.CODE], status });
    }
    if (closed.has(status) || !r[O.CODE] || !r[O.SKU]) return;
    pos.add(po);
    soLines.push({
      code: r[O.CODE], po, sku: r[O.SKU], channelProduct: r[O.CHANNEL_PRODUCT] || null, channel: r[O.CHANNEL] || null,
      facility: r[O.FACILITY] || null, status, orderAt: orderAtOf(r[O.ORDER_AT]), total: int(r[O.TOTAL]), unallocated: int(r[O.UNALLOCATED]),
      unfulfillable: int(r[O.UNFULFILLABLE]), allocated: int(r[O.ALLOCATED]), cancelled: int(r[O.CANCELLED]), inProcess: int(r[O.IN_PROCESS]),
      complete: int(r[O.COMPLETE]),
    });
  });

  // a PO with an open sale order is not "closed" (a closed one next to an open one = a second sale order of the PO)
  const openKeys = new Set(soLines.map((l) => `${l.po}\u0001${l.facility ?? ''}`));
  const closedPos = [...closedMap.values()].filter((c) => !openKeys.has(`${c.po}\u0001${c.facility ?? ''}`));

  const P = OPW_STOCK_COLUMNS.PURCHASE;
  const openPo = new Set<string>(OPW_STOCK.OPEN_PURCHASE_STATUSES);
  const purchases: ParsedStock['purchases'] = [];
  const poRows = texts.purchases ? eachRecord(texts.purchases, OPW_STOCK.PURCHASE_FILE, P, (r) => {
    const status = r[P.STATUS].toUpperCase();
    const pending = int(r[P.PENDING]);
    if (!keep.has(r[P.FACILITY]) || !openPo.has(status) || pending <= 0 || !r[P.SKU]) return;
    purchases.push({ facility: r[P.FACILITY], sku: r[P.SKU], code: r[P.CODE], delivery: expiryOf(r[P.DELIVERY]).date, pending, status });
  }) : 0;

  const withStock = new Set([...batchMap.values()].map((b) => b.facility));
  return {
    batches: [...batchMap.values()],
    skus,
    soLines,
    closedPos,
    purchases,
    counts: {
      warehouses: mothers,
      warehousesWithoutStock: mothers.filter((w) => !withStock.has(w)),
      shelfwise: { rows: swRows, keptRows: swKept },
      snapshot: { rows: snRows, keptRows: snKept },
      saleOrders: { rows: soRows, openLines: soLines.length, openPos: pos.size, closedPos: closedPos.length },
      purchases: { missing: !texts.purchases, rows: poRows, openLines: purchases.length, units: purchases.reduce((a, x) => a + x.pending, 0) },
      byWarehouse,
    },
  };
};

/** Mother warehouses: master_facilities MWH with no parent, active. Codes exact (upper / lower case = different). */
const motherWarehouses = async (m: EntityManager): Promise<{ id: number; code: string }[]> =>
  m.query(`SELECT id, code FROM ${TABLES.MASTER_FACILITIES} WHERE intransit_type = ? AND parent_facility_id IS NULL AND is_active = 1 ORDER BY code`, [OPW_STOCK.MOTHER_TYPE]);

const insertChunks = async (m: EntityManager, table: string, cols: string[], rows: unknown[][]): Promise<void> => {
  const one = `(${cols.map(() => '?').join(', ')})`;
  for (let i = 0; i < rows.length; i += OPW_STOCK.INSERT_CHUNK) {
    const part = rows.slice(i, i + OPW_STOCK.INSERT_CHUNK);
    await m.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES ${part.map(() => one).join(', ')}`, part.flat());
  }
};

interface LoadRow { id: number; data_day: string | Date | null; files: unknown; status: string; counts: unknown; error: string | null; trigger_source: string; started_at: Date; finished_at: Date | null }
const jsonOf = <T>(v: unknown, fallback: T): T => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') { try { return JSON.parse(v) as T; } catch { return fallback; } }
  return v as T;
};
const dayText = (v: string | Date | null): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);
const sameFiles = (a: unknown, b: OpwDailyFile[]): boolean => {
  const old = jsonOf<Record<string, { key: string }>>(a, {});
  return b.every((f) => old[f.name]?.key === f.key) && Object.keys(old).length === b.length;
};

export interface LoadResult { loadId: number | null; status: 'loaded' | 'unchanged'; dataDay: string; files: OpwDailyFile[]; counts: ParsedStock['counts'] | null }

let running = false;

/**
 * Read the newest daily files on or before `day` (default today, IST) and store them as a new load.
 * onlyIfNew: skip when the newest good load used the very same S3 copies (the timer). apply=false: read + count only.
 */
export const loadStock = async (opts: {
  day?: string; trigger: string; by?: OpwStockActor; onlyIfNew?: boolean; apply?: boolean; source?: OpwStockSource;
}): Promise<LoadResult> => {
  const source = opts.source ?? s3StockSource;
  const apply = opts.apply ?? true;
  if (running) throw appError(ERROR_CODES.OPW_STOCK_BUSY);
  running = true;
  const qr = AppDataSource.createQueryRunner();
  let loadId: number | null = null;
  try {
    await qr.connect();
    if (apply) {
      const [got] = (await qr.query('SELECT GET_LOCK(?, 0) AS got', [LOCK])) as { got: number | string | null }[];
      if (Number(got?.got) !== 1) throw appError(ERROR_CODES.OPW_STOCK_BUSY);
    }
    const files = await source.find(opts.day ?? istToday());
    const shelf = files.find((f) => f.name === OPW_STOCK.FILES.SHELFWISE)!;
    if (opts.onlyIfNew) {
      const [last] = (await qr.query(`SELECT files FROM ${TABLES.OPW_STOCK_LOADS} WHERE status = ? ORDER BY id DESC LIMIT 1`, [OPW_STOCK.STATUS.LOADED])) as { files: unknown }[];
      if (last && sameFiles(last.files, files)) return { loadId: null, status: 'unchanged', dataDay: shelf.day, files, counts: null };
    }
    const filesJson = Object.fromEntries(files.map((f) => [f.name, { day: f.day, key: f.key }]));
    if (apply) {
      const r = (await qr.query(
        `INSERT INTO ${TABLES.OPW_STOCK_LOADS} (data_day, files, status, trigger_source, user_id) VALUES (?, CAST(? AS JSON), ?, ?, ?)`,
        [shelf.day, JSON.stringify(filesJson), OPW_STOCK.STATUS.LOADING, opts.trigger, opts.by?.id ?? null],
      )) as { insertId: number };
      loadId = r.insertId;
    }
    const text = async (name: string) => source.read(files.find((f) => f.name === name)!);
    const hasPurchases = files.some((f) => f.name === OPW_STOCK.PURCHASE_FILE);
    const texts = {
      shelfwise: await text(OPW_STOCK.FILES.SHELFWISE), snapshot: await text(OPW_STOCK.FILES.SNAPSHOT), saleOrders: await text(OPW_STOCK.FILES.SALE_ORDERS),
      purchases: hasPurchases ? await text(OPW_STOCK.PURCHASE_FILE) : null,
    };
    const mothers = await motherWarehouses(qr.manager);
    const parsed = parseStockFiles(texts, mothers.map((w) => w.code));
    if (!apply || loadId === null) return { loadId: null, status: 'loaded', dataDay: shelf.day, files, counts: parsed.counts };

    const idOf = new Map(mothers.map((w) => [w.code, w.id]));
    const id = loadId;
    await qr.startTransaction();
    try {
      await insertChunks(qr.manager, TABLES.OPW_STOCK_BATCHES, ['load_id', 'facility_id', 'facility_code', 'sku_code', 'expiry_date', 'kind', 'qty', 'blocked_qty'],
        parsed.batches.map((b) => [id, idOf.get(b.facility) ?? null, b.facility, b.sku, b.expiry, b.kind, b.qty, b.blocked]));
      await insertChunks(qr.manager, TABLES.OPW_STOCK_SKUS, ['load_id', 'facility_id', 'facility_code', 'sku_code', 'product_name', 'inventory', 'open_sale', 'putaway_pending', 'in_transfer', 'open_purchase'],
        [...parsed.skus.values()].map((s) => [id, idOf.get(s.facility) ?? null, s.facility, s.sku, s.name?.slice(0, 255) ?? null, s.inventory, s.openSale, s.putaway, s.inTransfer, s.openPurchase]));
      await insertChunks(qr.manager, TABLES.OPW_SO_LINES, ['load_id', 'sale_order_code', 'po_number', 'sku_code', 'channel_product_id', 'channel', 'facility_code', 'status', 'order_at',
        'total_qty', 'unallocated_qty', 'unfulfillable_qty', 'allocated_qty', 'cancelled_qty', 'in_process_qty', 'complete_qty'],
      parsed.soLines.map((l) => [id, l.code.slice(0, 100), l.po.slice(0, 255), l.sku.slice(0, 100), l.channelProduct?.slice(0, 255) ?? null, l.channel?.slice(0, 100) ?? null,
        l.facility?.slice(0, 100) ?? null, l.status.slice(0, 30), l.orderAt, l.total, l.unallocated, l.unfulfillable, l.allocated, l.cancelled, l.inProcess, l.complete]));
      await insertChunks(qr.manager, TABLES.OPW_SO_CLOSED_POS, ['load_id', 'po_number', 'facility_code', 'sale_order_code', 'status'],
        parsed.closedPos.map((c) => [id, c.po.slice(0, 255), c.facility?.slice(0, 100) ?? null, c.code.slice(0, 100), c.status.slice(0, 30)]));
      await insertChunks(qr.manager, TABLES.OPW_PURCHASE_LINES, ['load_id', 'facility_code', 'sku_code', 'po_code', 'delivery_date', 'pending_qty', 'status'],
        parsed.purchases.map((x) => [id, x.facility, x.sku.slice(0, 100), x.code.slice(0, 100), x.delivery, x.pending, x.status.slice(0, 30)]));
      await qr.query(`UPDATE ${TABLES.OPW_STOCK_LOADS} SET status = ?, counts = CAST(? AS JSON), finished_at = CURRENT_TIMESTAMP(6) WHERE id = ?`,
        [OPW_STOCK.STATUS.LOADED, JSON.stringify(parsed.counts), id]);
      await qr.commitTransaction();
    } catch (e) {
      await qr.rollbackTransaction();
      throw e;
    }
    log.info(LOG_SOURCE.APP, `${LOG} loaded`, { loadId: id, dataDay: shelf.day, trigger: opts.trigger, batches: parsed.batches.length, skus: parsed.skus.size, soLines: parsed.soLines.length });
    return { loadId: id, status: 'loaded', dataDay: shelf.day, files, counts: parsed.counts };
  } catch (e) {
    if (loadId !== null) {
      const msg = e instanceof Error ? e.message : String(e);
      await qr.query(`UPDATE ${TABLES.OPW_STOCK_LOADS} SET status = ?, error = ?, finished_at = CURRENT_TIMESTAMP(6) WHERE id = ?`,
        [OPW_STOCK.STATUS.FAILED, msg.slice(0, 1000), loadId]).catch(() => undefined);
    }
    throw e;
  } finally {
    if (apply) await qr.query('SELECT RELEASE_LOCK(?)', [LOCK]).catch(() => undefined);
    await qr.release();
    running = false;
  }
};

const loadOut = (r: LoadRow | undefined) => (r ? {
  id: r.id, dataDay: dayText(r.data_day), status: r.status, trigger: r.trigger_source, error: r.error,
  files: jsonOf<Record<string, { day: string; key: string }>>(r.files, {}), counts: jsonOf<Record<string, unknown> | null>(r.counts, null),
  startedAt: r.started_at, finishedAt: r.finished_at,
} : null);

/** GET /po-working/stock/status: the load on screen (newest good) + the newest attempt when it is not that one. */
export const stockStatus = async () => {
  const [good] = await AppDataSource.query<LoadRow[]>(`SELECT * FROM ${TABLES.OPW_STOCK_LOADS} WHERE status = ? ORDER BY id DESC LIMIT 1`, [OPW_STOCK.STATUS.LOADED]);
  const [last] = await AppDataSource.query<LoadRow[]>(`SELECT * FROM ${TABLES.OPW_STOCK_LOADS} ORDER BY id DESC LIMIT 1`);
  const settings = await readOpwSettings();
  return {
    current: loadOut(good),
    lastAttempt: last && last.id !== good?.id ? loadOut(last) : null,
    freshMonths: settings.b2bMinShelfMonths,
    shortMonths: OPW_STOCK.SHORT_MONTHS,
    checkMinutes: OPW_STOCK.CHECK_MINUTES,
  };
};

export interface StockRow {
  warehouse: string; skuCode: string; productName: string | null;
  fresh: number; aged: number; short: number; expired: number; noExpiry: number; usable: number; blocked: number;
  leftOut: number; bad: number; qcRejected: number; allocationOff: number; syncOff: number;
  inventory: number; openSale: number; putawayPending: number; inTransfer: number; openPurchase: number;
}

const num = (v: unknown): number => Number(v ?? 0) || 0;

/**
 * GET /po-working/stock: the current load per warehouse x SKU. Buckets by months left at the data day:
 * fresh >= b2bMinShelfMonths, short < SHORT_MONTHS (not expired), aged = between, expired, no expiry.
 * Filters: warehouse (exact), q (SKU code / name, any part), only = 'leftOut' | 'short'. Paged (page, size).
 */
export const listStock = async (query: Record<string, unknown>) => {
  const status = await stockStatus();
  const cur = status.current;
  const empty = { load: cur, freshMonths: status.freshMonths, shortMonths: status.shortMonths, warehouses: [] as { code: string; usable: number; fresh: number; leftOut: number; skus: number }[], rows: [] as StockRow[], total: 0, page: 1, size: 0 };
  if (!cur?.dataDay) return empty;
  const str = (k: string) => { const v = query[k]; return typeof v === 'string' ? v.trim() : ''; };
  const size = Math.min(OPW_STOCK.PAGE_MAX, Math.max(1, num(str('size')) || 100));
  const page = Math.max(1, num(str('page')) || 1);
  const day = cur.dataDay;

  const batches = await AppDataSource.query<Record<string, unknown>[]>(
    `SELECT facility_code AS w, sku_code AS s,
            SUM(CASE WHEN kind = ? AND expiry_date >= DATE_ADD(?, INTERVAL ? MONTH) THEN qty ELSE 0 END) AS fresh,
            SUM(CASE WHEN kind = ? AND expiry_date >= DATE_ADD(?, INTERVAL ? MONTH) AND expiry_date < DATE_ADD(?, INTERVAL ? MONTH) THEN qty ELSE 0 END) AS aged,
            SUM(CASE WHEN kind = ? AND expiry_date >= ? AND expiry_date < DATE_ADD(?, INTERVAL ? MONTH) THEN qty ELSE 0 END) AS short_qty,
            SUM(CASE WHEN kind = ? AND expiry_date < ? THEN qty ELSE 0 END) AS expired,
            SUM(CASE WHEN kind = ? AND expiry_date IS NULL THEN qty ELSE 0 END) AS no_expiry,
            SUM(CASE WHEN kind = ? THEN blocked_qty ELSE 0 END) AS blocked,
            SUM(CASE WHEN kind = ? THEN qty ELSE 0 END) AS bad,
            SUM(CASE WHEN kind = ? THEN qty ELSE 0 END) AS qc,
            SUM(CASE WHEN kind = ? THEN qty ELSE 0 END) AS alloc_off,
            SUM(CASE WHEN kind = ? THEN qty ELSE 0 END) AS sync_off
       FROM ${TABLES.OPW_STOCK_BATCHES} WHERE load_id = ? GROUP BY facility_code, sku_code`,
    [K.USABLE, day, status.freshMonths,
      K.USABLE, day, status.shortMonths, day, status.freshMonths,
      K.USABLE, day, day, status.shortMonths,
      K.USABLE, day,
      K.USABLE, K.USABLE, K.BAD, K.QC_REJECTED, K.ALLOCATION_OFF, K.SYNC_OFF, cur.id],
  );
  const skus = await AppDataSource.query<Record<string, unknown>[]>(
    `SELECT facility_code AS w, sku_code AS s, product_name, inventory, open_sale, putaway_pending, in_transfer, open_purchase FROM ${TABLES.OPW_STOCK_SKUS} WHERE load_id = ?`,
    [cur.id],
  );
  const byKey = new Map(batches.map((b) => [`${String(b.w)}\u0001${String(b.s)}`, b]));
  let rows: StockRow[] = skus.map((s) => {
    const b = byKey.get(`${String(s.w)}\u0001${String(s.s)}`) ?? {};
    const fresh = num(b.fresh); const aged = num(b.aged); const short = num(b.short_qty); const expired = num(b.expired); const noExpiry = num(b.no_expiry);
    const bad = num(b.bad); const qcRejected = num(b.qc); const allocationOff = num(b.alloc_off); const syncOff = num(b.sync_off);
    return {
      warehouse: String(s.w), skuCode: String(s.s), productName: (s.product_name as string | null) ?? null,
      fresh, aged, short, expired, noExpiry, usable: fresh + aged + short + expired + noExpiry, blocked: num(b.blocked),
      leftOut: bad + qcRejected + allocationOff + syncOff, bad, qcRejected, allocationOff, syncOff,
      inventory: num(s.inventory), openSale: num(s.open_sale), putawayPending: num(s.putaway_pending), inTransfer: num(s.in_transfer), openPurchase: num(s.open_purchase),
    };
  });

  const warehouses = [...new Set(rows.map((r) => r.warehouse))].sort().map((code) => {
    const rs = rows.filter((r) => r.warehouse === code);
    return { code, usable: rs.reduce((a, r) => a + r.usable, 0), fresh: rs.reduce((a, r) => a + r.fresh, 0), leftOut: rs.reduce((a, r) => a + r.leftOut, 0), skus: rs.filter((r) => r.usable > 0).length };
  });
  const w = str('warehouse');
  if (w) rows = rows.filter((r) => r.warehouse === w);
  const q = str('q').toLowerCase();
  if (q) rows = rows.filter((r) => r.skuCode.toLowerCase().includes(q) || (r.productName ?? '').toLowerCase().includes(q));
  const only = str('only');
  if (only === 'leftOut') rows = rows.filter((r) => r.leftOut > 0);
  if (only === 'short') rows = rows.filter((r) => r.short + r.expired > 0);
  rows.sort((a, b) => a.warehouse.localeCompare(b.warehouse) || b.usable - a.usable || a.skuCode.localeCompare(b.skuCode));
  return { ...empty, warehouses, total: rows.length, page, size, rows: rows.slice((page - 1) * size, page * size) };
};

/** POST /po-working/stock/refresh (editor): load the newest files now (also when they are the same copies). */
export const refreshStock = async (by: OpwStockActor) => {
  const r = await loadStock({ trigger: OPW_STOCK.TRIGGER.BUTTON, by });
  if (r.loadId !== null) runEngineAfterStock(); // step 4: the engine works on the new stock (in the background)
  return { loadId: r.loadId, dataDay: r.dataDay, counts: r.counts };
};

/** Days between the newest loaded data day and today (IST); null = nothing loaded yet. */
export const stockAgeDays = (dataDay: string | null, today: string): number | null =>
  dataDay ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dataDay}T00:00:00Z`)) / 86_400_000) : null;

/** Once a day (IST): stock older than STALE_AFTER_DAYS -> a bell to the STALE_TELL_ROLES. Never throws. */
export const tellIfStale = async (today: string = istToday()): Promise<boolean> => {
  try {
    const [good] = await AppDataSource.query<LoadRow[]>(`SELECT data_day FROM ${TABLES.OPW_STOCK_LOADS} WHERE status = ? ORDER BY id DESC LIMIT 1`, [OPW_STOCK.STATUS.LOADED]);
    const dataDay = good ? dayText(good.data_day) : null;
    const age = stockAgeDays(dataDay, today);
    if (!dataDay || age === null || age <= OPW_STOCK.STALE_AFTER_DAYS) return false;
    const repo = AppDataSource.getRepository(AppState);
    const told = await repo.findOneBy({ key: OPW_STOCK.STALE_TOLD_KEY });
    if ((told?.value as { day?: string } | undefined)?.day === today) return false;
    await sendSystemNotices(await peopleWithRoles(OPW_STOCK.STALE_TELL_ROLES), OPW_STOCK.STALE_TEXT(dataDay, age), OPW_STOCK.STALE_LINK);
    await repo.save({ key: OPW_STOCK.STALE_TOLD_KEY, value: { day: today, dataDay } });
    log.warn(LOG_SOURCE.APP, `${LOG} stock is ${age} days old (data day ${dataDay}): told ${OPW_STOCK.STALE_TELL_ROLES.join(' / ')}`);
    return true;
  } catch (e) {
    log.warn(LOG_SOURCE.APP, `${LOG} stale stock check failed`, { error: e instanceof Error ? e.message : String(e) });
    return false;
  }
};

let timer: NodeJS.Timeout | undefined;
/** server.ts: every CHECK_MINUTES look for newer files and load them (not on a laptop). First look after 2 minutes. */
export const startOpwStockCheck = (): { stop: () => void } => {
  const tick = (): void => {
    loadStock({ trigger: OPW_STOCK.TRIGGER.TIMER, onlyIfNew: true })
      .then((r) => {
        if (r.status !== 'loaded') return;
        log.info(LOG_SOURCE.APP, `${LOG} timer loaded new files`, { loadId: r.loadId, dataDay: r.dataDay });
        runEngineAfterStock();
      })
      .catch((e: unknown) => log.warn(LOG_SOURCE.APP, `${LOG} timer: not loaded (the screen keeps the last good load; next try in ${OPW_STOCK.CHECK_MINUTES} min)`, { error: e instanceof Error ? e.message : String(e) }))
      .finally(() => { void tellIfStale(); timer = setTimeout(tick, OPW_STOCK.CHECK_MINUTES * 60_000); });
  };
  timer = setTimeout(tick, 2 * 60_000);
  log.info(LOG_SOURCE.APP, `${LOG} timer on (every ${OPW_STOCK.CHECK_MINUTES} min)`);
  return { stop: () => clearTimeout(timer) };
};
