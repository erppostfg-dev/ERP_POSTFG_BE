import { randomUUID } from 'crypto';
import { AppDataSource } from '../../config/data-source';
import { D2C_REQUEST_STATE, ERROR_CODES, PARTIAL_PICKLISTS as P, PARTIAL_PICKLIST_STATUS as S, PO_ACTIVE_STATUS, SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, TABLES } from '../../constants';
import { CACHE_NS } from '../../constants/cache';
import { MasterPurchaseOrder, ShipmentLog, User } from '../../entities';
import { appError } from '../../utils/AppError';
import { forgetCache } from '../cache/cache.service';
import { accessFor, canEditShipment, PoOverviewAccess } from '../po-overview/po-overview.access';
import { editableFields } from '../po-overview/po-overview.edit';
import { flushChanges } from '../po-overview/po-overview.live';
import { cellText, PicklistRow, planRows, poKey } from './partial-picklists.rules';

/*
 * Partial picklists upload (constants/partial-picklists.ts). Same rights as typing the Pick List No in PO Overview: the
 * column must be the person's to edit, and warehouse people reach only their own warehouses. One read for the whole file.
 */
export interface PicklistCheck { fileName: string; counts: { rows: number; change: number; same: number; errors: number; unmarked: number }; rows: PicklistRow[] }

/** The saved POs of these numbers, with whether this person may edit each (one query). */
export const readPos = async (numbers: string[], a: PoOverviewAccess) => {
  if (!numbers.length) return [];
  const rows = await AppDataSource.query<{ uid: string | number; poNumber: string; channel: string | null; facility: string | null; facilityId: number | null; pickListNo: string | null; statusActive: string | null; pepimsUid: number | null }[]>(
    `SELECT m.uid, m.poNumber, m.channel, m.facility, m.facilityId, m.pickListNo, m.statusActive, l.pepims_uid pepimsUid
       FROM ${TABLES.MASTER_PURCHASE_ORDERS} m LEFT JOIN ${TABLES.PEPIMS_SYNC_LINKS} l ON l.po_uid = m.uid
      WHERE m.poNumber IN (?) AND (m.transferCode IS NULL OR m.soState = ?)`,
    [numbers, D2C_REQUEST_STATE.CREATED],
  );
  return rows.map((r) => ({
    uid: String(r.uid), poNumber: r.poNumber, pepimsUid: r.pepimsUid === null ? null : String(r.pepimsUid), active: r.statusActive !== PO_ACTIVE_STATUS.INACTIVE,
    channel: r.channel, facility: r.facility, pickListNo: r.pickListNo || null, editable: canEditShipment(a, r.facilityId === null ? null : Number(r.facilityId)),
  }));
};

export const checkPartialPicklists = async (body: Record<string, unknown>, user: User, roles: string[]): Promise<PicklistCheck> => {
  const a = await accessFor(user, roles);
  if (!editableFields(a).has(P.FIELD)) throw appError(ERROR_CODES.FIELDS_NOT_EDITABLE, 'Pick List No');
  const input = (Array.isArray(body.rows) ? body.rows : []).filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .filter((r) => cellText(r.poNumber) || cellText(r.pickListNo) || cellText(r.uid));
  if (!input.length) throw appError(ERROR_CODES.PARTIAL_PICKLISTS_EMPTY);
  if (input.length > P.MAX_ROWS) throw appError(ERROR_CODES.PARTIAL_PICKLISTS_TOO_MANY, input.length, P.MAX_ROWS);

  const rows = planRows(input, await readPos([...new Set(input.map((r) => poKey(cellText(r.poNumber))).filter(Boolean))], a));
  const n = (s: string) => rows.filter((r) => r.status === s).length;
  return {
    fileName: typeof body.fileName === 'string' ? body.fileName.trim().slice(0, P.FILE_NAME_MAX) : '',
    counts: { rows: rows.length, change: n(S.CHANGE), same: n(S.SAME), errors: n(S.ERROR), unmarked: rows.filter((r) => r.status !== S.ERROR && !r.marked).length },
    rows,
  };
};

/** Saves the good rows; the answer is the same list, with what could not be saved. Uploading the file again changes nothing. */
export const applyPartialPicklists = async (body: Record<string, unknown>, user: User, roles: string[]): Promise<PicklistCheck & { saved: number }> => {
  const plan = await checkPartialPicklists(body, user, roles);
  // what the person saw as the old value on the check: { uid: value | null }
  const seen = (body.seen && typeof body.seen === 'object' ? body.seen : {}) as Record<string, unknown>;
  const todo = plan.rows.filter((r) => r.status === S.CHANGE);
  let saved = 0;
  if (todo.length) {
    const batchId = randomUUID();
    await AppDataSource.transaction(async (m) => {
      const uids = todo.map((r) => r.uid!);
      const now = await m.query<{ uid: string | number; pickListNo: string | null }[]>(
        `SELECT uid, pickListNo FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE uid IN (?) ORDER BY uid FOR UPDATE`, [uids],
      );
      const stored = new Map(now.map((r) => [String(r.uid), r.pickListNo || null]));
      const good: PicklistRow[] = [];
      for (const r of todo) {
        const cur = stored.get(r.uid!) ?? null;
        const old = r.uid! in seen ? ((seen[r.uid!] as string | null) || null) : r.from;
        if (cur !== old) {
          Object.assign(r, { status: S.ERROR, from: cur, error: 'Someone changed this Pick List No meanwhile: check it and upload again' });
        } else good.push(r);
      }
      const updatedAt = new Date();
      for (const r of good) await m.getRepository(MasterPurchaseOrder).update(r.uid!, { pickListNo: r.to, updatedAt });
      if (good.length) {
        await m.getRepository(ShipmentLog).insert(good.map((r) => ({
          shipmentUid: r.uid!, userId: user.id, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: SHIPMENT_LOG_SOURCE.BULK_CSV,
          fieldName: P.FIELD, oldValue: r.from, newValue: r.to, remark: P.REMARK(plan.fileName), batchId,
        })));
      }
      saved = good.length;
    });
    await forgetCache(CACHE_NS.PO_OVERVIEW_COUNTS);
    void flushChanges();
  }
  plan.counts.errors = plan.rows.filter((r) => r.status === S.ERROR).length;
  plan.counts.change = saved;
  return { ...plan, saved };
};
