import { AppDataSource } from '../../config/data-source';
import {
  ERROR_CODES, OPW_COMPLETE, OPW_ENGINE, OPW_PACKAGES, OPW_PICKLIST, OPW_PO_STATUS, PO_UNIWARE_SYNC, TABLES, UNIWARE_PACKAGE_STEP, UNIWARE_WAREHOUSE_LADDER, type OpwPackStage, type OpwPoStatus,
} from '../../constants';
import { appError } from '../../utils/AppError';
import { opwTableExists } from './opw-final-read';

/*
 * Open PO Working step 9 (2026-12-07, option A = READ ONLY): packages + picklists stay in Uniware (the warehouse makes
 * them there as today); this reads what the PO Uniware sync already stored per PO (po_uniware_state: sale order status,
 * warehouse step, package code + status, courier, AWB, invoice) and works out the PO's stage with the Uniware daily
 * file's allocated / in process / complete qty. No Uniware call, no write.
 */

type Raw = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const txt = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');
const str = (v: unknown): string | null => (txt(v).trim() === '' ? null : txt(v).trim());
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : str(v)?.slice(0, 10) ?? null);
const S = OPW_PACKAGES.STAGE;

export interface OpwPackage { code: string; status: string; step: string | null }
export interface OpwUniwareState {
  soCode: string; soStatus: string | null; warehouseStep: string | null; fullyDispatched: boolean;
  qtyOrdered: number; qtyCancelled: number; qtyDispatched: number;
  packages: OpwPackage[]; packagesCut: boolean;
  couriers: string | null; awbs: string | null; invoices: string | null; invoiceDate: string | null;
  rtsSeenAt: Date | null; dispatchDate: string | null; deliveredDate: string | null; trackingLink: string | null; changedAt: Date | null;
}
/** The Uniware daily file's numbers of a PO (OpenPoRow.uniware). */
export interface OpwDaily { allocated: number; unallocated: number; inProcess: number; complete: number;
  /** Ordered with no stock yet: Uniware does not count these as unallocated. */
  unfulfillable?: number }

/** "PROCESSING | SP/1 PACKED, SP/2 CREATED" -> sale order status + packages (code may hold '/', status = last word). */
const packagesOf = (text: string | null): OpwPackage[] => {
  if (!text) return [];
  const bar = text.indexOf(' | ');
  if (bar < 0) return [];
  return text.slice(bar + 3).split(', ').map((p) => p.trim()).filter(Boolean).map((p) => {
    const sp = p.lastIndexOf(' ');
    const status = (sp < 0 ? '' : p.slice(sp + 1)).toUpperCase();
    return { code: sp < 0 ? p : p.slice(0, sp), status, step: UNIWARE_PACKAGE_STEP[status] ?? null };
  });
};

/** What the PO Uniware sync stored for these POs (missing table / PO = not in the map). */
export const uniwareStates = async (uids: number[]): Promise<Map<number, OpwUniwareState>> => {
  const map = new Map<number, OpwUniwareState>();
  if (!uids.length || !(await opwTableExists(TABLES.PO_UNIWARE_STATE))) return map;
  for (let i = 0; i < uids.length; i += 1000) {
    const ids = uids.slice(i, i + 1000);
    const rows = await AppDataSource.query<Raw[]>(
      `SELECT po_uid, so_code, so_status, warehouse_step, fully_dispatched, qty_ordered, qty_cancelled, qty_dispatched, rts_seen_at, dispatch_date,
              delivered_date, invoice_codes, invoice_date, couriers, awbs, tracking_link, packages_text, changed_at
         FROM ${TABLES.PO_UNIWARE_STATE} WHERE po_uid IN (${ids.map(() => '?').join(',')})`, ids);
    for (const r of rows) {
      const text = str(r.packages_text);
      map.set(num(r.po_uid), {
        soCode: txt(r.so_code), soStatus: str(r.so_status)?.toUpperCase() ?? null, warehouseStep: str(r.warehouse_step), fullyDispatched: num(r.fully_dispatched) === 1,
        qtyOrdered: num(r.qty_ordered), qtyCancelled: num(r.qty_cancelled), qtyDispatched: num(r.qty_dispatched),
        packages: packagesOf(text), packagesCut: (text?.length ?? 0) >= OPW_PACKAGES.TEXT_MAX,
        couriers: str(r.couriers), awbs: str(r.awbs), invoices: str(r.invoice_codes), invoiceDate: day(r.invoice_date),
        rtsSeenAt: r.rts_seen_at instanceof Date ? r.rts_seen_at : null, dispatchDate: day(r.dispatch_date), deliveredDate: day(r.delivered_date),
        trackingLink: str(r.tracking_link), changedAt: r.changed_at instanceof Date ? r.changed_at : null,
      });
    }
  }
  return map;
};

