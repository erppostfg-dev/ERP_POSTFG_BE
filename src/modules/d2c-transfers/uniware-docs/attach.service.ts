import { randomUUID } from 'crypto';
import { AppDataSource } from '../../../config/data-source';
import { env } from '../../../config/env';
import {
  D2C_INVOICE_DOCS, D2C_PACKAGE_STATUS, D2C_REQUEST_STATE, D2C_STATE_KEY, ERROR_CODES, SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, TABLES,
} from '../../../constants';
import { LOG_SOURCE } from '../../../constants/logging';
import { AppError, appError } from '../../../utils/AppError';
import { logError } from '../../../utils/classify-error';
import { log } from '../../../utils/logger';
import { sleep } from '../../intransit/sources/http';
import { withLock } from '../../intransit/s3/lock';
import { facilityAllowed } from '../auto-inward';
import { sendD2cAutoMail } from '../d2c-mail';
import { invoiceIdsOf } from '../inward-po.service';
import { currentLiveMode, LiveMode } from '../auto-mode';
import { jsonOf, readSettings } from '../settings';
import { testScopeSql } from '../test-mode';
import { Actor, writeLogs } from '../transfers.service';
import { uniwareClient, UniwarePoster } from '../uniware-transfers';
import { listDocuments, mintWithCookie, UniwareDocsThrottled, UniwareSessionStale, uploadDocument } from './document';
import { fetchInvoicePdf, pdfSourceReady } from './invoice-pdf';
import {
  markOk, markStale, markStaleMailed, readSession, requireCookie, staleMailDue, unavailableReason, withCookieSession,
} from './session';

/*
 * Invoice PDF onto the inward PO in Uniware (user, 2026-12-09: on EVERY inward PO the tool makes after switch-on; plan
 * R2 v2 s.5). Own timer (every RUN_MINUTES, first after FIRST_DELAY_MS) and lock, one server at a time. Per invoice
 * (inward PO created, invoice number known, package not cancelled, receiving facility allowed, requested after SINCE,
 * no marker yet, not backing off; oldest first, MAX_PER_RUN):
 *   mint PO-<code> with the saved web login -> list its documents (our file already there -> marker only) -> invoice PDF
 *   (the probe-confirmed REST call at the sender) -> upload + acknowledge (already exists = done) -> marker.
 * The marker is a shipment_logs row (field_changed, field inwardPoInvoicePdf, new_value = inward PO code): no schema
 * change. A stale login stops the run and mails D2C_AUTO_UNIWARE while PDFs are waiting (once, then daily: notifyStaleIfDue,
 * 2026-12-14); a 429 / 5xx at the document login stops the run; any other
 * error backs that invoice off (1, 2, 4 ... runs, at most 6 h) and after MAX_TRIES it stops and mails once.
 * Live only via the shared guard (prod DB + D2C_INVOICE_ATTACH_LIVE) and the probe-confirmed PDF call; else a dry run.
 */

const R = D2C_REQUEST_STATE;
const LOG = '[d2c-invoice-attach]';

export interface InvoiceDocTry { tries: number; nextAt: string | null; error: string | null; failedNotified?: boolean }
export interface InvoiceDocsRun {
  at: string; mode: 'live' | 'dry_run'; reason: string | null; candidates: number; attached: number; alreadyThere: number;
  errors: number; stoppedBecause: string | null; notes: string[];
}
export interface InvoiceDocsRecord { byInvoice: Record<string, InvoiceDocTry>; lastRun: InvoiceDocsRun | null }

const EMPTY: InvoiceDocsRecord = { byInvoice: {}, lastRun: null };

export const readDocsRecord = async (): Promise<InvoiceDocsRecord> => {
  const [row] = await AppDataSource.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [D2C_STATE_KEY.INVOICE_DOCS]);
  return { ...EMPTY, ...jsonOf<Partial<InvoiceDocsRecord>>(row?.value, {}) };
};

