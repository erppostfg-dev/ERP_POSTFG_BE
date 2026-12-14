import { NextFunction, Request, Response, Router } from 'express';
import multer from 'multer';
import { pipeline } from 'stream';
import { ACCESS_LEVEL, ERROR_CODES, errorMessage, INTRANSIT_ROUTES, INTRANSIT_RUN_KIND, INTRANSIT_UPLOAD_MAX_BYTES, MAIL_LIST, PAGE } from '../constants';
import { requireAnyPage, requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { ConnectorOptions } from '../modules/intransit/connectors';
import { inputBlob, reportBlob, reportSheetBlob, runFileBlob, StoredBlob } from '../modules/intransit/file-preview.service';
import { sendTable } from '../modules/intransit/table-response';
import { getDay, masterHistory, removeDaily, restoreVersion, saveInput } from '../modules/intransit/inputs.service';
import { addToSplit1, ComboRows, finalSkuListings, mapVariants, split1Parents, VariantMap } from '../modules/intransit/split1.service';
import { answerRunIssues, continueRun, deleteRun, getRun, getRunLog, latestInventory, listRuns, Requester, RunView, startConnector, startQcReport, startReport, stopRun } from '../modules/intransit/runs.service';
import { qcRunMail } from '../modules/intransit/qc/qc-mail';
import { getQcDay, qcStock, saveQcUpload } from '../modules/intransit/qc/service';
import { nykaaProbeResult, probePage, probeRefusal, startNykaaProbe } from '../modules/intransit/qc/portals/nykaa-probe';
import { listPeriods } from '../modules/intransit/s3/periods';
import { retryStorage, storageStatus } from '../modules/intransit/s3/status';
import { storageOn } from '../modules/intransit/s3/scope';
import { downloadLink, head, open } from '../modules/intransit/s3/store';
import { saveRobotLogin } from '../modules/intransit/robot-login';
import { getSnapshot, snapshotFile } from '../modules/intransit/snapshot.service';
import { runMail, runMailWithFiles } from '../modules/intransit/wh-summary-mail';
import { sendNow } from '../modules/mail/mail-lists.service';
import { addFacility, getFacilityCheck, ignoreFacility, stopFacility } from '../modules/intransit/facility-check.service';
import { brandsCsv, etagMatches } from '../modules/intransit/dashboard/brands';
import { dashDay, dashTrend, trendDays } from '../modules/intransit/dashboard/service';
import { appError } from '../utils/AppError';
import { createGunzip, createGzip } from 'zlib';

/*
 * In-transit Stock routes (Demand Planning > In-transit Stock, 2026-10-15). Viewer on /planning/intransit-stock reads;
 * editor uploads, builds and fetches.
 * Inputs (2026-10-19): masters are kept once (a new upload replaces the current one, which is kept as a version);
 * daily files are kept per day (?date=YYYY-MM-DD, IST, default today, never in the future); a day without its own copy
 * of a daily file uses the latest earlier one.
 *   GET    /intransit/day?date=            the Daily run page: { date, today, days (last 14: ofDate, total, report),
 *                                          masters { ok, total, items }, daily { ok, total, items }, sources,
 *                                          build { ready, uses, toFetch, fetchRequired, blockers, warnings, spread
 *                                          (the day's files saved more than INTRANSIT_INPUT_SPREAD_WARN_HOURS apart) },
 *                                          latestReport, running }
 *   POST   /intransit/inputs/:name?date=   multipart `file`, saved as input :name (exact catalog name) once its columns
 *                                          check out: { data: { name, unchanged } } (unchanged = the same master again).
 *                                          404 unknown name, 422 { details: { name, problems } }
 *   DELETE /intransit/inputs/:name?date=   editor; a daily file's copy of that day (204). 400 for a master
 *   GET    /intransit/inputs/:name/history a master's earlier versions, newest first: [{ version, at, size, byName, source }]
 *   POST   /intransit/inputs/:name/restore editor; { version }: that version becomes the current master again
 *   POST   /intransit/runs                 { asOf?: YYYY-MM-DD (default today, IST), fetchFirst?: boolean (default true:
 *                                          the API files not of that day are fetched for it first), fromDate?: YYYY-MM-DD |
 *                                          days before asOf | "" (none; default INTRANSIT_FROM_DATE) } -> 202 the queued
 *                                          report run (options: fromDate, fetchFirst, toFetch, step, progress);
 *                                          422 { details: { missing } } with what blocks the build
 *   GET    /intransit/runs?kind=           newest first (kind: report | amazon | uniware | flipkart)
 *   GET    /intransit/runs/:id             the run with the last log lines (logTail); poll it while queued/running
 *   GET    /intransit/runs/:id/log         the full log, text/plain
 *   GET    /intransit/runs/:id/mail        the build's in-transit mail (WH table) as HTML; ?format=text for plain text
 *   POST   /intransit/runs/:id/mail/send   editor; that mail with the build's Stock / B2C workbooks attached, to the
 *                                          "In-transit daily report" list: { data: { to, cc, bcc, attachments } }; 422 when
 *                                          nobody on the list is active
 *   GET    /intransit/runs/:id/report      the workbook (xlsx); 409 unless the run succeeded
 *   DELETE /intransit/runs/:id             204; 409 while queued/running
 *   POST   /intransit/runs/:id/stop        editor; stop a queued / running build or fetch (2026-11-02): queued -> stopped at
 *                                          once, running -> stopped within seconds (not once it is saving its files). A
 *                                          build waiting for that fetch stops too. 409 when it has already ended
 *   POST   /intransit/runs/:id/issues      editor; { answers: [{ kind, sku?, channel?, code?, action, location? }] } for every
 *                                          issue a build waits on (options.pause.items, step awaiting-answers): action
 *                                          consider | not-consider (sku / code), add-split1 | map (combo), map (final-sku),
 *                                          set-location (location), or ignore (this build only); fixes are saved to the
 *                                          masters, then the build carries on: { data: { fixed, ignored } }. Live server only
 *   POST   /intransit/runs/:id/continue    editor; a build waiting for a failed fetch's files uploaded by hand (step
 *                                          awaiting-upload) goes on with the earlier copies
 *   POST   /intransit/connectors/:source   amazon | uniware | flipkart, body { date?, only?: string | string[], refreshCache? }
 *                                          -> 202 the queued fetch; its good files become the inputs of that day. A past
 *                                          day fetches only what can be fetched for any day (400 when nothing is left).
 *                                          409 while one runs for that source
 *   POST   /intransit/robots/:source/login myntra; { cookies, localStorage? } from a person's browser (the ERP Robot Login
 *                                          extension, 2026-11-02): kept as the robot's saved login, then a GRN fetch is
 *                                          started with it: { data: { portal, cookies, check (the run) | null, checkError } }.
 *                                          422 when the browser is not logged in to the portal (robot-login.ts)
 *   GET    /intransit/inventory            SOH + in-transit per SKU x channel x location from the latest built report, for
 *                                          Inventory Calculation (viewer on /planning/inventory):
 *                                          { data: { runId, asOf, builtAt, columns, rows: [[sku, name, channel, type, location, soh, inTransit]] } }
 *   GET    /intransit/inputs/:name/table            the whole input CSV for the browser's table viewer (the master,
 *                                          or the daily file used for ?date=): text/csv, gzip, ETag (If-None-Match ->
 *                                          304: the browser's copy is current), X-File-Size (as stored), Last-Modified.
 *                                          The browser pages and searches it (user, 2026-10-27: nothing kept on the server)
 *   GET    /intransit/inputs/:name/download         the same file as stored (?date=)
 *   GET    /intransit/runs/:id/files/:name/table    the same for a file a connector run fetched (saved or refused)
 *   GET    /intransit/runs/:id/files/:name/download
 *   GET    /intransit/runs/:id/sheets/:sheet/table  viewer of In-transit Stock or Inventory Calculation (the tables are
 *                                          tabs there); one sheet of a built report (e.g. Sheet35(2)) as CSV, sent as
 *                                          its build stored it; same answer as the file table. 409 unless succeeded
 *   GET    /intransit/runs/:id/sheets/:sheet/download that sheet as CSV
 *   POST   /intransit/final-sku/variants  editor; { variants: [{ variant, base, components? }] }: each combo variant
 *                                          (CMB47B2b) mapped to its base (CMB47) in Final SKU Mapping.csv; a base not in
 *                                          Split1 yet added there with `components`.
 *                                          { data: { mapped, skipped, split1: { added, skipped } } }
 *   POST   /intransit/split1/rows      editor; { combos: [{ combo, components: [{ sku, qty }] }] } appended to Split1.csv
 *                                          (combos already there skipped; with a Uniware login, unknown component SKUs
 *                                          refused 422). { data: { added: [{ combo, rows }], skipped: [{ combo, reason }] } }
 * Report runs' comboCheck.combos[] carry inSplit1 (true once the combo is in the current Split1.csv).
 * S3 store (2026-10-26: every in-transit file in S3 under inventory/; a test machine writes inventory-test/):
 *   GET    /intransit/storage/status       editor; { data: { setUp, missing, scope, root, host, queued { files, bytes,
 *                                          limitMb, oldest, refused }, lastError } }
 *   POST   /intransit/storage/retry        admin; send the queued files now: { data: { retried, left } }
 *   GET    /intransit/snapshot?day=        viewer of Inventory Calculation or In-transit Stock: the Daily Snapshot of the
 *                                          newest day <= day (default today) with a final build: { data: { requested,
 *                                          shown { day, runId, builtAt } | null, latestMissing, files [{ name, key, etag,
 *                                          size }] } }
 *   GET    /intransit/snapshot/file?key=   one of those files as CSV (ETag; If-None-Match -> 304; gzip when accepted)
 *   GET    /intransit/periods              the weekly / monthly copies: [{ kind, fy, label, from, key, size, modified }]
 *   GET    /intransit/periods/download?key=  one of them (xlsx)
 * Weekly Uniware facility check (2026-10-30; viewer / editor of In-transit Stock or Warehouses):
 *   GET    /intransit/facility-check         { data: { checkedAt, attemptedAt, error, newFacilities [{ code, name, inMaster,
 *                                          guess }], disabled [{ code, name, group, exported }], ignored, buckets } }
 *   POST   /intransit/facility-check/add     { code, group }: exported and counted in that bucket (live server only)
 *   POST   /intransit/facility-check/ignore  { code }: not stock, never prompted again
 *   POST   /intransit/facility-check/stop    { code }: a disabled one no longer exported nor counted
 * The quick-commerce / B2B report (2026-12-02; its own inputs, run kind qc_report, S3 folders, workbook):
 *   GET    /intransit/qc/day?date=          { data: { date, today, files [{ name, channel, kind soh | grn, state date |
 *                                          earlier | history | missing, day, at, byName, source, rows, mail, required }],
 *                                          days [{ date, run }], latestRun, running } }
 *   POST   /intransit/qc/inputs/:name?date= editor; multipart `file` (CSV, or xlsx with the header in its first rows) for
 *                                          a QC file (e.g. Blinkit_SOH.csv): checked, kept as the day's copy; a GRN file is
 *                                          merged into its history. { data: { name, rows, historyRows } }; 404 unknown
 *                                          name, 422 { details: { name, problems } }
 *   POST   /intransit/qc/runs               editor; { asOf? } -> 202 the queued QC build (GRN mails read first for today)
 *   GET    /intransit/qc/runs               the QC builds, newest first (GET /runs/:id, /runs/:id/log, /runs/:id/report,
 *                                          /runs/:id/stop and DELETE /runs/:id work for them too)
 *   GET    /intransit/qc/nykaa-login-test[?run=1]  TEMPORARY: the Nykaa login test (dev server only; html page)
 *   GET    /intransit/qc/stock?day=         the channel table (SOH / in transit per status / open PO / total / GMV / COGS) of
 *                                          the newest finished QC build on or before the day: { data: { requested, runId,
 *                                          asOf, builtAt, channels } }
 *   GET /runs/:id/mail and POST /runs/:id/mail/send work for QC builds too: the channel table and a link to the B2B page,
 *   no attachments, sent to the "B2B daily report" list (2026-12-10)
 *   A QC build from 2026-12-13 also saves Sheet35(2), Code_Mapping and PO_Not_Found_in_Export_B2B as sheets/*.csv.gz
 *   beside its workbook: GET /runs/:id/sheets/:sheet/table|download and /snapshot/file?key= serve them
 * The Dashboard pill (2026-12-13; viewer of In-transit Stock; nothing new stored on a build, the day = the as-of day;
 * the final build of a day = succeeded, not deleted, own scope first, the highest id):
 *   GET    /intransit/dashboard/trend?days=  days 1..90 (default 30), up to today: { data: { from, to, markers [{ day, kind,
 *                                          text }], days [{ day, b2c { runId, units, gmv, cogs, byWh [{ wh, units, gmv,
 *                                          cogs }], unsyncedUnits | null, issues { sheet: rows } } | null, b2b { runId, units,
 *                                          gmv, cogs, soh, totalIntransit, flow | null, byChannel [{ channel, units, gmv,
 *                                          cogs, soh, totalIntransit }], issues } | null }] } }. B2C from 2026-11-02, B2B
 *                                          from 2026-12-02; a day with no final build = null (a gap)
 *   GET    /intransit/dashboard/day?date=   the newest final build on or before the day (90 days back), per report:
 *                                          { data: { requested, b2c { shown { day, runId, finishedAt } | null, latestMissing,
 *                                          summary, whSummary, whSummaryUnsynced, sheetRows, warnings, inputsEarlier,
 *                                          fetchedErrors }, b2b { shown, latestMissing, channels, sheetRows, inputsUsed,
 *                                          portals [{ portal, report, status }], warnings, files [{ name, key, etag, size }] } } }
 *   GET    /intransit/dashboard/brands      text/csv "SKU Code,Brand,Brand from" (master | code | unknown) from master_skus,
 *                                          SKU codes lower case; ETag (If-None-Match -> 304), gzip when accepted
 * Downloads (inputs/:name/download, runs/:id/files/:name/download, runs/:id/report, periods/download) take ?link=1:
 * when the file is in S3 the answer is { data: { url, name } }, a 5-minute S3 link the browser downloads from directly
 * (2026-10-29); otherwise the file itself as before. Sheet CSVs (runs/:id/sheets/:sheet/download) always stream: the
 * stored copy is gzip and the CSV needs a BOM for Excel.
 */

/** Marks each flagged combo of a report run that is in Split1.csv by now (added from the page or uploaded since). */
const withSplit1 = async (runs: RunView[]): Promise<RunView[]> => {
  if (!runs.some((r) => (r.result as { comboCheck?: unknown } | null)?.comboCheck)) return runs;
  const parents = await split1Parents();
  const listings = await finalSkuListings();
  type C = { sku: string; base?: { sku: string } };
  return runs.map((r) => {
    const cc = (r.result as { comboCheck?: { combos?: C[] } } | null)?.comboCheck;
    if (!cc?.combos?.length) return r;
    const combos = cc.combos.map((c) => ({
      ...c,
      inSplit1: parents.has(c.sku.toLowerCase()),
      // a variant mapped to its base since the report (Final SKU Mapping), and whether the base is in Split1 now
      mapped: listings.has(c.sku.toLowerCase()),
      ...(c.base ? { base: { ...c.base, inSplit1: parents.has(c.base.sku.toLowerCase()) } } : {}),
    }));
    return { ...r, result: { ...r.result, comboCheck: { ...cc, combos } } };
  });
};

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: INTRANSIT_UPLOAD_MAX_BYTES } });
const viewer = [requireAuth, requirePage(PAGE.INTRANSIT_STOCK, ACCESS_LEVEL.VIEWER)];
const editor = [requireAuth, requirePage(PAGE.INTRANSIT_STOCK, ACCESS_LEVEL.EDITOR)];
// the report's tables are shown on Inventory Calculation (user, 2026-10-21): a viewer of either page reads them
const reportReader = [requireAuth, requireAnyPage([PAGE.INTRANSIT_STOCK, PAGE.INVENTORY], ACCESS_LEVEL.VIEWER)];
const admin = [requireAuth, requirePage(PAGE.ADMIN, ACCESS_LEVEL.EDITOR)];
const who = (req: Request): Requester => ({ id: req.auth?.user.id ?? null, name: req.auth?.user.name ?? null });
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

