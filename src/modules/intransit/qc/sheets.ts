import { createWriteStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import { QC_DASH_SHEETS, QC_SHEETS_DIR, QC_SHEETS_WARNING } from '../../../constants';
import { Context } from '../context';
import { frameCsvChunks } from '../sources/files';
import { dispatchedNamed, QC_SHEETS } from './excel';

/*
 * A B2B build's dashboard sheets (2026-12-13, plan v2 P3; user: yes): QC_DASH_SHEETS as <outDir>/sheets/<sheet>.csv.gz,
 * as the workbook shows them (Final Status Intransit named Dispatched), streamed like the D2C build's sheets (the
 * biggest is tens of MB of CSV, never held whole). Written after the workbook; the workbook is not changed.
 */

/** Write the dashboard sheets the build has; returns the labels written. */
export const writeQcSheets = async (ctx: Context, outDir: string): Promise<string[]> => {
  const dir = path.join(outDir, QC_SHEETS_DIR);
  await fs.mkdir(dir, { recursive: true });
  const written: string[] = [];
  for (const label of QC_DASH_SHEETS) {
    const frame = QC_SHEETS.find(([name]) => name === label)?.[1];
    if (!frame || !ctx.frames.has(frame)) continue;
    await pipeline(Readable.from(frameCsvChunks(dispatchedNamed(ctx.get(frame)))), createGzip(), createWriteStream(path.join(dir, `${label}.csv.gz`)));
    written.push(label);
  }
  return written;
};

/** writeQcSheets for a build: written, or none and a warning on the result (never fails the build). */
export const qcSheetsOrWarning = async <R extends { warnings: string[] }>(ctx: Context, result: R, outDir: string, log: (line: string) => void): Promise<R> => {
  try {
    const written = await writeQcSheets(ctx, outDir);
    log(`sheets: ${written.length} saved for the dashboard (${written.join(', ')})`);
    return result;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    // half-written sheets are never published
    await fs.rm(path.join(outDir, QC_SHEETS_DIR), { recursive: true, force: true }).catch(() => undefined);
    log(`sheets: NOT saved for the dashboard - ${why}`);
    return { ...result, warnings: [...result.warnings, `${QC_SHEETS_WARNING}: ${why}`] };
  }
};
