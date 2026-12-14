import { createWriteStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import { FLIPKART, IntransitSource, MYNTRA_STR, SHEET_FRAMES } from '../../constants';
import { fetchScheduledConsignments } from '../channel-api/flipkart/consignments.robot';
import { fetchMyntraStrs } from '../channel-api/myntra/str.robot';
import { checkCombos } from './combo-check';
import { ConnectorConfig, ConnectorDirs, ConnectorOptions, runConnector } from './connectors';
import { IntransitSettings } from './context';
import { BookInput, writeInputsBook } from './inputs-book';
import { runPipeline } from './pipeline';
import { QcSettings, runQcPipeline } from './qc/pipeline';
import { qcSheetsOrWarning } from './qc/sheets';
import { runPortalJob } from './qc/portals/job';
import type { PortalJob, WorkerAsk } from './qc/portals/types';
import { frameCsvChunks } from './sources/files';
import { SellerHubConfig } from './sources/flipkart-seller-hub';
import { MyntraConfig } from './sources/myntra-partner-portal';
import { UniwareConfig } from './sources/uniware';
import { askParent } from './worker-ask';
import { runStopHooks } from './worker-stop';

/*
 * The child process that does one in-transit job (forked by runs.service.ts), so a ~20 s CPU-heavy report build or
 * an hour-long connector never blocks the API. It gets the job as its first IPC message and answers with
 * { type: 'log', line } messages, then one { type: 'done', result } or { type: 'error', message }, and exits.
 * It never touches the database: the parent records everything (a portal robot ASKS the parent to claim its ledger
 * row: { type: 'ask' }, answered by { type: 'answer' } - worker-ask.ts, 2026-12-03).
 */

export type WorkerJob =
  /** combo: the Uniware login for the combo check after the build (null = skipped), and where its cache lives. */
  /** sheets: also write each sheet as <outputDir>/sheets/<sheet>.csv.gz (sheet previews and the Daily Snapshot). */
  | { kind: 'report'; settings: IntransitSettings; combo: { uniware: UniwareConfig | null; cacheDir: string }; sheets?: boolean }
  | { kind: IntransitSource; config: ConnectorConfig; dirs: ConnectorDirs; options: ConnectorOptions }
  /** Every daily input of a build in one workbook, a dated tab per file (2026-11-02, inputs-book.ts). */
  | { kind: 'inputs-book'; inputDir: string; files: BookInput[]; outFile: string }
  /** The QC / B2B report (2026-12-02, qc/pipeline.ts): its workbook in settings.outputDir. */
  /** sheets: also the dashboard's sheets as <outputDir>/sheets/<sheet>.csv.gz (2026-12-13, qc/sheets.ts). */
  | { kind: 'qc-report'; settings: QcSettings; sheets?: boolean }
  /** Flipkart scheduled consignments (channel-api/flipkart, 2026-10-30): the same Seller Hub login, one browser job at a time. */
  | { kind: typeof FLIPKART.ROBOT_JOB; seller: SellerHubConfig; cacheDir: string; known: string[] }
  /** Myntra STRs (channel-api/myntra, 2026-11-03): the in-transit Myntra login, the STRs in the email's order. */
  | { kind: typeof MYNTRA_STR.ROBOT_JOB; myntra: MyntraConfig; cacheDir: string; strs: string[] }
  /** A B2B portal robot (2026-12-03, qc/portals): one portal's reports, the saved login in cacheDir. */
  | PortalJob;

export type WorkerMessage = { type: 'log'; line: string } | { type: 'done'; result: unknown } | { type: 'error'; message: string } | WorkerAsk;

const send = (msg: WorkerMessage): Promise<void> =>
  new Promise((resolve) => {
    if (!process.send) {
      console.log(msg.type === 'log' ? msg.line : JSON.stringify(msg));
      return resolve();
    }
    process.send(msg, undefined, {}, () => resolve());
  });

const log = (line: string): void => void send({ type: 'log', line });

const run = async (job: WorkerJob): Promise<unknown> => {
  if (job.kind === 'report') {
    const { ctx, result } = await runPipeline(job.settings, log);
    // paused for new SKUs / issues: nothing else is written (the server runs the build again once they are answered)
    if (result.paused) return { ...result, comboCheck: ctx.comboCheck };
    if (job.sheets) {
      // one gzipped CSV per sheet, from the frames (a preview then needs that sheet only, not the whole workbook)
      const dir = path.join(job.settings.outputDir, 'sheets');
      await fs.mkdir(dir, { recursive: true });
      // streamed: the biggest sheet is ~100 MB of CSV, never held whole
      for (const [label, frame] of SHEET_FRAMES) {
        await pipeline(Readable.from(frameCsvChunks(ctx.get(frame))), createGzip(), createWriteStream(path.join(dir, `${label}.csv.gz`)));
      }
      log(`sheets: ${SHEET_FRAMES.length} saved for previews`);
    }
    // Combos missing from Split1, checked against Uniware's item master; never fails the report.
    const comboCheck = ctx.comboCheck ?? await checkCombos(ctx.get('df_gap_split1'), job.combo.uniware, { cacheDir: job.combo.cacheDir, outDir: job.settings.outputDir }, log)
      .catch((err: unknown) => ({ status: 'failed' as const, reason: err instanceof Error ? err.message : String(err), checked: 0, combos: [], unknownInUniware: 0, lookedUp: 0 }));
    return { ...result, comboCheck };
  }
  if (job.kind === 'qc-report') {
    const { ctx, result } = await runQcPipeline(job.settings, log);
    // the dashboard's sheets (2026-12-13), after the workbook; a problem there is a warning, never a failed build
    return job.sheets ? qcSheetsOrWarning(ctx, result, job.settings.outputDir, log) : result;
  }
  if (job.kind === 'qc-portal') return runPortalJob(job, log, askParent);
  if (job.kind === 'inputs-book') return writeInputsBook(job.inputDir, job.files, job.outFile, log);
  if (job.kind === FLIPKART.ROBOT_JOB) return fetchScheduledConsignments(job.seller, job.cacheDir, job.known, log);
  if (job.kind === MYNTRA_STR.ROBOT_JOB) return fetchMyntraStrs(job.myntra, job.cacheDir, job.strs, log);
  return runConnector(job.kind, job.config, job.dirs, job.options, log);
};

// Stop on the page (2026-11-02): the parent sends SIGTERM; browsers / Xvfb the job opened are closed first
process.once('SIGTERM', () => void runStopHooks().finally(() => process.exit(143)));

process.once('message', (job: WorkerJob) => {
  run(job)
    .then((result) => send({ type: 'done', result }))
    .catch((err: unknown) => send({ type: 'error', message: err instanceof Error ? err.message : String(err) }))
    .finally(() => process.exit(0));
});
