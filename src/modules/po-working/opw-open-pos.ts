import { AppDataSource } from '../../config/data-source';
import { OPW_BULK_RECEIVER_SUFFIX, OPW_DELIVERY, OPW_MODES, OPW_OPEN, OPW_PACKAGES, OPW_PICKUP_MODE, OPW_RATE_CITY_FROM, OPW_STOCK, PO_ACTIVE_STATUS, TABLES, type OpwDeadlineSource } from '../../constants';
import { istToday } from '../intransit/input-store';
import { uniwareSent, uniwareStates } from './opw-packages';

/*
 * Open PO Working step 3 (2026-12-07): the PO level list. READ ONLY from PO Overview (master / details purchase orders,
 * filled by the pipeline and by our teams) + the step 1 masters (channel rules, rate cities, lanes) + the step 2 open
 * sale order lines (opw_so_lines of the current stock load, when there is one). Nothing is written.
 *   open      = not finished in Uniware (PO Uniware sync: dispatched / complete / cancelled), Active, no dispatch date, no team status saying cancelled / dispatched / delivered / lost, PO date within
 *               OPW_OPEN.MAX_AGE_DAYS, group in OPW_OPEN.GROUPS
 *   deadline  = Current Appointment Date -> First Appointment Date (COPT) -> PROJECTED appointment = PO date + the channel's
 *               'days to assume' (user 2026-12-15, board: Blinkit 9, others 10, pickup 5; the PO Expiry Date wins when
 *               earlier) -> PO Expiry Date (labelsLink, clean date only) -> PO date + channel closing TAT (user 2026-12-07)
 *   critical  = deadline - lane days (first mode of OPW_OPEN.MODES the lane has); the engine (step 4) refines the mode.
 *               A Pickup channel (board: Amazon, Flipkart collect from us) has no lane of ours: ready on the deadline itself.
 * Fulfillable / recommendations / loss are NOT here: they come with the engine.
 */

export interface OpenPoRow {
  uid: number; poNumber: string; poDate: string | null; ageDays: number | null;
  channel: string; group: string; poType: string | null; priority: number | null;
  location: string | null; city: string | null; pincode: string | null; rateCity: string | null; rateCityFrom: string | null;
  warehouse: string | null; isMother: boolean; status: string; statusPlanning: string | null; statusWarehouse: string | null;
  currentAppointment: string | null; firstAppointment: string | null; expiry: string | null;
  deadline: string | null; deadlineSource: OpwDeadlineSource; closingTatDays: number | null;
  /** Board 2026-12-15: Drop-in / Pickup, the channel's days to assume, and why the deadline is projected (null = not projected). */
  delivery: string; assumeDays: number | null; projectedNote: string | null;
  laneMode: string | null; laneDays: number | null; criticalDispatch: string | null;
  /** Latest qty (updated wins). originalQty = as the PO came: shown as the PO qty when the latest is 0 (balance moved to another PO, 2026-12-28). */
  orderedQty: number; originalQty: number; orderedValue: number; originalValue: number; orderedGmv: number; originalGmv: number; lines: number; saleOrderCode: string | null;
  /** Step 4: PO Overview's Pick List No (team), every mode the lane has (cheapest first), the channel's fill rules. */
  pickListNo: string | null; facilityId: number | null; lanes: { mode: string; days: number }[];
  minFillPct: number | null; partialAllowed: boolean | null;
  uniware: { lines: number; total: number; allocated: number; unallocated: number; inProcess: number; complete: number; cancelled: number; unfulfillable: number } | null;
}