const saveDocsRecord = (r: InvoiceDocsRecord) => AppDataSource.query(
  `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), NOW())
   ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
  [D2C_STATE_KEY.INVOICE_DOCS, JSON.stringify(r)],
);

// ---- pure rules (unit-tested) ---------------------------------------------------------------------------------------

/** The back-off after the n-th failed try (n >= 1): 1, 2, 4 ... runs, capped. */
export const backoffMs = (tries: number): number =>
  Math.min(D2C_INVOICE_DOCS.BACKOFF_MAX_MS, D2C_INVOICE_DOCS.RUN_MINUTES * 60_000 * 2 ** Math.max(0, tries - 1));

/** The try record after a failure; `notify` = mail now (the MAX_TRIES-th failure, once). */
export const afterFailure = (prev: InvoiceDocTry | undefined, error: string, now: number): { next: InvoiceDocTry; notify: boolean } => {
  const tries = (prev?.tries ?? 0) + 1;
  const done = tries >= D2C_INVOICE_DOCS.MAX_TRIES;
  return {
    next: { tries, nextAt: done ? null : new Date(now + backoffMs(tries)).toISOString(), error: error.slice(0, 300), failedNotified: done || prev?.failedNotified },
    notify: done && !prev?.failedNotified,
  };
};

/** May this invoice be tried now? (not given up, back-off over) */
export const dueNow = (t: InvoiceDocTry | undefined, now: number): boolean =>
  !t || (t.tries < D2C_INVOICE_DOCS.MAX_TRIES && (!t.nextAt || Date.parse(t.nextAt) <= now));

/** The facilities the attach runs for: its own list, else the auto inward list. */
export const attachFacilities = (): string[] => (env.d2c.invoiceAttach.facilities.length ? env.d2c.invoiceAttach.facilities : env.d2c.autoInward.facilities);

/** The mode: the shared guard, then the probe-confirmed PDF call, SINCE, the allow-list and Connect being possible. */
export const attachModeOf = (base: LiveMode, f: { pdfReady: boolean; since: string | null; facilities: string[]; unavailable: string | null }): LiveMode => {
  if (!base.live) return base;
  if (!f.pdfReady) return { live: false, reason: 'the invoice PDF call is not confirmed by the probe yet' };
  if (f.unavailable) return { live: false, reason: f.unavailable };
  if (!f.since || Number.isNaN(Date.parse(f.since))) return { live: false, reason: 'D2C_INVOICE_ATTACH_SINCE is not set' };
  if (!f.facilities.length) return { live: false, reason: 'no facility listed (D2C_INVOICE_ATTACH_FACILITIES / D2C_AUTO_INWARD_FACILITIES)' };
  return base;
};

export const currentAttachMode = (): LiveMode => attachModeOf(currentLiveMode('D2C_INVOICE_ATTACH_LIVE', env.d2c.invoiceAttach.liveFlag), {
  pdfReady: pdfSourceReady(), since: env.d2c.invoiceAttach.since, facilities: attachFacilities(), unavailable: unavailableReason(),
});

// ---- candidates -----------------------------------------------------------------------------------------------------

export interface AttachCandidate {
  id: string; uid: string; transferCode: string; inwardPoCode: string; invoiceNo: string; invoiceCode: string | null;
  shippingPackageCode: string; sender: string; receiving: string | null;
}

const candidateOf = (r: Record<string, unknown>): AttachCandidate => ({
  id: String(r.id), uid: String(r.uid), transferCode: String(r.transferCode), inwardPoCode: String(r.inward_po_code), invoiceNo: String(r.invoice_no),
  invoiceCode: (r.invoice_code as string | null) ?? null, shippingPackageCode: String(r.shipping_package_code), sender: String(r.sender),
  receiving: (r.receiving as string | null) ?? null,
});

const candidates = async (since: string | null, limit: number): Promise<AttachCandidate[]> => {
  const scope = testScopeSql(await readSettings());
  const sinceDate = since ? new Date(since) : null;
  const rows = await AppDataSource.query<Record<string, unknown>[]>(
    `SELECT i.id, i.po_uid uid, p.transferCode, i.inward_po_code, COALESCE(i.invoice_display_code, i.invoice_code) invoice_no, i.invoice_code,
            i.shipping_package_code, p.facility sender, i.receiving_facility_code receiving
       FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
      WHERE p.transferCode IS NOT NULL AND i.inward_po_state = ? AND i.inward_po_code IS NOT NULL
        AND COALESCE(i.invoice_display_code, i.invoice_code) IS NOT NULL AND COALESCE(i.package_status, '') <> ? AND p.facility IS NOT NULL
        ${sinceDate ? 'AND i.inward_po_requested_at >= ?' : ''}
        AND NOT EXISTS (SELECT 1 FROM ${TABLES.SHIPMENT_LOGS} l WHERE l.shipment_uid = i.po_uid AND l.action = ? AND l.field_name = ? AND l.new_value = i.inward_po_code)
        ${scope.sql}
      ORDER BY i.inward_po_requested_at, i.id LIMIT ?`,
    [R.CREATED, D2C_PACKAGE_STATUS.CANCELLED, ...(sinceDate ? [sinceDate] : []), SHIPMENT_LOG_ACTION.FIELD_CHANGED, D2C_INVOICE_DOCS.MARKER_FIELD, ...scope.args, limit],
  );
  return rows.map(candidateOf);
};

/**
 * Put PDF now (button): the chosen invoices, whatever made their inward PO (the tool, auto or by hand in Uniware) and
 * whenever (no SINCE, no allow-list, no back-off). Row: invoice id -> candidate, or why it cannot have a PDF.
 */
const candidatesByIds = async (ids: string[]): Promise<Map<string, AttachCandidate | string>> => {
  const valid = ids.filter((id) => /^\d{1,19}$/.test(id));
  const rows = valid.length ? await AppDataSource.query<Record<string, unknown>[]>(
    `SELECT i.id, i.po_uid uid, p.transferCode, i.inward_po_code, i.inward_po_state, COALESCE(i.invoice_display_code, i.invoice_code) invoice_no, i.invoice_code,
            i.shipping_package_code, i.package_status, p.facility sender, i.receiving_facility_code receiving
       FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
      WHERE p.transferCode IS NOT NULL AND i.id IN (?)`, [valid]) : [];
  const out = new Map<string, AttachCandidate | string>();
  for (const id of ids) {
    const r = rows.find((x) => String(x.id) === id);
    if (!r) out.set(id, `No invoice ${id} of an internal transfer`);
    else if (r.inward_po_state !== R.CREATED || !r.inward_po_code) out.set(id, 'no inward PO made for this invoice yet');
    else if (r.package_status === D2C_PACKAGE_STATUS.CANCELLED) out.set(id, 'package cancelled: no PDF (cancel the inward PO in Uniware)');
    else if (!r.invoice_no) out.set(id, 'no invoice number from Uniware yet');
    else if (!r.sender) out.set(id, 'the transfer has no sending warehouse');
    else out.set(id, candidateOf(r));
  }
  return out;
};

const writeMarker = (c: AttachCandidate, fileName: string, uploaded: boolean, by: Actor | null = null) => AppDataSource.transaction((m) => writeLogs(m, [{
  uid: c.uid, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: by ? SHIPMENT_LOG_SOURCE.TOOL_API : SHIPMENT_LOG_SOURCE.SYSTEM, field: D2C_INVOICE_DOCS.MARKER_FIELD,
  oldValue: null, newValue: c.inwardPoCode,
  remark: `${c.invoiceNo} | ${fileName} ${uploaded ? 'put on' : 'was already on'} inward PO ${c.inwardPoCode} in Uniware${by ? ' (Put PDF now)' : ''}`.slice(0, 4000),
}], randomUUID(), by?.id ?? null));

/**
 * One invoice: mint -> documents -> (PDF -> upload) -> marker. Throws UniwareSessionStale (with the login's obtainedAt)
 * / UniwareDocsThrottled / other. obtainedAt = the login that minted.
 */
const attachOne = async (c: AttachCandidate, api: UniwarePoster, by: Actor | null = null): Promise<{ outcome: 'attached' | 'already'; obtainedAt: string | null }> => {
  const fileName = D2C_INVOICE_DOCS.fileName(c.invoiceNo);
  const { cap, obtainedAt } = await withCookieSession(async () => {
    const login = await requireCookie();
    try {
      return { cap: await mintWithCookie(login.cookie, `PO-${c.inwardPoCode}`), obtainedAt: login.obtainedAt };
    } catch (err) {
      if (err instanceof UniwareSessionStale) err.obtainedAt = login.obtainedAt;
      throw err;
    }
  });
  const docs = await listDocuments(cap);
  let uploaded = false;
  if (!docs.some((d) => d.fileName === fileName)) {
    const pdf = await fetchInvoicePdf(api, { shippingPackageCode: c.shippingPackageCode, invoiceCode: c.invoiceCode, facility: c.sender });
    uploaded = await uploadDocument(cap, fileName, pdf);
  }
  await writeMarker(c, fileName, uploaded, by);
  return { outcome: uploaded ? 'attached' : 'already', obtainedAt };
};

// ---- the stale login mail (2026-12-14) ------------------------------------------------------------------------------

let waitingMemo: { at: number; n: number } | null = null;

/** Invoices the run would put a PDF on now (0 when the attach is not live); counted like the run, memoized WAITING_CACHE_MS. */
export const waitingPdfCount = async (): Promise<number> => {
  if (!currentAttachMode().live) return 0;
  const now = Date.now();
  if (waitingMemo && now - waitingMemo.at < D2C_INVOICE_DOCS.KEEPALIVE.WAITING_CACHE_MS) return waitingMemo.n;
  const rec = await readDocsRecord();
  const allowed = attachFacilities();
  const all = await candidates(env.d2c.invoiceAttach.since, D2C_INVOICE_DOCS.KEEPALIVE.WAITING_MAX);
  const n = all.filter((c) => facilityAllowed(c.receiving, allowed) && dueNow(rec.byInvoice[c.id], now)).length;
  waitingMemo = { at: now, n };
  return n;
};

/** "Press Connect Uniware" to D2C_AUTO_UNIWARE when due (login dead + PDFs waiting: once, then every REMIND_HOURS). */
export const notifyStaleIfDue = async (): Promise<void> => {
  const s = await readSession();
  if (!(s.stale || !s.enc)) return;
  const waiting = await waitingPdfCount();
  if (!staleMailDue(s, waiting, Date.now())) return;
  const text = [
    s.enc ? `The saved Uniware login stopped working${s.staleSince ? ` at ${s.staleSince}` : ''}.` : 'No Uniware login is saved.',
    `Last good use: ${s.lastOkAt ?? '-'}.`,
    `${waiting} invoice PDF(s) are waiting to be put on their inward POs.`,
    'Press Connect Uniware on D2C Transfers.',
  ].join('\n');
  if (await sendD2cAutoMail(`D2C: press Connect Uniware (${waiting} invoice PDFs are waiting)`, text)) await markStaleMailed(s.obtainedAt);
};

/** A stale answer: mark that login stale, then mail if due (never throws). */
const onStale = async (err: UniwareSessionStale): Promise<void> => {
  try {
    await markStale(err.obtainedAt ?? null);
    await notifyStaleIfDue();
  } catch (e) {
    logError(LOG_SOURCE.APP, `${LOG} could not mark the login stale`, e);
  }
};

// ---- one run --------------------------------------------------------------------------------------------------------

/** One attach run (inside the lock). */
export const runAttachOnce = async (o: { api?: UniwarePoster } = {}): Promise<InvoiceDocsRun> => {
  const mode = currentAttachMode();
  const rec = await readDocsRecord();
  const now = Date.now();
  const run: InvoiceDocsRun = {
    at: new Date(now).toISOString(), mode: mode.live ? 'live' : 'dry_run', reason: mode.reason, candidates: 0, attached: 0, alreadyThere: 0, errors: 0, stoppedBecause: null, notes: [],
  };
  const note = (s: string) => { if (run.notes.length < 20) run.notes.push(s.slice(0, 300)); };
  const allowed = attachFacilities();
  const all = await candidates(env.d2c.invoiceAttach.since, D2C_INVOICE_DOCS.MAX_PER_RUN * 3);
  const todo = all.filter((c) => (!mode.live || facilityAllowed(c.receiving, allowed)) && dueNow(rec.byInvoice[c.id], now)).slice(0, D2C_INVOICE_DOCS.MAX_PER_RUN);
  run.candidates = todo.length;
  if (!mode.live) {
    for (const c of todo) note(`would put ${D2C_INVOICE_DOCS.fileName(c.invoiceNo)} on ${c.inwardPoCode} (${c.transferCode})`);
    rec.lastRun = run;
    await saveDocsRecord(rec);
    return run;
  }
  const api = o.api ?? uniwareClient();
  let okLogin: string | null | undefined;
  for (const [n, c] of todo.entries()) {
    if (n > 0) await sleep(1_000);
    const fileName = D2C_INVOICE_DOCS.fileName(c.invoiceNo);
    try {
      const r = await attachOne(c, api);
      okLogin = r.obtainedAt;
      const uploaded = r.outcome === 'attached';
      delete rec.byInvoice[c.id];
      if (uploaded) run.attached++;
      else run.alreadyThere++;
      note(`${c.transferCode} ${c.invoiceNo}: ${uploaded ? 'put on' : 'already on'} ${c.inwardPoCode}`);
    } catch (err) {
      if (err instanceof UniwareSessionStale) {
        run.stoppedBecause = err.message;
        await onStale(err);
        break;
      }
      if (err instanceof UniwareDocsThrottled) {
        run.stoppedBecause = err.message;
        break;
      }
      const text = err instanceof Error ? err.message : String(err);
      const f = afterFailure(rec.byInvoice[c.id], text, Date.now());
      rec.byInvoice[c.id] = f.next;
      run.errors++;
      note(`${c.transferCode} ${c.invoiceNo}: ${text}`);
      if (f.notify) void sendD2cAutoMail(`D2C: invoice PDF not put on ${c.inwardPoCode}`, `After ${D2C_INVOICE_DOCS.MAX_TRIES} tries the invoice PDF ${fileName} could not be put on inward PO ${c.inwardPoCode} (${c.transferCode}): ${text}.\nPut it on by hand in Uniware.`);
    }
  }
  if (okLogin !== undefined) await markOk(okLogin).catch(() => undefined);
  // keep the record small: invoices that were given up on stay (red on the screen), the rest only while backing off
  rec.lastRun = run;
  await saveDocsRecord(rec);
  if (run.attached || run.errors || run.stoppedBecause) log.info(LOG_SOURCE.APP, `${LOG} ${JSON.stringify({ ...run, notes: undefined })}`);
  return run;
};

/** A run in one server at a time; busy = skipped. */
export const runInvoiceAttach = async (o: { api?: UniwarePoster } = {}): Promise<InvoiceDocsRun | null> => {
  try {
    return await withLock(D2C_INVOICE_DOCS.LOCK, () => runAttachOnce(o), 0);
  } catch (err) {
    if (err instanceof AppError && err.code === ERROR_CODES.INTRANSIT_BUSY) return null;
    throw err;
  }
};

let timer: NodeJS.Timeout | undefined;

/** The timer (server.ts). Always on: a dry run only counts until the live guard allows. */
export const startInvoiceAttach = (): { stop: () => void } => {
  let stopped = false;
  const tick = async () => {
    try {
      await runInvoiceAttach();
    } catch (err) {
      logError(LOG_SOURCE.APP, `${LOG} run failed (tried again next time)`, err);
    }
    if (!stopped) timer = setTimeout(() => void tick(), D2C_INVOICE_DOCS.RUN_MINUTES * 60_000);
  };
  timer = setTimeout(() => void tick(), D2C_INVOICE_DOCS.FIRST_DELAY_MS);
  const m = currentAttachMode();
  log.info(LOG_SOURCE.APP, `${LOG} timer on (every ${D2C_INVOICE_DOCS.RUN_MINUTES} min, ${m.live ? 'live' : `dry run: ${m.reason ?? ''}`})`);
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
};

// ---- Put PDF now (button, 2026-12-11) -------------------------------------------------------------------------------

export interface PdfResult {
  invoiceId: string; transferCode: string | null; invoiceNo: string | null; inwardPoCode: string | null;
  outcome: 'attached' | 'already' | 'failed' | 'skipped'; error: string | null;
}
export interface PdfJob {
  id: string; kind: 'invoice_pdf'; status: 'running' | 'done'; total: number; done: number; startedAt: string; finishedAt: string | null; results: PdfResult[];
}

const pdfJobs = new Map<string, PdfJob>();
const PDF_JOB_KEEP_MS = 60 * 60_000;
/** Wait this long for the timer's run (same lock) before giving up. */
const PDF_JOB_LOCK_WAIT_S = 600;

/** A Put-PDF job of this server, or null. */
export const pdfJob = (id: string): PdfJob | null => pdfJobs.get(id) ?? null;

/**
 * POST /d2c-transfers/invoice-pdfs { invoiceIds }: 202 + job. Only when this server may put PDFs on (the attach mode:
 * prod guard + D2C_INVOICE_ATTACH_LIVE ...); then each chosen invoice, one at a time, under the attach lock (never
 * together with the timer's run). A stale login stops the job (the rest skipped: press Connect Uniware).
 */
export const startPutPdfs = async (body: unknown, by: Actor, api?: UniwarePoster): Promise<PdfJob> => {
  const ids = invoiceIdsOf(body);
  if (ids.length > D2C_INVOICE_DOCS.MANUAL_MAX) throw appError(ERROR_CODES.D2C_TOO_MANY_INVOICES, D2C_INVOICE_DOCS.MANUAL_MAX);
  const mode = currentAttachMode();
  if (!mode.live) throw appError(ERROR_CODES.D2C_PDF_OFF, mode.reason ?? 'dry run');
  const found = await candidatesByIds(ids);
  const now = Date.now();
  for (const [id, j] of pdfJobs) if (j.finishedAt && Date.parse(j.finishedAt) < now - PDF_JOB_KEEP_MS) pdfJobs.delete(id);
  const job: PdfJob = { id: randomUUID(), kind: 'invoice_pdf', status: 'running', total: ids.length, done: 0, startedAt: new Date(now).toISOString(), finishedAt: null, results: [] };
  const todo: AttachCandidate[] = [];
  for (const id of ids) {
    const c = found.get(id);
    if (typeof c === 'string' || !c) {
      job.results.push({ invoiceId: id, transferCode: null, invoiceNo: null, inwardPoCode: null, outcome: 'skipped', error: c ?? 'not found' });
      job.done++;
    } else todo.push(c);
  }
  pdfJobs.set(job.id, job);
  const finish = () => {
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
  };
  if (!todo.length) {
    finish();
    return job;
  }
  const client = api ?? uniwareClient();
  void withLock(D2C_INVOICE_DOCS.LOCK, async () => {
    const rec = await readDocsRecord();
    let stopped: string | null = null;
    let okLogin: string | null | undefined;
    for (const [n, c] of todo.entries()) {
      const base = { invoiceId: c.id, transferCode: c.transferCode, invoiceNo: c.invoiceNo, inwardPoCode: c.inwardPoCode };
      if (stopped) {
        job.results.push({ ...base, outcome: 'skipped', error: stopped });
        job.done++;
        continue;
      }
      if (n > 0) await sleep(1_000);
      try {
        const r = await attachOne(c, client, by);
        okLogin = r.obtainedAt;
        job.results.push({ ...base, outcome: r.outcome, error: null });
        delete rec.byInvoice[c.id];
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (err instanceof UniwareSessionStale) {
          stopped = `${text}: press Connect Uniware, then try again`;
          await onStale(err);
        } else if (err instanceof UniwareDocsThrottled) stopped = `Uniware is busy (${text}): try again in a few minutes`;
        job.results.push({ ...base, outcome: 'failed', error: (stopped ?? text).slice(0, 300) });
      }
      job.done++;
    }
    if (okLogin !== undefined) await markOk(okLogin).catch(() => undefined);
    await saveDocsRecord(rec);
  }, PDF_JOB_LOCK_WAIT_S).catch((err: unknown) => {
    const text = err instanceof AppError && err.code === ERROR_CODES.INTRANSIT_BUSY ? 'the automatic run is busy: try again in a few minutes' : (err instanceof Error ? err.message : String(err));
    for (const c of todo) {
      if (job.results.some((r) => r.invoiceId === c.id)) continue;
      job.results.push({ invoiceId: c.id, transferCode: c.transferCode, invoiceNo: c.invoiceNo, inwardPoCode: c.inwardPoCode, outcome: 'failed', error: text.slice(0, 300) });
      job.done++;
    }
    logError(LOG_SOURCE.APP, `${LOG} Put PDF now job failed`, err);
  }).finally(finish);
  return job;
};

/** GET /d2c-transfers/invoice-docs: the last run + invoices given up / backing off (no secrets). */
export const invoiceDocsStatus = async () => {
  const rec = await readDocsRecord();
  const mode = currentAttachMode();
  return {
    mode: mode.live ? 'live' : 'dry_run', reason: mode.reason, lastRun: rec.lastRun,
    failing: Object.entries(rec.byInvoice).map(([invoiceId, t]) => ({ invoiceId, ...t, gaveUp: t.tries >= D2C_INVOICE_DOCS.MAX_TRIES })),
  };
};
