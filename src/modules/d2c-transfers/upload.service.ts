import { randomUUID } from 'crypto';
import path from 'path';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import {
  D2C_LIMITS, D2C_S3_UPLOAD_FOLDER, D2C_UPLOAD_CHANNEL, D2C_UPLOAD_FIELDS, D2C_UPLOAD_LABEL, D2C_UPLOAD_SAMPLE, d2cPriorityRefTag, D2cUploadFieldKey, ERROR_CODES, SHIPMENT_LOG_SOURCE,
} from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { appError } from '../../utils/AppError';
import { csvCell, csvRecords } from '../../utils/csv';
import { log } from '../../utils/logger';
import { s3UrlOfKey, writeS3File } from '../email-intake/s3-mirror.service';
import { flushChanges } from '../po-overview/po-overview.live';
import { peekReferences, todayIst } from './reference';
import { readSettings } from './settings';
import { Actor, insertTransfers } from './transfers.service';
import { loadMasters, ProposedTransfer, RawRow, validateRows, ValidationOutcome } from './validate';

/*
 * Bulk upload of internal transfers (plan 5.1; PRD: .csv only, at most 2 MB / 5,000 rows, no partial imports):
 *   GET  /template          the columns (user, 2026-12-10 / 12-16): Date, To, From, SKU, Qty, Priority, Remark, Separate, Channel
 *                           + sample rows dated today (dummy SKUs: cannot import)
 *   POST /uploads/preview   every row checked (validate.ts, upload mode), grouped into orders, with the reference IDs
 *                           the import would take now ("may change on save") and canImport
 *   POST /uploads/import    the same file again: re-checked (422 D2C_INVALID on any error), the file kept on S3
 *                           (d2c-transfers/uploads/<yyyy>/<mm>/<batchId>-<name>.csv; S3 off -> no file, a warning),
 *                           then ONE transaction inserts every transfer as a draft (source bulk_csv, one batch id)
 * Orders: same To + From + Date + Priority + Remark = one order; each Separate Yes / 1 SKU = its own order.
 * Channel (2026-12-16): as written (a transfer channel of the settings); blank = D2C_UPLOAD_CHANNEL (McaffeineB2C), or
 * the warehouse channel that has the To location. PO number: always generated (a PO
 * Number column is not read): <location PO prefix>|<DDMonYYYY>|<NN>|<first 2 letters / digits of Priority> (NN = that
 * location's serial of the day, shared with the Open Sale mail; never an existing PO number).
 * Old files (Location, PO Date, Dispatch Location, SKU Code, Group, Type, PO Expiry Date ...) still read.
 * Uniware Channel: read when present (only a route with 2+ Uniware channels needs it), not in the template.
 * Ignored columns: Sr No, Channel SKU Code, GMV, PO Value (the tool computes them); SKU Name only warns.
 */

export interface UploadFile { originalname: string; buffer: Buffer }

/** "Sr/ No", "sr. no", "SR NO" -> "srno". */
const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '');
const FIELDS = Object.entries(D2C_UPLOAD_FIELDS) as [D2cUploadFieldKey, (typeof D2C_UPLOAD_FIELDS)[D2cUploadFieldKey]][];
const FIELD_BY_ALIAS = new Map<string, D2cUploadFieldKey>(FIELDS.flatMap(([k, f]) => f.aliases.map((a) => [a, k] as [string, D2cUploadFieldKey])));
const TEMPLATE_FIELDS = FIELDS.filter(([, f]) => f.template);

/** DD-MM-YYYY of a YYYY-MM-DD day. */
const dmy = (day: string) => day.split('-').reverse().join('-');

/** The template: the header + sample rows dated `today` (dummy SKUs). */
export const templateCsv = (today: string = todayIst()): string =>
  [TEMPLATE_FIELDS.map(([, f]) => f.label), ...D2C_UPLOAD_SAMPLE.map((r) => [dmy(today), ...r])].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

/** The file's rows as RawRow (row = line in the file, header = 1). Refuses a non-CSV, an empty / too big file, missing columns. */
export const parseUpload = (file: UploadFile | undefined): RawRow[] => {
  if (!file) throw appError(ERROR_CODES.D2C_UPLOAD_FILE, `send the .csv file in the "file" field`);
  if (path.extname(file.originalname || '').toLowerCase() !== '.csv') throw appError(ERROR_CODES.D2C_UPLOAD_FILE, `${file.originalname || 'the file'} is not a .csv file`);
  if (file.buffer.length > D2C_LIMITS.UPLOAD_MAX_BYTES) throw appError(ERROR_CODES.D2C_UPLOAD_FILE, `the file is over ${D2C_LIMITS.UPLOAD_MAX_BYTES / 1024 / 1024} MB`);
  const { header, records } = csvRecords(file.buffer.toString('utf8'));
  const columns = new Map<D2cUploadFieldKey, string>();
  for (const h of header) {
    const f = FIELD_BY_ALIAS.get(norm(h));
    if (f && !columns.has(f)) columns.set(f, h);
  }
  const missing = FIELDS.filter(([k, f]) => f.required && !columns.has(k)).map(([, f]) => f.label);
  if (missing.length) throw appError(ERROR_CODES.D2C_UPLOAD_FILE, `missing column(s): ${missing.join(', ')} (download the template)`);
  if (!records.length) throw appError(ERROR_CODES.D2C_UPLOAD_FILE, 'the file has no rows');
  if (records.length > D2C_LIMITS.UPLOAD_MAX_ROWS) throw appError(ERROR_CODES.D2C_UPLOAD_FILE, `${records.length} rows: at most ${D2C_LIMITS.UPLOAD_MAX_ROWS} per file`);
  const cell = (r: Record<string, string>, f: D2cUploadFieldKey) => {
    const h = columns.get(f);
    return h === undefined ? '' : (r[h] ?? '');
  };
  return records.map((r, i) => ({
    row: i + 2,
    channel: cell(r, 'channel').trim() || D2C_UPLOAD_CHANNEL, channelBlank: !cell(r, 'channel').trim(), location: cell(r, 'location'), poDate: cell(r, 'poDate'), sender: cell(r, 'sender'),
    priority: cell(r, 'priority'), group: cell(r, 'group'), poNumber: '', type: cell(r, 'type'), expiry: cell(r, 'expiry'),
    skuCode: cell(r, 'skuCode'), skuName: cell(r, 'skuName'), qty: cell(r, 'qty'), uniwareChannel: cell(r, 'uniwareChannel'),
    remarks: cell(r, 'remarks'), separate: cell(r, 'separate'),
  }));
};