type Raw = Record<string, unknown>;
const D = OPW_OPEN.DEADLINE;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const str = (v: unknown): string | null => (txt(v).trim() === '' ? null : txt(v).trim());
/** A DATE column (mysql2 gives 'yyyy-mm-dd' strings or Date) -> 'yyyy-mm-dd' | null. */
const day = (v: unknown): string | null => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = str(v);
  return s && DATE_RE.test(s.slice(0, 10)) ? s.slice(0, 10) : null;
};
/** PO Expiry Date lives in labelsLink (PEPIMS's column): only a clean, real yyyy-mm-dd counts. */
export const cleanExpiry = (v: unknown): string | null => {
  const s = str(v);
  if (!s || !DATE_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
};
export const daysBetween = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
export const addDays = (d: string, n: number): string => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

/** The deadline in the agreed order. */
export const deadlineOf = (p: { currentAppointment: string | null; firstAppointment: string | null; expiry: string | null; poDate: string | null; closingTatDays: number | null; assumeDays?: number | null; neededBy?: string | null }): { deadline: string | null; source: OpwDeadlineSource } => {
  if (p.currentAppointment) return { deadline: p.currentAppointment, source: D.APPOINTMENT };
  if (p.firstAppointment) return { deadline: p.firstAppointment, source: D.FIRST_APPOINTMENT };
  // a bulk order (Marketing / Institutional): the 'needed by' date the requester gave in the portal (user 2026-12-17)
  if (p.neededBy) return { deadline: p.neededBy, source: D.NEEDED_BY };
  // no appointment: projected from the PO date by the channel's days (an earlier expiry still wins: the PO closes first)
  if (p.poDate && p.assumeDays !== null && p.assumeDays !== undefined) {
    const projected = addDays(p.poDate, p.assumeDays);
    return p.expiry && p.expiry < projected ? { deadline: p.expiry, source: D.EXPIRY } : { deadline: projected, source: D.PROJECTED };
  }
  if (p.expiry) return { deadline: p.expiry, source: D.EXPIRY };
  if (p.poDate && p.closingTatDays !== null) return { deadline: addDays(p.poDate, p.closingTatDays), source: D.CLOSING_TAT };
  return { deadline: null, source: D.NONE };
};

/** Shown status: Hold / Not Confirmed from Planning win, else the warehouse status, else Planning's (Confirmed). */
const statusOf = (planning: string | null, warehouse: string | null): string => {
  if (planning && (OPW_OPEN.PLANNING_FIRST as readonly string[]).includes(planning)) return planning;
  return warehouse ?? planning ?? 'Open';
};

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',');

/** Step 2's tables exist on this DB (migration OpwStock run)? Remembered once found (it never goes away). */
let stockTables = false;
const hasStockTables = async (): Promise<boolean> => {
  if (stockTables) return true;
  const [r] = await AppDataSource.query<{ n: number }[]>(
    'SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?, ?)', [TABLES.OPW_STOCK_LOADS, TABLES.OPW_SO_LINES]);
  stockTables = num(r?.n) === 2;
  return stockTables;
};