router.get(INTRANSIT_ROUTES.DAY, ...viewer, async (req, res, next) => {
  try {
    const day = await getDay(req.query.date);
    const latestReport = day.latestReport ? (await withSplit1([day.latestReport]))[0] : null;
    res.json({ data: { ...day, latestReport } });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.INPUT, ...editor, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw appError(ERROR_CODES.UPLOAD_REJECTED, 'send the file in the "file" field');
    const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
    res.json({ data: await saveInput(req.params.name, new Uint8Array(req.file.buffer), req.query.date, who(req), { dryRun }) });
  } catch (err) {
    next(err);
  }
});

router.delete(INTRANSIT_ROUTES.INPUT, ...editor, async (req, res, next) => {
  try {
    await removeDaily(req.params.name, req.query.date, who(req));
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.INPUT_HISTORY, ...viewer, async (req, res, next) => {
  try {
    res.json({ data: await masterHistory(req.params.name) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.INPUT_RESTORE, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await restoreVersion(req.params.name, ((req.body ?? {}) as { version?: unknown }).version, who(req)) });
  } catch (err) {
    next(err);
  }
});

// ---- CSV viewer ----------------------------------------------------------------------------------------------------

router.get(INTRANSIT_ROUTES.INPUT_TABLE, ...viewer, async (req, res, next) => {
  try {
    await sendTable(req, res, next, await inputBlob(req.params.name, req.query.date));
  } catch (err) {
    next(err);
  }
});

/**
 * A download: with ?link=1 and the file in S3, a short-lived link the browser downloads from S3 directly
 * ({ data: { url } }, user 2026-10-29: the bytes no longer pass through this server); else the file itself (the disk
 * store, a file still queued for S3, a master made from the database).
 */
const sendDownload = async (req: Request, res: Response, next: NextFunction, blob: StoredBlob): Promise<void> => {
  if (req.query.link === '1' && blob.s3Key) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ data: { url: await downloadLink(blob.s3Key, blob.name), name: blob.name } });
    return;
  }
  await sendBlob(res, next, blob);
};