/** When the PO Uniware sync last ran (null = never on this database). */
export const uniwareSyncAt = async (): Promise<Date | null> => {
  const [r] = await AppDataSource.query<Raw[]>(`SELECT updated_at FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [PO_UNIWARE_SYNC.STATE_KEY]);
  return r?.updated_at instanceof Date ? r.updated_at : null;
};

/** The engine counts the PO as done: Uniware has it fully dispatched / the sale order complete. */
export const uniwareSent = (s: OpwUniwareState | undefined): boolean => !!s && (s.fullyDispatched || (!!s.soStatus && OPW_PACKAGES.SO_DONE.includes(s.soStatus)));

const rank = (step: string | null) => (step ? (UNIWARE_WAREHOUSE_LADDER as readonly string[]).indexOf(step) : -1);
const live = (s: OpwUniwareState | undefined) => (s ? s.packages.filter((p) => !OPW_PACKAGES.DEAD_PACKAGES.includes(p.status)) : []);

/** The PO's stage (see OPW_PACKAGES.STAGE). */
export const stageOf = (s: OpwUniwareState | undefined, daily: OpwDaily | null): OpwPackStage => {
  if (uniwareSent(s)) return S.DISPATCHED;
  if (s?.soStatus === OPW_PACKAGES.SO_CANCELLED) return S.CANCELLED;
  const pk = live(s);
  if (pk.length) {
    const low = Math.min(...pk.map((p) => rank(p.step)));
    if (low >= rank('Dispatched')) return S.DISPATCHED;
    if (low >= rank('RTS')) return S.RTS;
    if (low >= rank('Packed')) return S.PACKED;
  }
  if (daily) {
    const started = daily.allocated + daily.inProcess + daily.complete;
    if (started > 0 && daily.unallocated <= 0) return S.PICKLISTED;
    if (started > 0 || pk.length) return S.PICKLIST_PART;
    return S.NOT_PICKLISTED;
  }
  if (pk.length) return S.PICKLIST_PART;
  return s ? S.NOT_PICKLISTED : S.NOT_READ;
};

export interface OpwShipment { code: string; status: OpwPoStatus }
export interface OpwPoStatusInfo {
  status: OpwPoStatus;
  /** Live (not cancelled) packages, in Uniware's order. */
  shipments: OpwShipment[];
  /** Every package is dispatched but the sale order is not: units still without a package / not sent. */
  leftUnits: number;
}
/** The PO's status = the lowest of its live packages (PM 2026-12-28); picklisted = package codes on a POST_FG picklist. */
export const poStatusOf = (s: OpwUniwareState | undefined, daily: OpwDaily | null, saleOrderCode: string | null, picklisted: ReadonlySet<string>): OpwPoStatusInfo => {
  const P = OPW_PO_STATUS.STATUS;
  // re-punched: the stored answer is the old code's
  const own = s && (!saleOrderCode || s.soCode.trim() === saleOrderCode.trim()) ? s : undefined;
  const shipments = live(own).map((p): OpwShipment => {
    const status = (OPW_PO_STATUS.PACKAGE[p.status] ?? P.SO_CREATED) as OpwPoStatus;
    return { code: p.code, status: status === P.SO_CREATED && picklisted.has(p.code) ? P.PICKLIST_CREATED : status };
  });
  const only = (status: OpwPoStatus, leftUnits = 0): OpwPoStatusInfo => ({ status, shipments, leftUnits });
  if (own?.soStatus === OPW_PACKAGES.SO_CANCELLED) return only(P.CANCELLED);
  if (uniwareSent(own)) return only(P.DISPATCHED);
  if (shipments.length) {
    const low = Math.min(...shipments.map((x) => OPW_PO_STATUS.LADDER.indexOf(x.status)));
    const status = OPW_PO_STATUS.LADDER[low] as OpwPoStatus;
    return only(status, status === P.DISPATCHED && own ? Math.max(0, own.qtyOrdered - own.qtyCancelled - own.qtyDispatched) : 0);
  }
  if (own || daily) return only(P.SO_CREATED);
  return only(saleOrderCode ? P.NOT_READ : P.NOT_IN_UNIWARE);
};

/**
 * Nothing left to do on the PO (PM 2026-12-28): cancelled, or every shipment at RTS or further AND no units left over (Uniware's
 * own count, else the daily file's units not allocated / with no stock yet: they get their own package later, PM 2026-12-30); the left-over given up by the final action 'cancel short qty' counts as none.
 */
export const isComplete = (info: OpwPoStatusInfo, s: OpwUniwareState | undefined, daily: OpwDaily | null, finalAction: string | null): boolean => {
  if (!OPW_COMPLETE.STATUSES.includes(info.status)) return false;
  if (info.status === OPW_PO_STATUS.STATUS.CANCELLED || uniwareSent(s)) return true;
  if (s?.packagesCut) return false; // more packages than the stored text holds: the lowest is not known
  return finalAction === OPW_ENGINE.OPTION.CANCEL_SHORT || (info.leftUnits === 0 && !(daily && daily.unallocated + (daily.unfulfillable ?? 0) > 0));
};

/** Package codes on the picklists POST_FG made in Uniware (one read for the whole list). */
export const picklistedPackages = async (): Promise<Set<string>> => {
  if (!(await opwTableExists(TABLES.OPW_PICKLISTS))) return new Set();
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT package_codes FROM ${TABLES.OPW_PICKLISTS} WHERE status = ? AND created_at >= NOW() - INTERVAL ${OPW_PICKLIST.WAREHOUSE_LIST_DAYS} DAY`, [OPW_PICKLIST.STATUS.CREATED]);
  return new Set(rows.flatMap((r) => {
    const v: unknown = typeof r.package_codes === 'string' ? JSON.parse(r.package_codes) : r.package_codes;
    return Array.isArray(v) ? v.map(txt) : [];
  }));
};

