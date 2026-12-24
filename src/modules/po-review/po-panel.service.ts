import { AppDataSource } from '../../config/data-source';
import { ChannelName, ERROR_CODES, FACILITY_PICK, TABLES } from '../../constants';
import { MasterFacility, PoUpload } from '../../entities';
import { appError } from '../../utils/AppError';
import { facilityEditLock } from '../facility-pick/facility-edit.service';
import { facilityPickOn } from '../facility-pick/facility-pick.settings';

/*
 * The Processed PO panel (PRD pieces 4 + 9, 2026-12-24): one read for the side panel of a processed PO, like the D2C
 * transfer panel: the saved PO (header + lines), its warehouse and whether it may still change here (Edit facility), the
 * Uniware state POST FG last read, and ONE timeline of everything that happened to the order (request, approvals,
 * cancel, new code, facility switch / change, put back, Create in Uniware, History lines). Read only.
 */

export interface PanelEvent { at: string; kind: string; title: string; detail: string | null; by: string | null }

const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
/** A DB / JSON value as text ('' for anything that is not a plain value). */
const str = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? `${v}` : v instanceof Date ? v.toISOString() : '');
const text = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : str(v) || null);

type Q = Record<string, unknown>;

export const poPanel = async (uploadId: string, roles: string[]) => {
  const upload = await AppDataSource.getRepository(PoUpload).findOneBy({ id: uploadId });
  if (!upload) throw appError(ERROR_CODES.UPLOAD_NOT_FOUND, uploadId);
  const uid = upload.poUid;
  const [po] = uid ? await AppDataSource.query<Q[]>(
    `SELECT o.uid, o.poNumber, o.orderNo1, o.channel, o.location, o.customerCode, o.facility, o.poDate, o.totalUnits, o.brandName, o.locationId,
            d.facility_code masterFacility, d.channel_location_code locationCode
       FROM ${TABLES.MASTER_PURCHASE_ORDERS} o LEFT JOIN ${TABLES.DETAILS_CHANNELS} d ON d.id = o.locationId WHERE o.uid = ?`, [uid]) : [];
  const lines = uid ? await AppDataSource.query<Q[]>(
    `SELECT id, skuCode, skuName, channelSkuCode, qty, poValue FROM ${TABLES.DETAILS_PURCHASE_ORDERS} WHERE shipmentOrderId = ? ORDER BY id`, [uid]) : [];
  const [uniware] = uid ? await AppDataSource.query<Q[]>(`SELECT * FROM ${TABLES.PO_UNIWARE_STATE} WHERE po_uid = ?`, [uid]) : [];

  // ---- the timeline: every source in one list, newest first
  const events: PanelEvent[] = [];
  const subs = await AppDataSource.query<Q[]>(
    `SELECT s.id, s.status, s.fixes, s.submitted_at, s.decided_at, s.decision_remark, s.submit_remark, s.sale_order_code, su.name sub, du.name dec
       FROM ${TABLES.PO_REVIEW_SUBMISSIONS} s LEFT JOIN ${TABLES.USERS} su ON su.id = s.submitted_by LEFT JOIN ${TABLES.USERS} du ON du.id = s.decided_by
      WHERE s.upload_id = ? ORDER BY s.id`, [uploadId]);
  for (const s of subs) {
    const f = (typeof s.fixes === 'string' ? JSON.parse(s.fixes) : s.fixes ?? {}) as Q & { repunch?: Q; cancel?: Q; facility?: Q; approval?: { parts?: Q[]; putback?: Q } };
    const what = f.cancel ? 'Cancel' : f.repunch ? 'Re-punch' : 'Review';
    const why = text(f.repunch?.reasonLabel ?? f.cancel?.reasonLabel ?? s.submit_remark);
    events.push({ at: iso(s.submitted_at as Date)!, kind: 'request', title: `${what} asked`, detail: [why, text(f.repunch?.note ?? f.cancel?.note)].filter(Boolean).join(': ') || null, by: text(s.sub) });
    for (const p of f.approval?.parts ?? []) {
      if (p.at) events.push({ at: str(p.at), kind: 'approval', title: `${str(p.part) === 'warehouse' ? 'Warehouse' : 'Operations'} part ${str(p.status)}`, detail: text(p.remark), by: text(p.by) });
    }
    if (s.decided_at) {
      const code = f.repunch ? `${str(f.repunch.fromCode)} → ${str(s.sale_order_code ?? f.repunch.toCode)}` : text(s.sale_order_code);
      events.push({ at: iso(s.decided_at as Date)!, kind: 'decision', title: `${what} ${str(s.status)}`, detail: [code, text(s.decision_remark)].filter(Boolean).join(' · ') || null, by: text(s.dec) });
    }
    const sw = f.repunch?.switchFacility as Q | undefined;
    if (sw?.at) events.push({ at: str(sw.at), kind: 'facility', title: sw.result === 'switched' ? 'Moved to another warehouse in Uniware (same code)' : 'Facility switch not possible: re-punched', detail: `${str(sw.from)} → ${str(sw.to)}${sw.why ? ` · ${str(sw.why)}` : ''}`, by: null });
    const pb = f.approval?.putback;
    if (pb) events.push({ at: str(pb.doneAt ?? s.decided_at ?? s.submitted_at), kind: 'putback', title: pb.doneAt ? 'Picked stock put back' : 'Put back of picked stock waiting', detail: text(pb.facility), by: text(pb.doneBy) });
  }
  const cancels = await AppDataSource.query<Q[]>(`SELECT * FROM ${TABLES.UNIWARE_CANCELS} WHERE upload_id = ? ORDER BY id`, [uploadId]);
  for (const c of cancels) {
    events.push({ at: iso((c.cancelled_at ?? c.requested_at) as Date)!, kind: 'cancel', title: c.cancelled_at ? `Old code cancelled in Uniware (${str(c.how ?? '')})` : `Old code to cancel in Uniware (${str(c.status)})`, detail: `${str(c.sale_order_code)}${c.new_code ? ` → ${str(c.new_code)}` : ''}${c.error ? ` · ${str(c.error).slice(0, 200)}` : ''}`, by: null });
  }
  const creates = await AppDataSource.query<Q[]>(`SELECT c.*, u.name who FROM ${TABLES.UNIWARE_CREATES} c LEFT JOIN ${TABLES.USERS} u ON u.id = c.requested_by WHERE c.upload_id = ? ORDER BY c.id`, [uploadId]);
  for (const c of creates) {
    events.push({ at: iso((c.finished_at ?? c.requested_at) as Date)!, kind: 'create', title: `Create in Uniware: ${str(c.status)}`, detail: `${str(c.sale_order_code)} @ ${str(c.facility)}${c.error ? ` · ${str(c.error).slice(0, 200)}` : ''}`, by: text(c.who) });
  }
  if (uid) {
    const logs = await AppDataSource.query<Q[]>(
      `SELECT l.action, l.field_name, l.old_value, l.new_value, l.remark, l.created_at, u.name who FROM ${TABLES.SHIPMENT_LOGS} l LEFT JOIN ${TABLES.USERS} u ON u.id = l.user_id
        WHERE l.shipment_uid = ? AND (l.action <> 'field_changed' OR l.field_name = ?) ORDER BY l.id DESC LIMIT 100`, [uid, FACILITY_PICK.LOG_FIELD]);
    for (const l of logs) {
      const field = l.field_name === FACILITY_PICK.LOG_FIELD;
      events.push({ at: iso(l.created_at as Date)!, kind: field ? 'facility' : 'history', title: field ? 'Facility changed' : str(l.action).replace(/_/g, ' '), detail: field ? `${str(l.old_value ?? '—')} → ${str(l.new_value ?? '')}${l.remark ? ` · ${str(l.remark)}` : ''}` : text(l.remark), by: text(l.who) });
    }
  }
  if (upload.csvDownloadedAt) events.push({ at: iso(upload.csvDownloadedAt)!, kind: 'handoff', title: 'Sale order CSV downloaded', detail: null, by: null });
  if (upload.uniwareUploadedAt) events.push({ at: iso(upload.uniwareUploadedAt)!, kind: 'handoff', title: 'Marked uploaded into Uniware', detail: null, by: null });
  events.sort((a, b) => b.at.localeCompare(a.at));

  // ---- may the warehouse still change here
  const pickOn = upload.channel ? await facilityPickOn(AppDataSource, upload.channel as ChannelName) : false;
  const lock = pickOn ? await facilityEditLock(upload) : null;
  const options = pickOn
    ? (await AppDataSource.getRepository(MasterFacility).find({ select: ['code', 'name'], where: { isActive: true }, order: { code: 'ASC' } })).map((f) => ({ code: f.code, name: f.name }))
    : [];

  return {
    uploadId: str(upload.id), status: upload.status, channel: upload.channel, source: upload.source, fileName: upload.fileName,
    po: po ? {
      poUid: str(po.uid), poNumber: text(po.poNumber), saleOrderCode: text(po.orderNo1), location: text(po.location), locationCode: text(po.locationCode),
      customerCode: text(po.customerCode), facility: text(po.facility), masterFacility: text(po.masterFacility), poDate: text(po.poDate), units: po.totalUnits === null ? null : Number(po.totalUnits),
      brand: text(po.brandName),
    } : null,
    lines: lines.map((l) => ({ id: str(l.id), sku: text(l.skuCode), name: text(l.skuName), channelSku: text(l.channelSkuCode), qty: l.qty === null ? null : Number(l.qty), value: l.poValue === null ? null : Number(l.poValue) })),
    uniware: uniware ?? null,
    facilityEdit: { pickOn, lock, options, canUpdateMaster: roles.some((r) => FACILITY_PICK.MASTER_ROLES.includes(r)) },
    timeline: events,
  };
};
