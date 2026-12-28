import {
  COLUMN_ACCESS,
  ColumnAccess,
  ColumnDef,
  DELIVERY_TYPE,
  OPW_PO_STATUS,
  ERROR_CODES,
  PICKUP_CHANNELS,
  PO_KEY_COLUMNS,
  PO_SYSTEM_COLUMNS,
  PO_UNIWARE_COLUMNS,
  PO_TEAM_COLUMNS,
  PO_TEAM_LABEL,
  PO_TEAM_ORDER,
  PoTeam,
  STATUS_WHEN_EMPTY,
  UNIWARE_WAREHOUSE_LADDER,
} from '../../constants';
import { canEditShipment, PoOverviewAccess } from './po-overview.access';
import { DetailsPurchaseOrder, MasterCourierRate, MasterPurchaseOrder, PoUniwareState } from '../../entities';
import { appError } from '../../utils/AppError';
import { matchKey } from '../masters/master-match';
import { currentFinals } from '../po-working/opw-final-read';
import { picklistedPackages, poStatusOf, uniwareStates } from '../po-working/opw-packages';
import {
  facilitiesByIds,
  filterOptions,
  FilterOptions,
  finalStatusRows,
  findLinePage,
  findLinesOfShipment,
  findShipment,
  findShipmentPage,
  lineTotals,
  locationsByIds,
  uniwareStatesOf,
  Paging,
  partnersByIds,
  PoOverviewFilters,
  ratesOfPartners,
  skuWeights,
} from './po-overview.queries';

/*
 * PO Overview: our POs as PEPIMS's dashboard shows them. A shipment item = every master_purchase_orders column as
 * stored (camelCase, dates as YYYY-MM-DD) + the line sums + the columns PEPIMS computes:
 *   currentAppointmentDate   currentAppointmentDate, else firstAppointmentDateCOPT
 *   statusFinal              master_final_status_map for the three stages (empty stage = STATUS_WHEN_EMPTY); null = no mapping
 *   tatDays                  the courier rate's TAT (first transporter, facility pickup city -> location drop city), else the partner's
 *   criticalDispatchDate     current appointment date - TAT days
 *   ratePerKg                rpk, else that courier rate
 *   deliveryType             stored, else Amazon / Flipkart "Pick up", others "Drop in"
 *   channelType              stored, else the delivery location's appointment channel type (B2B / B2C)
 * The page's "PO Expiry Date" is PEPIMS's labelsLink column (PEPIMS keeps the expiry there).
 */

/** master_purchase_orders DATE columns: sent as YYYY-MM-DD. */
const DATE_FIELDS = [
  'entryDate', 'poDate', 'dispatchDateTentative', 'workingDatePlanner', 'rtsDate', 'dispatchDate', 'currentAppointmentDate',
  'firstAppointmentDateCOPT', 'invoiceDate', 'deliveryDate', 'firstAppointmentDate', 'secondAppointmentDate', 'thirdAppointmentDate',
  'appointmentShootedDate', 'appointmentRequestedDate',
] as const;

