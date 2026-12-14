import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import {
  D2C_INVOICE_DOCS, D2C_PACKAGE_STATUS, D2C_REQUEST_STATE, D2C_STAGE, ERROR_CODES, SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, TABLES,
} from '../../constants';
import { appError } from '../../utils/AppError';
import { AUTO_NEVER, currentAutoInwardMode, facilityAllowed } from './auto-inward';
import { isSameCity } from './inward-po.service';
import { readSettings } from './settings';
import { routeVendorSql } from './setup-check';
import { testScopeSql } from './test-mode';
import { attachFacilities, currentAttachMode, readDocsRecord } from './uniware-docs/attach.service';

/*
 * GET /d2c-transfers/auto-report?days=30 (user, 2026-12-10: "what invoices have the PDF, what are missing, what auto
 * mode made and missed, everything"). Read only, two lists of the last `days` days (by the invoice row's first sight):
 *   pdfs   every inward PO made (created) -> PDF on it (when, by the tool) or why not yet (no invoice number, before
 *          SINCE, warehouse not listed, backing off / gave up with Uniware's reason, dry run, waiting for the next run).
 *   auto   every same-city package with a picklist (or further) -> inward PO made by the tool, made by hand, or missed
 *          and why (no picklist yet, earlier package re-picked, request failed, before SINCE, warehouse not listed,
 *          dry run, waiting for the next sync), or blocked by setup (route vendor code missing, 2026-12-14).
 */

const R = D2C_REQUEST_STATE;
const MAX_DAYS = 90;
const MAX_ROWS = 500;

export const daysOf = (raw: unknown): number => {
  if (raw === undefined || raw === '') return 30;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_DAYS) {
    throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'days', code: ERROR_CODES.FIELD_NOT_ONE_OF, message: `days must be a whole number from 1 to ${MAX_DAYS}` }]);
  }
  return n;
};

export type PdfStatus = 'attached' | 'missing';
export interface PdfRow {
  invoiceId: string; uid: string; transferCode: string; invoiceNo: string | null; packageCode: string; inwardPoCode: string; receiving: string | null;
  inwardPoAt: string | null; autoMade: boolean; status: PdfStatus; attachedAt: string | null; attachedNote: string | null; why: string | null;
  /** Made by hand in Uniware (found / typed, then linked): the timer never puts its PDF on (2026-12-11). */
  byHand: boolean;
  /** Put PDF now may be pressed (missing, invoice number known, package not cancelled). */
  canPut: boolean;
}

export type AutoStatus = 'auto' | 'hand' | 'missed' | 'waiting' | 'blocked';
export interface AutoRow {
  invoiceId: string; uid: string; transferCode: string; packageCode: string; packageStatus: string | null; sender: string | null; receiving: string | null;
  invoiceNo: string | null; units: number; seenAt: string | null; inwardPoCode: string | null; inwardPoState: string | null; status: AutoStatus; why: string | null;
}

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

/** Why an inward PO has no PDF yet (pure, tested). */
export const pdfWhy = (r: {
  invoiceNo: string | null; packageStatus: string | null; requestedAt: string | null; receiving: string | null; byHand?: boolean;
  tryInfo?: { tries: number; nextAt: string | null; error: string | null }; mode: { live: boolean; reason: string | null }; since: string | null; facilities: string[];
}): string => {
  if (r.packageStatus === D2C_PACKAGE_STATUS.CANCELLED) return 'package cancelled: no PDF (cancel the inward PO in Uniware)';
  if (!r.invoiceNo) return 'no invoice number from Uniware yet';
  if (r.byHand) return 'inward PO made by hand in Uniware: not put on automatically (press Put PDF now)';
  if (r.since && r.requestedAt && r.requestedAt < new Date(r.since).toISOString()) return 'inward PO made before invoice PDFs were switched on: press Put PDF now if needed';
  if (r.mode.live && !facilityAllowed(r.receiving, r.facilities)) return `receiving warehouse ${r.receiving ?? '-'} is not switched on for invoice PDFs`;
  if (r.tryInfo && r.tryInfo.tries >= D2C_INVOICE_DOCS.MAX_TRIES) return `gave up after ${r.tryInfo.tries} tries: ${r.tryInfo.error ?? '-'} (put it on by hand in Uniware)`;
  if (r.tryInfo) return `failed ${r.tryInfo.tries} time(s): ${r.tryInfo.error ?? '-'}; next try ${r.tryInfo.nextAt ?? 'soon'}`;
  if (!r.mode.live) return `not uploading on this server (${r.mode.reason ?? 'dry run'})`;
  return 'waiting for the next run (every 30 min)';
};