export interface OpwPackBrief {
  stage: OpwPackStage; packages: number; rtsPackages: number;
  /** Nothing left to picklist (daily file) or the short qty cancelled by the final action. */
  allSent: boolean; allRts: boolean; ready: boolean; changedAt: Date | null;
}
/** The list's brief per PO (+ the drawer's checklist). */
export const packBriefOf = (s: OpwUniwareState | undefined, daily: OpwDaily | null, finalAction: string | null): OpwPackBrief => {
  const stage = stageOf(s, daily);
  const pk = live(s);
  const allRts = stage === S.RTS || stage === S.DISPATCHED;
  const allSent = stage === S.DISPATCHED || (!!daily && daily.unallocated <= 0 && daily.allocated + daily.inProcess + daily.complete > 0)
    || finalAction === OPW_ENGINE.OPTION.CANCEL_SHORT;
  return { stage, packages: pk.length, rtsPackages: pk.filter((p) => rank(p.step) >= rank('RTS')).length, allSent, allRts, ready: allSent && allRts, changedAt: s?.changedAt ?? null };
};

/** GET /po-working/packages/pos/:uid : what the Uniware sync stored for one PO (state null = not read yet). */
export const packagesOfPo = async (rawUid: unknown) => {
  const uid = txt(rawUid);
  if (!/^[1-9]\d{0,9}$/.test(uid)) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'uid', code: 'FIELD_INVALID', message: 'uid must be a PO id' }]);
  const states = await uniwareStates([Number(uid)]);
  return { uid: Number(uid), syncAt: await uniwareSyncAt(), state: states.get(Number(uid)) ?? null };
};