const day = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString().slice(0, 10);
};
const minusDays = (isoDay: string, days: number): string => new Date(Date.parse(`${isoDay}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

type Stages = { statusPlanning: string | null; statusWarehouse: string | null; statusLogistics: string | null };
const stageKey = (s: Stages) => [s.statusPlanning, s.statusWarehouse, s.statusLogistics].map((v) => matchKey(v) || matchKey(STATUS_WHEN_EMPTY)).join('|');
/** Final status of a PO's three stages; null = no row in master_final_status_map. */
const finalStatusLookup = (rows: (Stages & { statusFinal: string })[]) => {
  const map = new Map(rows.map((m) => [stageKey(m), m.statusFinal]));
  return (po: Stages): string | null => map.get(stageKey(po)) ?? null;
};

export interface ShipmentComputed {
  lines: number;
  updatedQty: number;
  updatedGmv: number;
  updatedPoValue: number;
  currentAppointmentDate: string | null;
  statusFinal: string | null;
  tatDays: number | null;
  criticalDispatchDate: string | null;
  ratePerKg: number | null;
  deliveryType: string;
  channelType: string | null;
}

export type ShipmentItem = Omit<Record<string, unknown>, keyof ShipmentComputed> & ShipmentComputed & { uid: string };

/** Everything the computed columns need for a set of shipments, read once per request. */
const contextFor = async (pos: MasterPurchaseOrder[]) => {
  const ids = <T>(values: (T | null | undefined)[]) => [...new Set(values.filter((v): v is T => v !== null && v !== undefined))];
  const partnerIds = ids(pos.map((p) => p.firstTransporterId));
  const [totals, finals, facilities, partners, rates, locations, uniware, opwFinals, opwStates, picklisted] = await Promise.all([
    lineTotals(pos.map((p) => p.uid)),
    finalStatusRows(),
    facilitiesByIds(ids(pos.map((p) => p.facilityId))),
    partnersByIds(partnerIds),
    ratesOfPartners(partnerIds),
    locationsByIds(ids(pos.map((p) => p.locationId))),
    uniwareStatesOf(pos.map((p) => p.uid)),
    // Open PO Working final actions (step 7, read only; table missing = none)
    currentFinals(pos.map((p) => Number(p.uid))),
    uniwareStates(pos.map((p) => Number(p.uid))),
    picklistedPackages(),
  ]);
  return {
    totals,
    finalOf: finalStatusLookup(finals),
    facilities: new Map(facilities.map((f) => [f.id, f])),
    partners: new Map(partners.map((p) => [p.id, p])),
    rates,
    locations: new Map(locations.map((l) => [String(l.id), l])),
    uniware,
    opwFinals,
    opwStates,
    picklisted,
  };
};
type Context = Awaited<ReturnType<typeof contextFor>>;

/** The PO's status as Open PO Working shows it (same rule), + each shipment's own; not read in Uniware = empty. */
const poStatusFields = (po: MasterPurchaseOrder, c: Context) => {
  const info = poStatusOf(c.opwStates.get(Number(po.uid)), null, po.orderNo1, c.picklisted);
  const label = (s: string) => OPW_PO_STATUS.LABEL[s] ?? null;
  return {
    opwPoStatus: label(info.status),
    opwShipments: info.shipments.length ? info.shipments.map((s) => `${s.code} ${label(s.status) ?? s.status}`).join(', ') : null,
  };
};

/** The read-only Uniware columns of a shipment (PO_UNIWARE_COLUMNS); never read = all empty. */
const uniwareFields = (po: MasterPurchaseOrder, u: PoUniwareState | undefined): Record<string, unknown> => {
  if (!u) return Object.fromEntries(PO_UNIWARE_COLUMNS.map((col) => [col.field, null]));
  const ladder = UNIWARE_WAREHOUSE_LADDER as readonly string[];
  const team = (po.statusWarehouse ?? '').trim() || ladder[0];
  const differs: string[] = [];
  // only on Uniware's ladder: Hold / Cancelled / other team statuses are the team's call, not a difference
  if (u.warehouseStep && ladder.includes(team) && team !== u.warehouseStep) differs.push(`Warehouse: ${team} · Uniware: ${u.warehouseStep}`);
  if (u.dispatchDate && !day(po.dispatchDate)) differs.push(`Dispatch date empty · Uniware: ${day(u.dispatchDate)}`);
  if (u.invoiceCodes && !(po.invoiceChallanNumber ?? '').trim()) differs.push(`Invoice empty · Uniware: ${u.invoiceCodes}`);
  return {
    uwDiffers: differs.length ? differs.join('; ') : null,
    uwWarehouseStep: u.warehouseStep,
    uwSoStatus: u.soStatus,
    uwQty: u.qtyOrdered ? `${u.qtyDispatched} / ${u.qtyOrdered}${u.qtyCancelled ? ` (${u.qtyCancelled} cancelled)` : ''}` : null,
    uwDispatchDate: day(u.dispatchDate),
    uwDeliveredDate: day(u.deliveredDate),
    uwInvoice: u.invoiceCodes,
    uwInvoiceDate: day(u.invoiceDate),
    uwInvoiceValue: u.invoiceValue === null ? null : Number(u.invoiceValue),
    uwCourier: u.couriers,
    uwAwb: u.awbs,
    uwCourierStatus: u.courierStatus,
    uwReadAt: po.lastSyncedAt ? new Date(po.lastSyncedAt).toISOString() : null,
  };
};

const toShipmentItem = (po: MasterPurchaseOrder, c: Context): ShipmentItem => {
  const plain: Record<string, unknown> = { ...po };
  for (const k of DATE_FIELDS) plain[k] = day(plain[k]);
  const t = c.totals.get(po.uid) ?? { lines: 0, updatedQty: 0, updatedGmv: 0, updatedPoValue: 0 };
  const currentAppointmentDate = day(po.currentAppointmentDate) ?? day(po.firstAppointmentDateCOPT);
  const facility = po.facilityId !== null ? c.facilities.get(po.facilityId) : undefined;
  const location = po.locationId !== null ? c.locations.get(String(po.locationId)) : undefined;
  const partner = po.firstTransporterId !== null ? c.partners.get(po.firstTransporterId) : undefined;
  const rate: MasterCourierRate | undefined = partner && facility?.pickupLocation && location?.dropLocation
    ? c.rates.find((r) => r.courierPartnerId === partner.id && matchKey(r.pickupLocation) === matchKey(facility.pickupLocation) && matchKey(r.dropLocation) === matchKey(location.dropLocation))
    : undefined;
  const tatDays = rate?.tatDays ?? partner?.tatDays ?? null;
  return {
    ...plain,
    uid: po.uid,
    ...t,
    currentAppointmentDate,
    statusFinal: c.finalOf(po),
    tatDays,
    criticalDispatchDate: currentAppointmentDate && tatDays !== null ? minusDays(currentAppointmentDate, tatDays) : null,
    ratePerKg: po.rpk ?? rate?.ratePerKg ?? null,
    deliveryType: po.deliveryType || (PICKUP_CHANNELS.includes(matchKey(po.channel)) ? DELIVERY_TYPE.PICK_UP : DELIVERY_TYPE.DROP_IN),
    channelType: po.channelType || location?.appointmentChannelType || null,
    ...uniwareFields(po, c.uniware.get(String(po.uid))),
    ...poStatusFields(po, c),
    opwFinalAction: c.opwFinals.get(Number(po.uid))?.actionText ?? null,
    opwOverrideReason: c.opwFinals.get(Number(po.uid))?.reason ?? null,
  };
};

/**
 * What a person gets of an item: the fields of a column group they have no access to are removed (on the server, so
 * they never reach the browser), except the key columns every tab shows.
 */
const KEY_FIELDS = new Set(PO_KEY_COLUMNS.map((c) => c.field));
export const hiddenFields = (a: PoOverviewAccess): Set<string> =>
  new Set(PO_TEAM_ORDER.filter((t) => a.groups[t] === COLUMN_ACCESS.NONE).flatMap((t) => PO_TEAM_COLUMNS[t].map((c) => c.field)).filter((f) => !KEY_FIELDS.has(f)));
const withoutHidden = <T extends object>(item: T, hidden: Set<string>): T =>
  (hidden.size ? Object.fromEntries(Object.entries(item).filter(([k]) => !hidden.has(k))) : item) as T;

export type ShipmentForUser = ShipmentItem & { /** May this person edit this shipment (team + facility)? */ canEdit: boolean };

/** Shipments as this person sees them (the list and the download, 2026-12-07). */
export const shipmentItemsFor = async (rows: MasterPurchaseOrder[], a: PoOverviewAccess): Promise<ShipmentForUser[]> => {
  const c = await contextFor(rows);
  const hidden = hiddenFields(a);
  return rows.map((po) => ({ ...withoutHidden(toShipmentItem(po, c), hidden), canEdit: canEditShipment(a, po.facilityId) }));
};

export const listShipments = async (f: PoOverviewFilters, p: Paging, a: PoOverviewAccess): Promise<{ items: ShipmentForUser[]; total: number }> => {
  const { rows, total } = await findShipmentPage(f, p);
  return { items: await shipmentItemsFor(rows, a), total };
};

export interface LineItem {
  id: string;
  shipmentUid: string;
  srNo: string | null;
  skuName: string | null;
  skuCode: string | null;
  channelSkuCode: string | null;
  brandName: string | null;
  qty: number | null;
  gmv: number | null;
  poValue: number | null;
  updatedQty: number | null;
  updatedGmv: number | null;
  updatedPoValue: number | null;
  channelInwardingQuantity: number | null;
  accountsWorking: string | null;
  actualWeight: number | null;
  /** master_skus.weight_g of the SKU (per unit). */
  productWeightG: number | null;
  // The shipment's fields the line grid shows.
  entryDate: string | null;
  poDate: string | null;
  poNumber: string | null;
  channel: string | null;
  location: string | null;
  facility: string | null;
  workingDatePlanner: string | null;
  dispatchDate: string | null;
  currentAppointmentDate: string | null;
  statusPlanning: string | null;
  statusWarehouse: string | null;
  statusLogistics: string | null;
  statusFinal: string | null;
}

const toLineItems = async (lines: DetailsPurchaseOrder[], shipmentOf: (l: DetailsPurchaseOrder) => MasterPurchaseOrder): Promise<LineItem[]> => {
  const [weights, finals] = await Promise.all([
    skuWeights([...new Set(lines.map((l) => l.skuCode).filter((s): s is string => !!s))]),
    finalStatusRows(),
  ]);
  const finalOf = finalStatusLookup(finals);
  return lines.map((l) => {
    const po = shipmentOf(l);
    return {
      id: l.id,
      shipmentUid: l.shipmentOrderId,
      srNo: l.srNo,
      skuName: l.skuName,
      skuCode: l.skuCode,
      channelSkuCode: l.channelSkuCode,
      brandName: l.brandName,
      qty: l.qty,
      gmv: l.gmv,
      poValue: l.poValue,
      updatedQty: l.updatedQty,
      updatedGmv: l.updatedGmv,
      updatedPoValue: l.updatedPoValue,
      channelInwardingQuantity: l.channelInwardingQuantity,
      accountsWorking: l.accountsWorking,
      actualWeight: l.actualWeight,
      productWeightG: weights.get(matchKey(l.skuCode)) ?? null,
      entryDate: day(po.entryDate),
      poDate: day(po.poDate),
      poNumber: po.poNumber,
      channel: po.channel,
      location: po.location,
      facility: po.facility,
      workingDatePlanner: day(po.workingDatePlanner),
      dispatchDate: day(po.dispatchDate),
      currentAppointmentDate: day(po.currentAppointmentDate) ?? day(po.firstAppointmentDateCOPT),
      statusPlanning: po.statusPlanning,
      statusWarehouse: po.statusWarehouse,
      statusLogistics: po.statusLogistics,
      statusFinal: finalOf(po),
    };
  });
};

/** Lines (with their shipment loaded) as this person sees them (the list and the download, 2026-12-07). */
export const lineItemsFor = async (rows: DetailsPurchaseOrder[], a: PoOverviewAccess): Promise<LineItem[]> => {
  const hidden = hiddenFields(a);
  return (await toLineItems(rows, (l) => l.purchaseOrder)).map((i) => withoutHidden(i, hidden));
};

export const listLines = async (f: PoOverviewFilters, p: Paging, a: PoOverviewAccess): Promise<{ items: LineItem[]; total: number }> => {
  const { rows, total } = await findLinePage(f, p);
  return { items: await lineItemsFor(rows, a), total };
};

/** One shipment with its lines (the details drawer). */
export const getShipment = async (uid: string, a: PoOverviewAccess): Promise<{ shipment: ShipmentForUser; lines: LineItem[] }> => {
  const po = await findShipment(uid);
  if (!po) throw appError(ERROR_CODES.SHIPMENT_NOT_FOUND, uid);
  const [c, lines] = await Promise.all([contextFor([po]), findLinesOfShipment(uid)]);
  const hidden = hiddenFields(a);
  return {
    shipment: { ...withoutHidden(toShipmentItem(po, c), hidden), canEdit: canEditShipment(a, po.facilityId) },
    lines: (await toLineItems(lines, () => po)).map((i) => withoutHidden(i, hidden)),
  };
};

export const getFilterOptions = (): Promise<FilterOptions> => filterOptions();

export interface TeamColumns {
  key: PoTeam;
  label: string;
  /** Position in the workflow (1 = first). */
  step: number;
  access: ColumnAccess;
  columns: readonly ColumnDef[];
}

export interface PoOverviewColumns {
  keyColumns: readonly ColumnDef[];
  systemColumns: readonly ColumnDef[];
  /** What Uniware says, read-only (2026-12-01). */
  uniwareColumns: readonly ColumnDef[];
  /** In workflow order; teams whose columns the person may not see are left out. */
  teams: TeamColumns[];
  /** The person's team (null = none). */
  team: string | null;
  /** true = the person edits only shipments of `facilities`; the screen opens filtered to them. */
  facilityScoped: boolean;
  facilities: string[];
}

/** The column groups and this person's access to each (team_column_access, page access, role; po-overview.access.ts). */
export const getColumns = (a: PoOverviewAccess): PoOverviewColumns => ({
  keyColumns: PO_KEY_COLUMNS,
  systemColumns: PO_SYSTEM_COLUMNS,
  uniwareColumns: PO_UNIWARE_COLUMNS,
  teams: PO_TEAM_ORDER.map((key, i) => ({ key, label: PO_TEAM_LABEL[key], step: i + 1, access: a.groups[key], columns: PO_TEAM_COLUMNS[key] }))
    .filter((t) => t.access !== COLUMN_ACCESS.NONE),
  team: a.team,
  facilityScoped: a.facilityScoped,
  facilities: a.facilityCodes,
});