/** Send a stored file (disk or S3) as a download. */
const sendBlob = async (res: Response, next: NextFunction, blob: StoredBlob): Promise<void> => {
  const stream = await blob.stream();
  res.setHeader('Cache-Control', 'private, no-store');
  res.attachment(blob.name);
  res.setHeader('Content-Length', String(blob.size));
  pipeline(stream as NodeJS.ReadableStream, res, (err) => {
    if (err && !res.headersSent) next(err);
  });
};

router.get(INTRANSIT_ROUTES.INPUT_DOWNLOAD, ...viewer, async (req, res, next) => {
  try {
    await sendDownload(req, res, next, await inputBlob(req.params.name, req.query.date));
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.RUN_FILE_TABLE, ...viewer, async (req, res, next) => {
  try {
    await sendTable(req, res, next, await runFileBlob(req.params.id, req.params.name));
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.RUN_FILE_DOWNLOAD, ...viewer, async (req, res, next) => {
  try {
    await sendDownload(req, res, next, await runFileBlob(req.params.id, req.params.name));
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.RUN_SHEET_TABLE, ...reportReader, async (req, res, next) => {
  try {
    await sendTable(req, res, next, await reportSheetBlob(req.params.id, req.params.sheet));
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.RUN_SHEET_DOWNLOAD, ...reportReader, async (req, res, next) => {
  try {
    // streamed from its stored copy (never held whole here)
    const blob = await reportSheetBlob(req.params.id, req.params.sheet);
    const file = `${req.params.sheet.replace(/[^\w()+ -]/g, '_')}_run${req.params.id}.csv`;
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
    const body = (await blob.stream()) as NodeJS.ReadableStream;
    res.write('﻿'); // BOM so Excel opens it as UTF-8
    const done = (e: NodeJS.ErrnoException | null): void => {
      if (e) res.destroy(e);
    };
    if (blob.gzip) pipeline(body, createGunzip(), res, done);
    else pipeline(body, res, done);
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.COMBO_VARIANTS, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await mapVariants(((req.body ?? {}) as { variants?: VariantMap[] }).variants ?? [], who(req)) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.SPLIT1_ROWS, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await addToSplit1(((req.body ?? {}) as { combos?: ComboRows[] }).combos ?? [], who(req)) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.RUNS, ...editor, async (req, res, next) => {
  try {
    const { asOf, fromDate, fetchFirst } = (req.body ?? {}) as { asOf?: unknown; fromDate?: unknown; fetchFirst?: unknown };
    if (asOf !== undefined && asOf !== '' && (typeof asOf !== 'string' || !DAY_RE.test(asOf) || Number.isNaN(Date.parse(asOf)))) {
      throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'asOf', code: ERROR_CODES.FIELD_NOT_DAY, message: errorMessage(ERROR_CODES.FIELD_NOT_DAY, 'asOf') }]);
    }
    // a day, or a whole number of days before as-of; "" = no start date
    const from = typeof fromDate === 'string' || typeof fromDate === 'number' ? String(fromDate).trim() : fromDate;
    if (from !== undefined && from !== '' && (typeof from !== 'string' || !(/^\d+$/.test(from) || (DAY_RE.test(from) && !Number.isNaN(Date.parse(from)))))) {
      throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'fromDate', code: ERROR_CODES.FIELD_NOT_DAY, message: errorMessage(ERROR_CODES.FIELD_NOT_DAY, 'fromDate') }]);
    }
    res.status(202).json({ data: await startReport(who(req), { asOf: (asOf as string) || undefined, fromDate: from as string | undefined, fetchFirst: fetchFirst !== false }) });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.RUNS, ...viewer, async (req, res, next) => {
  try {
    const items = await withSplit1(await listRuns(typeof req.query.kind === 'string' ? req.query.kind : undefined));
    res.json({ data: items, meta: { total: items.length } });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.RUN, ...viewer, async (req, res, next) => {
  try {
    res.json({ data: (await withSplit1([await getRun(req.params.id)]))[0] });
  } catch (err) {
    next(err);
  }
});

/** A B2B (QC) build: its mail is the channel table (qc/qc-mail.ts), sent to the "B2B daily report" list (2026-12-10). */
const isQcBuild = async (id: string): Promise<boolean> => (await getRun(id)).kind === INTRANSIT_RUN_KIND.QC_REPORT;

// the in-transit mail of a build as it will be sent (its WH table; a B2B build: its channel table)
router.get(INTRANSIT_ROUTES.RUN_MAIL, ...viewer, async (req, res, next) => {
  try {
    const mail = (await isQcBuild(req.params.id)) ? await qcRunMail(req.params.id) : await runMail(req.params.id);
    res.setHeader('Cache-Control', 'private, no-store');
    if (req.query.format === 'text') res.type('text/plain').send(`${mail.subject}

${mail.text}`);
    else res.type('html').send(mail.html);
  } catch (err) {
    next(err);
  }
});

// send that mail, with the build's Stock / B2C workbooks attached, to the "In-transit daily report" list (2026-10-30);
// a B2B build: its channel table, no attachments, to the "B2B daily report" list (2026-12-10)
router.post(INTRANSIT_ROUTES.RUN_MAIL_SEND, ...editor, async (req, res, next) => {
  try {
    if (await isQcBuild(req.params.id)) {
      const qcMail = await qcRunMail(req.params.id);
      const sent = await sendNow(MAIL_LIST.B2B_DAILY, { id: req.auth!.user.id }, qcMail, `B2B report #${req.params.id}`);
      res.json({ data: { ...sent, attachments: [] } });
      return;
    }
    const mail = await runMailWithFiles(req.params.id);
    const sentTo = await sendNow(MAIL_LIST.INTRANSIT_DAILY, { id: req.auth!.user.id }, mail, `report #${req.params.id}`);
    res.json({ data: { ...sentTo, attachments: mail.attachments.map((a) => a.filename) } });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.RUN_LOG, ...viewer, async (req, res, next) => {
  try {
    res.type('text/plain').send(await getRunLog(req.params.id));
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.RUN_REPORT, ...viewer, async (req, res, next) => {
  try {
    await sendDownload(req, res, next, await reportBlob(req.params.id));
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.RUN_STOP, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await stopRun(req.params.id, who(req)) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.RUN_ISSUES, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await answerRunIssues(req.params.id, (req.body ?? {}).answers, who(req)) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.RUN_CONTINUE, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await continueRun(req.params.id, who(req)) });
  } catch (err) {
    next(err);
  }
});

router.delete(INTRANSIT_ROUTES.RUN, ...editor, async (req, res, next) => {
  try {
    await deleteRun(req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.CONNECTOR, ...editor, async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as { date?: unknown; only?: unknown; refreshCache?: unknown };
    const only = (Array.isArray(body.only) ? body.only : [body.only]).filter((o): o is string => typeof o === 'string' && !!o);
    const options: ConnectorOptions = {
      ...(typeof body.date === 'string' && body.date ? { date: body.date } : {}),
      ...(only.length ? { only } : {}),
      ...(body.refreshCache === true ? { refreshCache: true } : {}),
    };
    res.status(202).json({ data: await startConnector(req.params.source, who(req), options) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.ROBOT_LOGIN, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await saveRobotLogin(req.params.source, (req.body ?? {}) as { cookies?: unknown; localStorage?: unknown }, who(req)) });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.STORAGE_STATUS, ...editor, async (_req, res, next) => {
  try {
    res.json({ data: await storageStatus() });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.STORAGE_RETRY, ...admin, async (_req, res, next) => {
  try {
    res.json({ data: await retryStorage() });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.SNAPSHOT, ...reportReader, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ data: await getSnapshot(req.query.date ?? req.query.day) });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.SNAPSHOT_FILE, ...reportReader, async (req, res, next) => {
  try {
    if (typeof req.query.key !== 'string' || !req.query.key) throw appError(ERROR_CODES.INTRANSIT_FILE_NOT_FOUND, 'key');
    const { body, etag } = await snapshotFile(req.query.key, req.header('if-none-match') ?? undefined);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('ETag', `"${etag}"`);
    if (!body) {
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    // the CSVs are large (tens of MB) and compress ~10x
    if (/\bgzip\b/.test(req.header('accept-encoding') ?? '')) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      pipeline(body, createGzip(), res, (err) => err && !res.headersSent && next(err));
    } else pipeline(body, res, (err) => err && !res.headersSent && next(err));
  } catch (err) {
    next(err);
  }
});

// ---- the QC / B2B report (2026-12-02) ----

router.get(INTRANSIT_ROUTES.QC_DAY, ...viewer, async (req, res, next) => {
  try {
    res.json({ data: await getQcDay(req.query.date) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.QC_INPUT, ...editor, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw appError(ERROR_CODES.UPLOAD_REJECTED, 'send the file in the "file" field');
    res.json({ data: await saveQcUpload(req.params.name, new Uint8Array(req.file.buffer), req.query.date, who(req)) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.QC_RUNS, ...editor, async (req, res, next) => {
  try {
    const { asOf, portals } = (req.body ?? {}) as { asOf?: unknown; portals?: unknown };
    if (asOf !== undefined && asOf !== '' && (typeof asOf !== 'string' || !DAY_RE.test(asOf) || Number.isNaN(Date.parse(asOf)))) {
      throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field: 'asOf', code: ERROR_CODES.FIELD_NOT_DAY, message: errorMessage(ERROR_CODES.FIELD_NOT_DAY, 'asOf') }]);
    }
    // portals: false = skip the portal robots in this build (2026-12-03); anything else = they run (today, live server)
    res.status(202).json({ data: await startQcReport(who(req), { asOf: (asOf as string) || undefined, portals: portals !== false }) });
  } catch (err) {
    next(err);
  }
});

// TEMPORARY (test/nykaa-login-diag, 2026-12-14): the Nykaa login test on the dev server; ?run=1 starts one
router.get(INTRANSIT_ROUTES.QC_NYKAA_PROBE, ...editor, async (req, res, next) => {
  try {
    let note: string | null = null;
    if (req.query.run === '1') {
      note = await probeRefusal();
      if (!note) {
        await startNykaaProbe();
        note = 'Test started - this page refreshes until it is done (about 45 s).';
      } else note = `Not started: ${note}`;
    }
    res.set('Cache-Control', 'private, no-store').type('html').send(probePage(await nykaaProbeResult(), note));
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.QC_RUNS, ...viewer, async (_req, res, next) => {
  try {
    const items = await listRuns('qc_report');
    res.json({ data: items, meta: { total: items.length } });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.QC_STOCK, ...reportReader, async (req, res, next) => {
  try {
    res.json({ data: await qcStock(req.query.day) });
  } catch (err) {
    next(err);
  }
});

// ---- the Dashboard (2026-12-13) ----

router.get(INTRANSIT_ROUTES.DASHBOARD_TREND, ...viewer, async (req, res, next) => {
  try {
    const days = trendDays(req.query.days);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ data: await dashTrend(days) });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.DASHBOARD_DAY, ...viewer, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ data: await dashDay(req.query.date) });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.DASHBOARD_BRANDS, ...viewer, async (req, res, next) => {
  try {
    const b = await brandsCsv();
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('ETag', `"${b.etag}"`);
    if (etagMatches(req.header('if-none-match') ?? undefined, b.etag)) {
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    if (/\bgzip\b/.test(req.header('accept-encoding') ?? '')) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.end(b.gz);
    } else res.end(b.csv);
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.PERIODS, ...viewer, async (_req, res, next) => {
  try {
    res.json({ data: storageOn() ? await listPeriods() : [] });
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.PERIOD_DOWNLOAD, ...viewer, async (req, res, next) => {
  try {
    const key = typeof req.query.key === 'string' ? req.query.key : '';
    const m = /^inventory\/(Weekly|Monthly) Snapshot\/(FY\d{2}-\d{2})\/([A-Za-z0-9_]+)\.xlsx$/.exec(key);
    if (!storageOn() || !m) throw appError(ERROR_CODES.INTRANSIT_FILE_NOT_FOUND, key || 'key');
    const fileName = `Intransit_Stock_Report_${m[2]}_${m[3]}.xlsx`;
    if (req.query.link === '1') {
      if (!(await head(key))) throw appError(ERROR_CODES.INTRANSIT_FILE_NOT_FOUND, key);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ data: { url: await downloadLink(key, fileName), name: fileName } });
      return;
    }
    const o = await open(key);
    if (!o || o === 'not-modified') throw appError(ERROR_CODES.INTRANSIT_FILE_NOT_FOUND, key);
    res.setHeader('Cache-Control', 'private, no-store');
    res.attachment(fileName);
    res.setHeader('Content-Length', String(o.size));
    pipeline(o.body, res, (err) => err && !res.headersSent && next(err));
  } catch (err) {
    next(err);
  }
});

router.get(INTRANSIT_ROUTES.INVENTORY, requireAuth, requirePage(PAGE.INVENTORY, ACCESS_LEVEL.VIEWER), async (_req, res, next) => {
  try {
    res.json({ data: await latestInventory() });
  } catch (err) {
    next(err);
  }
});

// Weekly Uniware facility check (2026-10-30): read by a viewer of In-transit Stock or Warehouses, acted on by an editor
// of either. The clicks change master_facilities, so the live server only (assertMastersWritable).
const facilityReader = [requireAuth, requireAnyPage([PAGE.INTRANSIT_STOCK, PAGE.WAREHOUSES], ACCESS_LEVEL.VIEWER)];
const facilityEditor = [requireAuth, requireAnyPage([PAGE.INTRANSIT_STOCK, PAGE.WAREHOUSES], ACCESS_LEVEL.EDITOR)];
const required = (field: string) => appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field, code: ERROR_CODES.FIELD_REQUIRED, message: errorMessage(ERROR_CODES.FIELD_REQUIRED, field) }]);
const textField = (req: Request, field: string): string => {
  const v = (req.body as Record<string, unknown> | undefined)?.[field];
  if (typeof v !== 'string' || !v.trim()) throw required(field);
  return v.trim();
};
const codeOf = (req: Request): string => textField(req, 'code');

router.get(INTRANSIT_ROUTES.FACILITY_CHECK, ...facilityReader, async (_req, res, next) => {
  try {
    res.json({ data: await getFacilityCheck() });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.FACILITY_ADD, ...facilityEditor, async (req, res, next) => {
  try {
    res.json({ data: await addFacility(codeOf(req), textField(req, 'group'), who(req)) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.FACILITY_IGNORE, ...facilityEditor, async (req, res, next) => {
  try {
    res.json({ data: await ignoreFacility(codeOf(req), who(req)) });
  } catch (err) {
    next(err);
  }
});

router.post(INTRANSIT_ROUTES.FACILITY_STOP, ...facilityEditor, async (req, res, next) => {
  try {
    res.json({ data: await stopFacility(codeOf(req), who(req)) });
  } catch (err) {
    next(err);
  }
});

export default router;
