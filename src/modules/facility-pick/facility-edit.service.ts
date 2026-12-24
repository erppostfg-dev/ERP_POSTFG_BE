import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import {
  ChannelName, ERROR_CODES, FACILITY_PICK, FACILITY_SOURCE, LOG_SOURCE, MASTER_LOG_TYPE, REVIEW_SUBMISSION_STATUS, SHIPMENT_LOG_ACTION,
  SHIPMENT_LOG_SOURCE, SO_CANCEL_STATUS, UNIWARE_CREATE_STATUS, UPLOAD_STATUS,
} from '../../constants';
import {
  DetailsChannel, MasterFacility, MasterPurchaseOrder, PoFacilityException, PoReviewSubmission, PoUpload, ShipmentLog, UniwareCancel, UniwareCreate,
} from '../../entities';
import { appError } from '../../utils/AppError';
import { csvCell, parseCsv } from '../../utils/csv';
import { log } from '../../utils/logger';
import { readS3Text, siblingS3Url, writeS3Text } from '../email-intake/s3-mirror.service';
import { afterEdit, editRowIn } from '../masters/master-edit.service';
import { flushChanges } from '../po-overview/po-overview.live';
import { bumpReview } from '../po-review/po-review.live';
import { facilityPickOn } from './facility-pick.settings';

/*
 * Edit facility in Processed (2026-12-24, PRD facility selection): while the sale order CSV was never downloaded, never
 * marked uploaded, never sent to Uniware and no request is open on the PO, the warehouse of a saved PO may change:
 * master_purchase_orders.facility / facilityId, a new CSV next to the old one (same sale order code, Facility Code
 * column changed; the old file is kept), a History line, a po_facility_exceptions row. After that = 'Re-punch for
 * wrong facility'. Only for channels with the 'Pick the facility on each PO' switch on.
 */

export interface FacilityEditBody { facilityCode: string; reason: string; note?: string | null; updateMaster?: boolean }
type Actor = { id: number; email: string; roles: string[] };

/** Why the facility of this processed PO can no longer change here (null = it can). */
export const facilityEditLock = async (upload: PoUpload): Promise<string | null> => {
  if (upload.status !== UPLOAD_STATUS.COMPLETED || !upload.poUid || !upload.uniwareCsvUrl) return 'it has no sale order yet';
  if (upload.source === 'bulk') return 'bulk orders pick their warehouse in the Bulk Orders panel';
  if (upload.csvDownloadedAt) return 'its sale order CSV was already downloaded (re-punch it for the wrong facility)';
  if (upload.uniwareUploadedAt) return 'it is already marked uploaded into Uniware (re-punch it for the wrong facility)';
  const [created, pending, cancels] = await Promise.all([
    AppDataSource.getRepository(UniwareCreate).count({ where: { uploadId: upload.id, status: In([UNIWARE_CREATE_STATUS.QUEUED, UNIWARE_CREATE_STATUS.CREATING, UNIWARE_CREATE_STATUS.CREATED, UNIWARE_CREATE_STATUS.EXISTS]) } }),
    AppDataSource.getRepository(PoReviewSubmission).count({ where: { uploadId: upload.id, status: REVIEW_SUBMISSION_STATUS.PENDING } }),
    AppDataSource.getRepository(UniwareCancel).count({ where: { uploadId: upload.id, status: In([SO_CANCEL_STATUS.QUEUED, SO_CANCEL_STATUS.CANCELLING, SO_CANCEL_STATUS.BY_HAND]) } }),
  ]);
  if (created) return 'it was sent to Uniware (re-punch it for the wrong facility)';
  if (pending) return 'a request on this PO is waiting for approval';
  if (cancels) return 'its old sale order is still being cancelled';
  return null;
};

/** The CSV with every row's Facility Code set to `code`. */
const withFacility = (csv: string, code: string): string => {
  const [head, ...rows] = parseCsv(csv);
  const col = head.findIndex((h) => h.trim() === FACILITY_PICK.CSV_COLUMN);
  if (col < 0) throw appError(ERROR_CODES.FACILITY_EDIT_LOCKED, 'its CSV has no Facility Code column');
  return [head, ...rows.map((r) => r.map((c, i) => (i === col ? code : c)))].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
};