/** Why a same-city package has no automatic inward PO (pure, tested). */
export const autoWhy = (r: {
  packageStatus: string | null; inwardPoState: string | null; inwardPoError: string | null; held: string | null; soRequestedAt: string | null;
  seenAt: string | null; receiving: string | null; mode: { live: boolean; reason: string | null }; since: string | null; facilities: string[];
  /** The route has no vendor code (2026-12-14): the sync does not try it until Masters is fixed. */
  vendorMissing?: boolean; sender?: string | null;
}): { status: 'missed' | 'waiting' | 'blocked'; why: string } => {
  if (!D2C_PACKAGE_STATUS.PICKLIST.includes((r.packageStatus ?? '').toUpperCase())) return { status: 'waiting', why: 'no picklist yet in Uniware' };
  if (r.inwardPoState === R.FAILED) return { status: 'missed', why: `Uniware refused it: ${r.inwardPoError ?? '-'} (press Create inward PO to try again)` };
  if (r.held) return { status: 'missed', why: `earlier package ${r.held} was cancelled with an inward PO: cancel that PO in Uniware, then press Create` };
  if (r.vendorMissing) {
    return { status: 'blocked', why: `vendor code missing on route ${r.sender ?? '-'} -> ${r.receiving ?? '-'}: fill it in Masters > Transfer routes (then it is made at the next sync)` };
  }
  const since = r.since ? new Date(r.since).toISOString() : null;
  if (since && ((r.seenAt && r.seenAt < since) || (r.soRequestedAt && r.soRequestedAt < since))) return { status: 'missed', why: 'from before the automatic inward PO was switched on: press Create inward PO' };
  if (!r.mode.live) return { status: 'missed', why: `not creating on this server (${r.mode.reason ?? 'dry run'}): press Create inward PO` };
  if (!facilityAllowed(r.receiving, r.facilities)) return { status: 'missed', why: `receiving warehouse ${r.receiving ?? '-'} is not switched on for the automatic inward PO: press Create` };
  return { status: 'waiting', why: 'waiting for the next sync' };
};