/** Open sale order lines of the current stock load per PO number x facility (empty = no load yet / step 2 tables missing). */
const soLinesByPo = async (poNumbers?: string[]): Promise<{ dataDay: string | null; loadId: number | null; map: Map<string, NonNullable<OpenPoRow['uniware']>> }> => {
  const map = new Map<string, NonNullable<OpenPoRow['uniware']>>();
  if (!(await hasStockTables())) return { dataDay: null, loadId: null, map };
  const [load] = await AppDataSource.query<{ id: number; data_day: unknown }[]>(
    `SELECT id, data_day FROM ${TABLES.OPW_STOCK_LOADS} WHERE status = ? ORDER BY id DESC LIMIT 1`, [OPW_STOCK.STATUS.LOADED]);
  if (!load) return { dataDay: null, loadId: null, map };
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT po_number, facility_code, COUNT(*) n, SUM(total_qty) total, SUM(allocated_qty) allocated, SUM(unallocated_qty) unallocated,
            SUM(in_process_qty) in_process, SUM(complete_qty) complete, SUM(cancelled_qty) cancelled, SUM(unfulfillable_qty) unfulfillable
       FROM ${TABLES.OPW_SO_LINES} WHERE load_id = ?${poNumbers ? ` AND po_number IN (${placeholders(poNumbers.length)})` : ''}
      GROUP BY po_number, facility_code`, [load.id, ...(poNumbers ?? [])]);
  for (const r of rows) {
    map.set(`${txt(r.po_number)}\u0001${txt(r.facility_code)}`, {
      lines: num(r.n), total: num(r.total), allocated: num(r.allocated), unallocated: num(r.unallocated),
      inProcess: num(r.in_process), complete: num(r.complete), cancelled: num(r.cancelled), unfulfillable: num(r.unfulfillable),
    });
  }
  return { dataDay: day(load.data_day), loadId: load.id, map };
};

/** 'Mumbai2' / 'Gurgaon3' -> 'mumbai' / 'gurgaon' (a D2C location named after its city); null when nothing is left. */
const nameCity = (loc: string | null): string | null => {
  const n = (loc ?? '').replace(/[\s_-]*\d+$/, '').trim().toLowerCase();
  return n.length >= 3 ? n : null;
};

/** Bulk POs (no location row): the order's own address, or the nth receiver's for '<order>-R<n>'. One query each table. */
type BulkInfo = { pincode: string | null; city: string | null; pinCity: string | null; neededBy: string | null };
const bulkAddresses = async (poNumbers: string[]): Promise<Map<string, BulkInfo>> => {
  const out = new Map<string, BulkInfo>();
  if (!poNumbers.length) return out;
  const base = (n: string) => OPW_BULK_RECEIVER_SUFFIX.exec(n)?.[1] ?? n;
  const orders = [...new Set(poNumbers.map(base))];
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT b.po_number po, b.pincode opin, b.city ocity, b.needed_by neededBy, r.pincode rpin, r.city rcity FROM ${TABLES.BULK_ORDERS} b
       LEFT JOIN ${TABLES.BULK_ORDER_RECEIVERS} r ON r.order_id = b.id
      WHERE b.po_number IN (${placeholders(orders.length)}) ORDER BY b.id, r.id`, orders);
  const byOrder = new Map<string, Raw[]>();
  for (const r of rows) byOrder.set(txt(r.po), [...(byOrder.get(txt(r.po)) ?? []), r]);
  for (const n of poNumbers) {
    const list = byOrder.get(base(n));
    if (!list?.length) continue;
    const m = OPW_BULK_RECEIVER_SUFFIX.exec(n);
    const r = m ? list[Number(m[2]) - 1] : list[0];
    const pincode = str(m ? r?.rpin : r?.opin) ?? str(r?.rpin);
    const city = str(m ? r?.rcity : r?.ocity) ?? str(r?.rcity);
    const neededBy = day(r?.neededBy ?? list[0].neededBy);
    if (pincode || city || neededBy) out.set(n, { pincode, city, pinCity: null, neededBy });
  }
  // the all-India pincode list's city for those pincodes (the typed city may be spelt another way)
  const pinList = [...new Set([...out.values()].map((v) => v.pincode).filter((v): v is string => !!v))];
  if (pinList.length) {
    const cityOf = new Map((await AppDataSource.query<Raw[]>(
      `SELECT pincode, city FROM ${TABLES.MASTER_PINCODES} WHERE pincode IN (${placeholders(pinList.length)})`, pinList)).map((r) => [txt(r.pincode), txt(r.city)]));
    for (const v of out.values()) v.pinCity = v.pincode ? cityOf.get(v.pincode) ?? null : null;
  }
  return out;
};

/** Warehouse chips: POs per warehouse, mother warehouses first. PURE. */
export const warehousesOf = (rows: { warehouse: string | null; isMother: boolean }[]) => {
  const counts = new Map<string, { code: string; isMother: boolean; count: number }>();
  for (const r of rows) {
    const k = r.warehouse ?? '';
    const c = counts.get(k) ?? { code: k, isMother: r.isMother, count: 0 };
    c.count++;
    counts.set(k, c);
  }
  return [...counts.values()].sort((a, b) => Number(b.isMother) - Number(a.isMother) || b.count - a.count || a.code.localeCompare(b.code));
};