export const editProcessedFacility = async (uploadId: string, body: FacilityEditBody, by: Actor) => {
  const upload = await AppDataSource.getRepository(PoUpload).findOneBy({ id: uploadId });
  if (!upload) throw appError(ERROR_CODES.UPLOAD_NOT_FOUND, uploadId);
  const lock = await facilityEditLock(upload);
  if (lock) throw appError(ERROR_CODES.FACILITY_EDIT_LOCKED, lock);
  const po = await AppDataSource.getRepository(MasterPurchaseOrder).findOneBy({ uid: upload.poUid! });
  if (!po) throw appError(ERROR_CODES.FACILITY_EDIT_LOCKED, 'its saved PO is missing');
  const channel = upload.channel as ChannelName | null;
  if (!channel || !(await facilityPickOn(AppDataSource, channel))) throw appError(ERROR_CODES.FACILITY_EDIT_LOCKED, `the channel's 'Pick the facility on each PO' switch is off`);
  const to = await AppDataSource.getRepository(MasterFacility).findOneBy({ code: body.facilityCode });
  if (!to || !to.isActive) throw appError(ERROR_CODES.FACILITY_NOT_ACTIVE, body.facilityCode);
  if (to.code === po.facility) throw appError(ERROR_CODES.FACILITY_SAME, to.code);
  if (!FACILITY_PICK.REASONS[body.reason]) throw appError(ERROR_CODES.FACILITY_REASON_REQUIRED);
  const note = body.note?.trim() || null;
  if (body.reason === 'other' && !note) throw appError(ERROR_CODES.FACILITY_REASON_REQUIRED);
  if (body.updateMaster && !by.roles.some((r) => FACILITY_PICK.MASTER_ROLES.includes(r))) throw appError(ERROR_CODES.FACILITY_MASTER_NOT_ALLOWED);
  const location = po.locationId ? await AppDataSource.getRepository(DetailsChannel).findOneBy({ id: String(po.locationId) }) : null;
  if (body.updateMaster && !location) throw appError(ERROR_CODES.FACILITY_MASTER_NOT_ALLOWED);

  const oldCsv = await readS3Text(upload.uniwareCsvUrl!);
  if (oldCsv === undefined) throw appError(ERROR_CODES.FACILITY_EDIT_LOCKED, 'its sale order CSV could not be read');
  const n = (await AppDataSource.getRepository(PoFacilityException).count({ where: { uploadId, source: FACILITY_SOURCE.PROCESSED } })) + 1;
  const base = (upload.uniwareCsvUrl!.split('/').pop() ?? '').replace(/_facility\d+(?=\.csv$)/i, '');
  const csvUrl = siblingS3Url(upload.uniwareCsvUrl!, FACILITY_PICK.CSV_NAME(base, n));
  const from = po.facility;
  const reasonLabel = FACILITY_PICK.REASONS[body.reason];
  const edits: { changed: string[]; channels: string[] | null }[] = [];

  await AppDataSource.transaction(async (m) => {
    // the PO row again, locked: a second person's change waits and then sees the new facility
    const locked = await m.getRepository(MasterPurchaseOrder).findOne({ where: { uid: po.uid }, lock: { mode: 'pessimistic_write' } });
    if (!locked || locked.facility !== from) throw appError(ERROR_CODES.FACILITY_EDIT_LOCKED, 'someone changed it just now (reload)');
    await m.getRepository(MasterPurchaseOrder).update({ uid: po.uid }, { facility: to.code, facilityId: to.id });
    await m.getRepository(ShipmentLog).insert({
      shipmentUid: String(po.uid), userId: by.id, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: SHIPMENT_LOG_SOURCE.SCREEN,
      fieldName: FACILITY_PICK.LOG_FIELD, oldValue: from, newValue: to.code, remark: FACILITY_PICK.LOG_REMARK(reasonLabel, note),
    });
    let masterUpdated = false;
    if (body.updateMaster && location) {
      edits.push(await editRowIn(m, MASTER_LOG_TYPE.LOCATION, location.id, {
        changes: { facilityCode: to.code }, original: { facilityCode: location.facilityCode }, remark: FACILITY_PICK.MASTER_REMARK(upload.channel ?? '', po.poNumber ?? '', uploadId),
      }, by));
      masterUpdated = true;
    }
    await m.getRepository(PoFacilityException).insert({
      uploadId, poUid: String(po.uid), channel: upload.channel ?? '', poNumber: po.poNumber ?? upload.poNumber ?? '',
      locationId: location ? Number(location.id) : null, locationCode: location?.channelLocationCode ?? null, masterFacility: location?.facilityCode ?? null,
      fromFacility: from, toFacility: to.code, reason: body.reason, note, updateMaster: !!body.updateMaster, masterUpdated,
      source: FACILITY_SOURCE.PROCESSED, createdBy: by.id, createdByEmail: by.email,
    });
    await writeS3Text(csvUrl, withFacility(oldCsv, to.code));
    await m.getRepository(PoUpload).update({ id: uploadId }, { uniwareCsvUrl: csvUrl });
  });
  for (const e of edits) afterEdit(e);
  log.info(LOG_SOURCE.APP, `[facility-pick] ${uploadId} ${po.poNumber}: ${from} -> ${to.code} by ${by.email} (${body.reason}), CSV ${csvUrl}`);
  bumpReview();
  void flushChanges();
  return { uploadId, from, to: to.code, csvUrl, masterUpdated: !!body.updateMaster };
};