export const autoReport = async (rawDays: unknown) => {
  const days = daysOf(rawDays);
  const from = new Date(Date.now() - days * 86_400_000);
  const settings = await readSettings();
  const scope = testScopeSql(settings);
  const attachMode = currentAttachMode();
  const autoMode = currentAutoInwardMode(settings);
  const docs = await readDocsRecord();
  const L = TABLES.SHIPMENT_LOGS;

  // -- PDFs: every inward PO made
  const pdfRows = await AppDataSource.query<Record<string, unknown>[]>(
    `SELECT i.id, i.po_uid uid, p.transferCode, COALESCE(i.invoice_display_code, i.invoice_code) invoice_no, i.shipping_package_code, i.inward_po_code,
            i.receiving_facility_code receiving, i.inward_po_requested_at, i.package_status,
            (SELECT MAX(m.created_at) FROM ${L} m WHERE m.shipment_uid = i.po_uid AND m.action = ? AND m.field_name = ? AND m.new_value = i.inward_po_code) attached_at,
            (SELECT m.remark FROM ${L} m WHERE m.shipment_uid = i.po_uid AND m.action = ? AND m.field_name = ? AND m.new_value = i.inward_po_code ORDER BY m.id DESC LIMIT 1) attached_note,
            EXISTS (SELECT 1 FROM ${L} a WHERE a.shipment_uid = i.po_uid AND a.action = ? AND a.new_value = i.inward_po_code AND a.source = ?) auto_made
       FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
      WHERE p.transferCode IS NOT NULL AND i.inward_po_state = ? AND i.inward_po_code IS NOT NULL AND i.created_at >= ?${scope.sql}
      ORDER BY i.inward_po_requested_at DESC, i.id DESC LIMIT ?`,
    [SHIPMENT_LOG_ACTION.FIELD_CHANGED, D2C_INVOICE_DOCS.MARKER_FIELD, SHIPMENT_LOG_ACTION.FIELD_CHANGED, D2C_INVOICE_DOCS.MARKER_FIELD,
      SHIPMENT_LOG_ACTION.INWARD_PO_REQUESTED, SHIPMENT_LOG_SOURCE.SYSTEM, R.CREATED, from, ...scope.args, MAX_ROWS],
  );
  const facilities = attachFacilities();
  const pdfs: PdfRow[] = pdfRows.map((r) => {
    const attachedAt = iso(r.attached_at);
    const invoiceNo = (r.invoice_no as string | null) ?? null;
    const byHand = !r.inward_po_requested_at;
    const missingPdf = !attachedAt;
    return {
      invoiceId: String(r.id), uid: String(r.uid), transferCode: String(r.transferCode), invoiceNo, packageCode: String(r.shipping_package_code),
      inwardPoCode: String(r.inward_po_code), receiving: (r.receiving as string | null) ?? null, inwardPoAt: iso(r.inward_po_requested_at), autoMade: !!Number(r.auto_made),
      status: attachedAt ? 'attached' : 'missing', attachedAt, attachedNote: (r.attached_note as string | null) ?? null, byHand,
      canPut: missingPdf && !!invoiceNo && r.package_status !== D2C_PACKAGE_STATUS.CANCELLED,
      why: attachedAt ? null : pdfWhy({
        invoiceNo, packageStatus: (r.package_status as string | null) ?? null, requestedAt: iso(r.inward_po_requested_at), receiving: (r.receiving as string | null) ?? null, byHand,
        tryInfo: docs.byInvoice[String(r.id)], mode: attachMode, since: env.d2c.invoiceAttach.since, facilities,
      }),
    };
  });

  // -- auto inward PO: every same-city package (not cancelled) of a transfer with an SO
  const autoRows = await AppDataSource.query<Record<string, unknown>[]>(
    `SELECT i.id, i.po_uid uid, p.transferCode, i.shipping_package_code, i.package_status, p.facility sender, rf.code receiving, i.units, i.created_at seen_at,
            COALESCE(i.invoice_display_code, i.invoice_code) invoice_no,
            i.inward_po_code, i.inward_po_state, i.inward_po_error, p.soRequestedAt, sf.pickup_location scity, rf.pickup_location rcity, ${routeVendorSql} vendor,
            (SELECT a.source FROM ${L} a WHERE a.shipment_uid = i.po_uid AND a.action = ? AND a.new_value = i.inward_po_code ORDER BY a.id LIMIT 1) made_by,
            (SELECT o.shipping_package_code FROM ${TABLES.PO_INVOICES} o WHERE o.po_uid = i.po_uid AND o.id <> i.id AND o.package_status = ?
                AND o.inward_po_state IN (?, ?, ?) LIMIT 1) held
       FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
       LEFT JOIN ${TABLES.DETAILS_CHANNELS} d ON d.id = p.locationId
       LEFT JOIN ${TABLES.MASTER_FACILITIES} rf ON rf.id = d.transfer_facility_id
       LEFT JOIN ${TABLES.MASTER_FACILITIES} sf ON sf.id = p.facilityId
      WHERE p.transferCode IS NOT NULL AND p.soState = ? AND p.transferStage <> ? AND COALESCE(i.package_status, '') <> ? AND i.created_at >= ?
        AND UPPER(TRIM(COALESCE(p.uniwareStatus, ''))) <> ? AND COALESCE(i.package_status, '') NOT IN (?)
        AND LOWER(TRIM(COALESCE(sf.pickup_location, ''))) <> '' AND LOWER(TRIM(sf.pickup_location)) = LOWER(TRIM(COALESCE(rf.pickup_location, '')))${scope.sql}
      ORDER BY i.created_at DESC, i.id DESC LIMIT ?`,
    [SHIPMENT_LOG_ACTION.INWARD_PO_REQUESTED, D2C_PACKAGE_STATUS.CANCELLED, R.CREATED, R.REQUESTED, R.UNKNOWN,
      R.CREATED, D2C_STAGE.CANCELLED, D2C_PACKAGE_STATUS.CANCELLED, from, D2C_PACKAGE_STATUS.CANCELLED, AUTO_NEVER, ...scope.args, MAX_ROWS],
  );
  const auto: AutoRow[] = autoRows.filter((r) => isSameCity(r.scity as string | null, r.rcity as string | null)).map((r) => {
    const state = (r.inward_po_state as string | null) ?? null;
    const made = state === R.CREATED || state === R.REQUESTED || state === R.UNKNOWN;
    const base = {
      invoiceId: String(r.id), uid: String(r.uid), transferCode: String(r.transferCode), packageCode: String(r.shipping_package_code),
      packageStatus: (r.package_status as string | null) ?? null, sender: (r.sender as string | null) ?? null, receiving: (r.receiving as string | null) ?? null,
      invoiceNo: (r.invoice_no as string | null) ?? null,
      units: Number(r.units ?? 0), seenAt: iso(r.seen_at), inwardPoCode: (r.inward_po_code as string | null) ?? null, inwardPoState: state,
    };
    if (made) {
      const byTool = r.made_by === SHIPMENT_LOG_SOURCE.SYSTEM;
      return { ...base, status: byTool ? 'auto' : 'hand', why: state === R.CREATED ? null : `request ${state}: the sync checks it` };
    }
    const w = autoWhy({
      packageStatus: base.packageStatus, inwardPoState: state, inwardPoError: (r.inward_po_error as string | null) ?? null, held: (r.held as string | null) ?? null,
      soRequestedAt: iso(r.soRequestedAt), seenAt: base.seenAt, receiving: base.receiving, mode: autoMode, since: env.d2c.autoInward.since, facilities: env.d2c.autoInward.facilities,
      vendorMissing: !r.vendor, sender: base.sender,
    });
    return { ...base, status: w.status, why: w.why };
  });

  const count = <T extends { status: string }>(rows: T[]) => rows.reduce<Record<string, number>>((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});
  return {
    days,
    capped: pdfRows.length >= MAX_ROWS || autoRows.length >= MAX_ROWS,
    pdfMode: { live: attachMode.live, reason: attachMode.reason },
    autoMode: { live: autoMode.live, reason: autoMode.reason },
    pdfCounts: count(pdfs),
    autoCounts: count(auto),
    pdfs,
    auto,
  };
};
