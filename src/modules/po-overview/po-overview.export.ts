import { once } from 'events';
import { Response } from 'express';
import ExcelJS from 'exceljs';
import { ERROR_CODES, PO_OVERVIEW_EXPORT } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { PoOverviewAccess } from './po-overview.access';
import { countLines, countShipments, findLineChunk, findShipmentChunk, PoOverviewFilters } from './po-overview.queries';
import { lineItemsFor, shipmentItemsFor } from './po-overview.service';

/*
 * PO Overview download (2026-12-07, PO_OVERVIEW_EXPORT): every row of the filtered list, as the person sees it (same
 * filters, same items, hidden column groups left out), written while it is read: BATCH rows by key, PAUSE_MS between
 * batches, CSV text or Excel rows sent as they come, so neither the DB nor the server's memory feels a big download.
 * One download per person and MAX_RUNNING at once on this server (a slow download never piles up).
 */

const E = PO_OVERVIEW_EXPORT;
export type ExportKind = 'shipments' | 'lines';
export type ExportFormat = 'csv' | 'xlsx';
export interface ExportColumn { field: string; label: string; numeric: boolean }

/** User ids with a download being written now. */
const running = new Set<number>();

/** Refuses a second download of the same person, or one more than MAX_RUNNING (409). */
const checkSlot = (userId: number) => {
  if (running.has(userId)) throw appError(ERROR_CODES.EXPORT_RUNNING);
  if (running.size >= E.MAX_RUNNING) throw appError(ERROR_CODES.EXPORT_BUSY, running.size);
};

/** How many rows the download will have (the lists' cached total) + the slot / Excel checks; nothing is written. */
export const checkExport = async (kind: ExportKind, format: ExportFormat, f: PoOverviewFilters, userId: number): Promise<{ rows: number }> => {
  checkSlot(userId);
  const rows = kind === 'shipments' ? await countShipments(f) : await countLines(f);
  if (format === 'xlsx' && rows > E.XLSX_MAX_ROWS) throw appError(ERROR_CODES.EXPORT_TOO_BIG_FOR_EXCEL, rows, E.XLSX_MAX_ROWS);
  return { rows };
};

/** Byte-order mark at the top of the CSV: Excel then reads it as UTF-8. */
const BOM = String.fromCharCode(0xfeff);

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A cell as text: objects as JSON, nothing as empty (the old screen export wrote String(value)). */
const asText = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return '';
};
const csvCell = (v: unknown) => {
  const s = asText(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const xlsxCell = (v: unknown, c: ExportColumn): string | number => (c.numeric && typeof v === 'number' ? v : asText(v));

/** IST day for the file name. */
const istDay = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/** Writes the whole download to `res`. Throws only before the first byte (checks); later failures end the file. */
export const writeExport = async (o: {
  kind: ExportKind; format: ExportFormat; filters: PoOverviewFilters; columns: ExportColumn[]; name: string;
  access: PoOverviewAccess; userId: number; userEmail: string; res: Response; requestId?: string;
}): Promise<void> => {
  const { rows: expected } = await checkExport(o.kind, o.format, o.filters, o.userId);
  running.add(o.userId);
  const started = Date.now();
  let closed = false;
  o.res.on('close', () => { closed = true; });
  let written = 0;
  let batches = 0;
  try {
    o.res.status(200);
    o.res.setHeader('Content-Type', E.CONTENT_TYPE[o.format]);
    o.res.setHeader('Content-Disposition', `attachment; filename="${o.name}_${istDay()}.${o.format}"`);
    o.res.setHeader('Cache-Control', 'no-store');
    o.res.setHeader('X-Total-Rows', String(expected));

    // the writer: CSV text with a BOM (Excel reads the accents), or Excel rows through the streaming workbook
    const send = async (text: string) => { if (!o.res.write(text)) await once(o.res, 'drain'); };
    const book = o.format === 'xlsx' ? new ExcelJS.stream.xlsx.WorkbookWriter({ stream: o.res, useStyles: false, useSharedStrings: false }) : null;
    const sheet = book?.addWorksheet(o.name.slice(0, 31));
    const header = o.columns.map((c) => c.label);
    if (sheet) sheet.addRow(header).commit();
    else await send(`${BOM}${header.map(csvCell).join(',')}\r\n`);

    const writeItems = async (items: Record<string, unknown>[]) => {
      if (sheet) {
        for (const it of items) sheet.addRow(o.columns.map((c) => xlsxCell(it[c.field], c))).commit();
      } else {
        await send(items.map((it) => `${o.columns.map((c) => csvCell(it[c.field])).join(',')}\r\n`).join(''));
      }
      written += items.length;
    };

    // newest first, BATCH at a time by key, a pause after every batch
    let after: string | null = null;
    for (;;) {
      if (closed) break;
      if (o.kind === 'shipments') {
        const rows = await findShipmentChunk(o.filters, after, E.BATCH);
        if (!rows.length) break;
        await writeItems(await shipmentItemsFor(rows, o.access));
        after = rows[rows.length - 1].uid;
      } else {
        const rows = await findLineChunk(o.filters, after, E.BATCH);
        if (!rows.length) break;
        await writeItems(await lineItemsFor(rows, o.access) as unknown as Record<string, unknown>[]);
        after = rows[rows.length - 1].shipmentOrderId;
      }
      batches += 1;
      await pause(E.PAUSE_MS);
    }
    if (closed) {
      log.info(LOG_SOURCE.APP, `[po-overview] download of ${o.kind} stopped by ${o.userEmail} after ${written} of ${expected} rows (browser closed)`, { requestId: o.requestId });
      return;
    }
    if (sheet && book) { sheet.commit(); await book.commit(); } else o.res.end();
    log.info(LOG_SOURCE.APP, `[po-overview] ${o.userEmail} downloaded ${written} ${o.kind} (${o.format}) in ${Math.round((Date.now() - started) / 1000)} s, ${batches} batches`,
      { requestId: o.requestId, rows: written, expected, format: o.format, kind: o.kind });
  } catch (err) {
    // the file has started: no JSON error can be sent any more; end it so the browser stops waiting
    log.warn(LOG_SOURCE.APP, `[po-overview] download of ${o.kind} by ${o.userEmail} failed after ${written} rows: ${(err as Error).message}`, { requestId: o.requestId });
    if (!o.res.writableEnded) o.res.destroy(err as Error);
  } finally {
    running.delete(o.userId);
  }
};