/** Uploaded transfers without a PO Number get the priority-tagged reference (2026-12-10). */
const tagged = (ts: ProposedTransfer[]): ProposedTransfer[] =>
  ts.map((t) => ({ ...t, refTag: t.poNumber ? null : d2cPriorityRefTag(t.priority), refByPriority: !t.poNumber }));

/** An issue with the upload's column name for the field. */
const labelled = <T extends { field: string }>(e: T) => ({ ...e, label: D2C_UPLOAD_LABEL[e.field] ?? e.field });

const check = async (rows: RawRow[]): Promise<{ outcome: ValidationOutcome; today: string }> => {
  const today = todayIst();
  const settings = await readSettings();
  const masters = await loadMasters(rows.map((r) => r.skuCode), settings, today, undefined, rows.map((r) => r.poNumber ?? ''));
  return { outcome: validateRows(rows, masters, { upload: true }), today };
};

/** POST /d2c-transfers/uploads/preview */
export const previewUpload = async (file: UploadFile | undefined) => {
  const rows = parseUpload(file);
  const { outcome, today } = await check(rows);
  const settings = await readSettings();
  const ok = tagged(outcome.transfers.filter((t) => t.valid));
  const refs = await peekReferences(ok.map((t) => ({ prefix: t.prefix as string, poDate: t.poDate as string, type: t.type as string, fixed: t.poNumber, tag: t.refTag })), settings, today);
  const refOf = new Map(ok.map((t, i) => [t.key, refs[i]]));
  return {
    fileName: file?.originalname ?? null,
    rowCount: rows.length,
    canImport: outcome.canImport,
    errorCount: outcome.errorCount,
    warningCount: outcome.warningCount,
    rows: outcome.rows.map((r) => ({ ...r, errors: r.errors.map(labelled), warnings: r.warnings.map(labelled) })),
    transfers: tagged(outcome.transfers).map((t) => ({ ...t, referencePreview: refOf.get(t.key) ?? null })),
  };
};

/** S3 key of an uploaded file: d2c-transfers/uploads/<yyyy>/<mm>/<batchId>-<name>.csv */
export const uploadKey = (batchId: string, name: string, now = new Date()): string => {
  const safe = (path.basename(name || 'upload.csv').replace(/[^A-Za-z0-9._-]+/g, '_').slice(-120)) || 'upload.csv';
  return `${D2C_S3_UPLOAD_FOLDER}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${batchId}-${safe}`;
};

/** POST /d2c-transfers/uploads/import: all or nothing. */
export const importUpload = async (file: UploadFile | undefined, by: Actor) => {
  const rows = parseUpload(file);
  const { outcome, today } = await check(rows);
  if (!outcome.canImport) {
    throw appError(ERROR_CODES.D2C_INVALID, outcome.errorCount).withDetails(
      outcome.rows.flatMap((r) => r.errors.map((e) => labelled({ row: r.row, field: e.field, message: e.message }))),
    );
  }
  const batchId = randomUUID();
  const notices: string[] = [];
  let fileUrl: string | null = null;
  if (env.s3.enabled) {
    fileUrl = s3UrlOfKey(uploadKey(batchId, (file as UploadFile).originalname));
    await writeS3File(fileUrl, (file as UploadFile).buffer);
  } else {
    notices.push('S3 is off on this server: the uploaded file was not kept');
    log.warn(LOG_SOURCE.APP, '[d2c] upload imported without keeping the file (S3 off)', { batchId });
  }
  const created = await AppDataSource.transaction((m) =>
    insertTransfers(m, tagged(outcome.transfers), { source: SHIPMENT_LOG_SOURCE.BULK_CSV, batchId, userId: by.id, fileUrl, today }));
  void flushChanges();
  return {
    batchId,
    fileUrl,
    notices,
    transfers: created,
    warnings: outcome.rows.flatMap((r) => r.warnings.map((w) => labelled({ row: r.row, ...w }))),
  };
};
