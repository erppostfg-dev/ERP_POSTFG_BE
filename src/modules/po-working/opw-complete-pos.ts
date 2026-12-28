import { AppDataSource } from '../../config/data-source';
import { OPW_COMPLETE, OPW_OPEN, OPW_PO_STATUS, PO_ACTIVE_STATUS, TABLES, type OpwPoStatus } from '../../constants';
import { istToday } from '../intransit/input-store';
import { currentFinals } from './opw-final-read';
import { addDays, listOpenPos } from './opw-open-pos';
import { isComplete, picklistedPackages, poStatusOf, uniwareStates, type OpwShipment } from './opw-packages';

/*
 * Open PO Working > 'Complete Orders' (PM 2026-12-28, POSTFG-64). READ ONLY: every PO that is no longer in the open list:
 * all shipments at RTS or further, dispatched, or cancelled, per Uniware's stored answer or the team's own PO Overview
 * columns. POs of the last <days> days (PO date), plus every PO still waiting at RTS whatever its age, so none is in neither tab.
 */

type Raw = Record<string, unknown>;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const str = (v: unknown): string | null => (txt(v).trim() === '' ? null : txt(v).trim());
const num = (v: unknown): number => Number(v ?? 0) || 0;
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : str(v)?.slice(0, 10) ?? null);
const r2 = (n: number) => Math.round(n * 100) / 100;
const marks = (n: number) => Array(n).fill('?').join(',');
const P = OPW_PO_STATUS.STATUS;
const BY = OPW_COMPLETE.CLOSED_BY;

export interface CompletePoRow {
  uid: number; poNumber: string; poDate: string | null; channel: string; group: string; location: string | null; warehouse: string | null;
  saleOrderCode: string | null; status: OpwPoStatus; shipments: OpwShipment[];
  /** uniware = Uniware says so; team = PO Overview's own status / dispatch date. */
  closedBy: string; teamStatus: string | null;
  dispatchDate: string | null; deliveredDate: string | null; invoices: string | null;
  qty: number; value: number; gmv: number;
}

/** GET /po-working/complete-pos?days= */
export const listCompletePos = async (rawDays: unknown) => {
  const asked = Number(rawDays);
  const days = OPW_COMPLETE.DAYS.includes(asked) ? asked : OPW_COMPLETE.DEFAULT_DAYS;
  const today = istToday();
  // what the open list still has, split by the same rule as GET /open-pos
  const open = (await listOpenPos()).rows;
  const [openStates, finals, picklisted] = await Promise.all([uniwareStates(open.map((r) => r.uid)), currentFinals(open.map((r) => r.uid)), picklistedPackages()]);
  const stillOpen = new Set<number>();
  const atRts: number[] = [];
  for (const r of open) {
    const s = openStates.get(r.uid);
    if (isComplete(poStatusOf(s, r.uniware, r.saleOrderCode, picklisted), s, r.uniware, finals.get(r.uid)?.action ?? null)) atRts.push(r.uid);
    else stillOpen.add(r.uid);
  }

  const groups = OPW_OPEN.GROUPS as readonly string[];
  const read = await AppDataSource.query<Raw[]>(
    `SELECT p.uid, p.poNumber, p.poDate, p.channel, p.poGroup, p.location, p.facility, f.code facilityCode, p.orderNo1, p.statusPlanning, p.statusWarehouse,
            p.statusLogistics, p.dispatchDate, p.deliveryDate, p.invoiceChallanNumber
       FROM ${TABLES.MASTER_PURCHASE_ORDERS} p LEFT JOIN ${TABLES.MASTER_FACILITIES} f ON f.id = p.facilityId
      WHERE p.statusActive = ? AND p.poGroup IN (${marks(groups.length)}) AND (p.poDate >= ?${atRts.length ? ` OR p.uid IN (${marks(atRts.length)})` : ''})
      ORDER BY p.poDate DESC, p.uid DESC LIMIT ?`,
    [PO_ACTIVE_STATUS.ACTIVE, ...groups, addDays(today, -days), ...atRts, OPW_OPEN.MAX_ROWS + stillOpen.size + 1]);
  const closed = read.filter((p) => !stillOpen.has(Number(p.uid)));
  const truncated = closed.length > OPW_OPEN.MAX_ROWS;
  if (truncated) closed.length = OPW_OPEN.MAX_ROWS;
  const uids = closed.map((p) => Number(p.uid));

  const rts = new Set(atRts);
  const states = await uniwareStates(uids);
  const totals = new Map<number, { qty: number; value: number; gmv: number }>();
  for (let i = 0; i < uids.length; i += OPW_OPEN.IN_CHUNK) {
    const ids = uids.slice(i, i + OPW_OPEN.IN_CHUNK);
    // the PO's own numbers: the latest qty, or as the PO came when the latest is 0 (as the open list shows them)
    for (const r of await AppDataSource.query<Raw[]>(
      `SELECT shipmentOrderId id, SUM(COALESCE(updatedQty, qty, 0)) qty, SUM(COALESCE(qty, 0)) q0, SUM(COALESCE(updatedPoValue, poValue, 0)) val, SUM(COALESCE(poValue, 0)) v0,
              SUM(COALESCE(updatedGmv, gmv, 0)) gmv, SUM(COALESCE(gmv, 0)) g0
         FROM ${TABLES.DETAILS_PURCHASE_ORDERS} WHERE shipmentOrderId IN (${marks(ids.length)}) GROUP BY shipmentOrderId`, ids)) {
      totals.set(Number(r.id), num(r.qty) ? { qty: num(r.qty), value: num(r.val), gmv: num(r.gmv) } : { qty: num(r.q0), value: num(r.v0), gmv: num(r.g0) });
    }
  }

  const rows = closed.map((p): CompletePoRow => {
    const uid = Number(p.uid);
    const s = states.get(uid);
    const code = str(p.orderNo1);
    const info = poStatusOf(s, null, code, picklisted);
    const team = [str(p.statusLogistics), str(p.statusWarehouse), str(p.statusPlanning)];
    const teamCancelled = team.find((x) => x?.startsWith(OPW_OPEN.CANCELLED_PREFIX)) ?? null;
    // Uniware's own end state first (RTS only when nobody closed it yet); else the team closed it (cancelled, or dispatched / delivered / RTO / lost)
    const byUniware = rts.has(uid) || info.status === P.DISPATCHED || info.status === P.CANCELLED;
    const t = totals.get(uid) ?? { qty: 0, value: 0, gmv: 0 };
    return {
      uid, poNumber: txt(p.poNumber), poDate: day(p.poDate), channel: txt(p.channel), group: txt(p.poGroup), location: str(p.location),
      warehouse: str(p.facilityCode) ?? str(p.facility), saleOrderCode: code,
      status: byUniware ? info.status : teamCancelled ? P.CANCELLED : P.DISPATCHED, shipments: info.shipments,
      closedBy: byUniware ? BY.UNIWARE : BY.TEAM, teamStatus: teamCancelled ?? team[0] ?? team[1] ?? team[2],
      dispatchDate: day(p.dispatchDate) ?? s?.dispatchDate ?? null, deliveredDate: day(p.deliveryDate) ?? s?.deliveredDate ?? null,
      invoices: str(p.invoiceChallanNumber) ?? s?.invoices ?? null, qty: t.qty, value: r2(t.value), gmv: r2(t.gmv),
    };
  });
  return { today, days, dayOptions: OPW_COMPLETE.DAYS, truncated, rows };
};