/** GET /po-working/open-pos: every open PO (the screen filters / sorts in the browser). */
export const listOpenPos = async (onlyUids?: number[]) => {
  const today = istToday();
  const since = addDays(today, -OPW_OPEN.MAX_AGE_DAYS);
  const groups = OPW_OPEN.GROUPS as readonly string[];
  const wh = OPW_OPEN.CLOSED_WAREHOUSE as readonly string[];
  const lg = OPW_OPEN.CLOSED_LOGISTICS as readonly string[];
  const cancelled = `${OPW_OPEN.CANCELLED_PREFIX}%`;

  const pos = await AppDataSource.query<Raw[]>(
    `SELECT p.uid, p.poNumber, p.poDate, p.channel, p.poGroup, p.location, p.facility, p.statusPlanning, p.statusWarehouse,
            p.currentAppointmentDate, p.firstAppointmentDateCOPT, p.labelsLink, p.orderNo1, p.facilityId, p.pickListNo,
            f.code facilityCode, f.parent_facility_id parentFacilityId, (f.intransit_type = ? AND f.parent_facility_id IS NULL AND f.is_active = 1) isMother,
            d.channel_location_code locCode, d.city, COALESCE(NULLIF(TRIM(d.consignee_pin_code), ''), TRIM(d.buyer_pin_code)) pin,
            r.po_type poType, r.priority, r.closing_tat_days closingTat, r.min_fill_pct minFill, r.partial_allowed partialAllowed,
            r.delivery_type deliveryType, r.assume_appointment_days assumeDays
       FROM ${TABLES.MASTER_PURCHASE_ORDERS} p
       LEFT JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = p.facilityId
       LEFT JOIN ${TABLES.DETAILS_CHANNELS} d ON d.id = p.locationId
       LEFT JOIN ${TABLES.MASTER_CHANNELS} c ON c.display_name = p.channel
       LEFT JOIN ${TABLES.OPW_CHANNEL_RULES} r ON r.channel_id = c.id AND r.is_active = 1
      WHERE p.statusActive = ? AND p.dispatchDate IS NULL AND p.poDate >= ?
        AND p.poGroup IN (${placeholders(groups.length)})
        AND COALESCE(p.statusPlanning, '') NOT LIKE ? AND COALESCE(p.statusWarehouse, '') NOT LIKE ? AND COALESCE(p.statusLogistics, '') NOT LIKE ?
        AND COALESCE(p.statusWarehouse, '') NOT IN (${placeholders(wh.length)})
        AND COALESCE(p.statusLogistics, '') NOT IN (${placeholders(lg.length)})
        ${onlyUids?.length ? `AND p.uid IN (${placeholders(onlyUids.length)})` : ''}
      ORDER BY p.poDate, p.uid
      LIMIT ?`,
    [OPW_STOCK.MOTHER_TYPE, PO_ACTIVE_STATUS.ACTIVE, since, ...groups, cancelled, cancelled, cancelled, ...wh, ...lg, ...(onlyUids ?? []), OPW_OPEN.MAX_ROWS + 1],
  );
  const truncated = pos.length > OPW_OPEN.MAX_ROWS;
  if (truncated) pos.length = OPW_OPEN.MAX_ROWS;

  // 2026-12-09 (user): a PO Uniware already finished (fully dispatched / complete / cancelled, per the PO Uniware sync) is
  // no work left: left out of the list, the engine and every total, even while PO Overview's own columns still say open
  const states = await uniwareStates(pos.map((p) => Number(p.uid)));
  // 2026-12-28: a cancelled answer counts only for the PO's CURRENT code (re-punched = the old code was cancelled, the PO is still open)
  const finished = (p: Raw) => {
    const st = states.get(Number(p.uid)), code = str(p.orderNo1);
    return uniwareSent(st) || (st?.soStatus === OPW_PACKAGES.SO_CANCELLED && (!code || st.soCode.trim() === code));
  };
  const doneInUniware = pos.filter(finished).length;
  if (doneInUniware) pos.splice(0, pos.length, ...pos.filter((p) => !finished(p)));

  // line totals (updated qty / value win, as PO Overview shows them), in chunks of uids
  const lineTotals = new Map<number, { qty: number; original: number; value: number; originalValue: number; gmv: number; originalGmv: number; lines: number }>();
  for (let i = 0; i < pos.length; i += OPW_OPEN.IN_CHUNK) {
    const ids = pos.slice(i, i + OPW_OPEN.IN_CHUNK).map((p) => Number(p.uid));
    const rows = await AppDataSource.query<Raw[]>(
      `SELECT shipmentOrderId id, COUNT(*) n, SUM(COALESCE(updatedQty, qty, 0)) qty, SUM(COALESCE(qty, 0)) original, SUM(COALESCE(updatedPoValue, poValue, 0)) value,
              SUM(COALESCE(poValue, 0)) originalValue, SUM(COALESCE(updatedGmv, gmv, 0)) gmv, SUM(COALESCE(gmv, 0)) originalGmv
         FROM ${TABLES.DETAILS_PURCHASE_ORDERS} WHERE shipmentOrderId IN (${placeholders(ids.length)}) GROUP BY shipmentOrderId`, ids);
    for (const r of rows) lineTotals.set(Number(r.id), { qty: num(r.qty), original: num(r.original), value: num(r.value), originalValue: num(r.originalValue), gmv: num(r.gmv), originalGmv: num(r.originalGmv), lines: num(r.n) });
  }

  // rate city: the location's pincode first, else its city; lane = PO's warehouse x rate city
  const [pins, cities, lanes, rateNames] = await Promise.all([
    AppDataSource.query<Raw[]>(`SELECT pincode, rate_city FROM ${TABLES.OPW_PINCODE_RATE_CITIES} WHERE is_active = 1`),
    AppDataSource.query<Raw[]>(`SELECT city, rate_city FROM ${TABLES.OPW_CITY_RATE_CITIES} WHERE is_active = 1`),
    AppDataSource.query<Raw[]>(`SELECT facility_id, rate_city, ${OPW_OPEN.MODES.map((m) => m.col).join(', ')} FROM ${TABLES.OPW_LANES} WHERE is_active = 1`),
    AppDataSource.query<Raw[]>(`SELECT name FROM ${TABLES.OPW_RATE_CITIES} WHERE is_active = 1`),
  ]);
  const rateByName = new Map(rateNames.map((r) => [txt(r.name).trim().toLowerCase(), txt(r.name)]));
  const bulkAddr = await bulkAddresses(pos.filter((p) => p.locCode === null && str(p.pin) === null && str(p.city) === null).map((p) => txt(p.poNumber)));
  const pinMap = new Map(pins.map((r) => [txt(r.pincode), txt(r.rate_city)]));
  const cityMap = new Map(cities.map((r) => [txt(r.city).trim().toLowerCase(), txt(r.rate_city)]));
  const laneMap = new Map(lanes.map((r) => [`${num(r.facility_id)}\u0001${txt(r.rate_city).toLowerCase()}`, r]));
  // the state of every pincode in play (all-India pincode list), for the last try: the state as a row of the Cities master
  const allPins = [...new Set([...pos.map((p) => str(p.pin)), ...[...bulkAddr.values()].map((b) => b.pincode)].filter((v): v is string => !!v))];
  const stateOfPin = new Map<string, string>();
  for (let i = 0; i < allPins.length; i += OPW_OPEN.IN_CHUNK) {
    const part = allPins.slice(i, i + OPW_OPEN.IN_CHUNK);
    for (const r of await AppDataSource.query<Raw[]>(`SELECT pincode, state FROM ${TABLES.MASTER_PINCODES} WHERE pincode IN (${placeholders(part.length)})`, part)) {
      if (str(r.state)) stateOfPin.set(txt(r.pincode), txt(r.state));
    }
  }
  // a few POs (a date save, a drawer): only their sale order lines (index load_id + po_number), not the whole load
  const so = await soLinesByPo(onlyUids?.length ? (pos.length ? pos.map((p) => txt(p.poNumber)) : ['']) : undefined);

  const rows: OpenPoRow[] = pos.map((p) => {
    const poDate = day(p.poDate);
    const pin = str(p.pin);
    const city = str(p.city);
    // first match wins: location pincode, location city, the order's own address (bulk), the location's name (D2C)
    const ba = bulkAddr.get(txt(p.poNumber));
    const byName = nameCity(str(p.locCode) ?? str(p.location));
    const F = OPW_RATE_CITY_FROM;
    const tries: [string | null | undefined, string][] = [
      [pin && pinMap.get(pin), F.PINCODE], [city && cityMap.get(city.toLowerCase()), F.CITY],
      [ba?.pincode && pinMap.get(ba.pincode), F.ORDER_PINCODE], [ba?.city && (cityMap.get(ba.city.toLowerCase()) ?? rateByName.get(ba.city.toLowerCase())), F.ORDER_CITY],
      [ba?.pinCity && (cityMap.get(ba.pinCity.toLowerCase()) ?? rateByName.get(ba.pinCity.toLowerCase())), F.ORDER_PINCODE],
      [byName && (cityMap.get(byName) ?? rateByName.get(byName)), F.LOCATION_NAME],
      [(() => { const st = stateOfPin.get(pin ?? ba?.pincode ?? ''); return st ? cityMap.get(st.toLowerCase()) : undefined; })(), F.STATE],
    ];
    const hit = tries.find(([v]) => !!v);
    const rateCity = hit?.[0] ?? null;
    const rateCityFrom = hit?.[1] ?? null;
    // a child warehouse in the same building (MUM_Warehouse2 under MUM_WAREHOUSE2, user 2026-12-17) ships on its mother's lanes
    const laneOf = (id: unknown) => (rateCity && id !== null && id !== undefined ? laneMap.get(`${num(id)}\u0001${rateCity.toLowerCase()}`) : undefined);
    const lane = laneOf(p.facilityId) ?? laneOf(p.parentFacilityId);
    const mode = lane ? OPW_OPEN.MODES.find((m) => lane[m.col] !== null && lane[m.col] !== undefined) : undefined;
    const laneDays = mode && lane ? num(lane[mode.col]) : null;
    const pickup = str(p.deliveryType) === OPW_DELIVERY.PICKUP;
    // every mode the lane has, cheapest first (OPW_MODES order: PTL, FTL, Train, Air); pickup = the channel collects (0 days)
    const lanes = pickup ? [{ mode: OPW_PICKUP_MODE, days: 0 }] : lane ? OPW_MODES.map((label) => OPW_OPEN.MODES.find((m) => m.label === label)!)
      .filter((m) => lane[m.col] !== null && lane[m.col] !== undefined).map((m) => ({ mode: m.label, days: num(lane[m.col]) })) : [];
    const closingTatDays = p.closingTat === null || p.closingTat === undefined ? null : num(p.closingTat);
    const currentAppointment = day(p.currentAppointmentDate);
    const firstAppointment = day(p.firstAppointmentDateCOPT);
    const expiry = cleanExpiry(p.labelsLink);
    const assumeDays = p.assumeDays === null || p.assumeDays === undefined ? null : num(p.assumeDays);
    const { deadline, source } = deadlineOf({ currentAppointment, firstAppointment, expiry, poDate, closingTatDays, assumeDays, neededBy: ba?.neededBy ?? null });
    const delivery = pickup ? OPW_DELIVERY.PICKUP : OPW_DELIVERY.DROP_IN;
    const projectedNote = source === D.PROJECTED && deadline
      ? `Projected appointment ${deadline}: no appointment yet, so PO date + ${assumeDays} days (${txt(p.channel)}, ${delivery}). Ask COPT for the real date`
      : null;
    const warehouse = str(p.facilityCode) ?? str(p.facility);
    const t = lineTotals.get(Number(p.uid)) ?? { qty: 0, original: 0, value: 0, originalValue: 0, gmv: 0, originalGmv: 0, lines: 0 };
    const statusPlanning = str(p.statusPlanning);
    const statusWarehouse = str(p.statusWarehouse);
    return {
      uid: Number(p.uid), poNumber: txt(p.poNumber), poDate, ageDays: poDate ? daysBetween(poDate, today) : null,
      channel: txt(p.channel), group: txt(p.poGroup), poType: str(p.poType), priority: p.priority === null || p.priority === undefined ? null : num(p.priority),
      location: str(p.locCode) ?? str(p.location), city: city ?? ba?.city ?? null, pincode: pin ?? ba?.pincode ?? null, rateCity, rateCityFrom,
      warehouse, isMother: num(p.isMother) === 1, status: statusOf(statusPlanning, statusWarehouse), statusPlanning, statusWarehouse,
      currentAppointment, firstAppointment, expiry, deadline, deadlineSource: source, closingTatDays, delivery, assumeDays, projectedNote,
      laneMode: pickup ? OPW_PICKUP_MODE : mode?.label ?? null, laneDays: pickup ? 0 : laneDays,
      criticalDispatch: deadline ? addDays(deadline, -(pickup ? 0 : laneDays ?? 0)) : null,
      orderedQty: t.qty, originalQty: t.original, orderedValue: Math.round(t.value * 100) / 100, originalValue: Math.round(t.originalValue * 100) / 100,
      orderedGmv: Math.round(t.gmv * 100) / 100, originalGmv: Math.round(t.originalGmv * 100) / 100, lines: t.lines, saleOrderCode: str(p.orderNo1),
      uniware: so.map.get(`${txt(p.poNumber)}\u0001${warehouse ?? ''}`) ?? null,
      pickListNo: str(p.pickListNo), facilityId: p.facilityId === null || p.facilityId === undefined ? null : num(p.facilityId), lanes,
      minFillPct: p.minFill === null || p.minFill === undefined ? null : num(p.minFill),
      partialAllowed: p.partialAllowed === null || p.partialAllowed === undefined ? null : num(p.partialAllowed) === 1,
    };
  });
  rows.sort((a, b) => (a.criticalDispatch ?? '9999').localeCompare(b.criticalDispatch ?? '9999') || (a.poDate ?? '').localeCompare(b.poDate ?? '') || a.uid - b.uid);

  const warehouses = warehousesOf(rows);
  return { today, maxAgeDays: OPW_OPEN.MAX_AGE_DAYS, stock: so.loadId ? { loadId: so.loadId, dataDay: so.dataDay } : null, truncated, doneInUniware, warehouses, rows };
};
