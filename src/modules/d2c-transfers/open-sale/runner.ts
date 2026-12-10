import { createHash, randomUUID } from 'crypto';
import { gmail_v1 } from 'googleapis';
import { env } from '../../../config/env';
import { D2C_LIMITS, ERROR_CODES, MAIL_LIST } from '../../../constants';
import { OPEN_SALE_MAIL, OPEN_SALE_MODE, OPEN_SALE_STATUS, OpenSaleStatus } from '../../../constants/d2c-open-sale';
import { GMAIL_UNITS } from '../../../constants/gmail-intake';
import { LOG_SOURCE } from '../../../constants/logging';
import { AppError } from '../../../utils/AppError';
import { logError } from '../../../utils/classify-error';
import { runJob } from '../../../utils/log-call';
import { log } from '../../../utils/logger';
import { getGmail } from '../../email-intake/gmail.client';
import { downloadAttachments, readParts } from '../../email-intake/gmail-message';
import { gmailCall } from '../../email-intake/gmail-pace';
import { s3UrlOfKey, writeS3File } from '../../email-intake/s3-mirror.service';
import { withLock } from '../../intransit/s3/lock';
import { sendToList } from '../../mail/mail-lists.service';
import { flushChanges } from '../../po-overview/po-overview.live';
import { uploadKey } from '../upload.service';
import { applyOpenSale } from './apply.service';
import { entryOf, OpenSaleEntry, OpenSaleRecord, readRecord, saveRecord, withEntry } from './ledger';
import { currentMode } from './mode';
import { parseOpenSale } from './parse';
import { authRefusal, firstHeader, fromAddress, gmailAuth, isTrusted, upToOf, upToText } from './trust';

/*
 * The Open Sale mail run (plan v2 s.1): every POLL_MINUTES, in one server at a time (withLock, no wait), the intake
 * mailbox is searched (read-only scope) for new Open Sale mails. Only the newest trusted one is used; older ones of the
 * same run, a repeated file and an older report are recorded and left. Gmail is read with metadata only, except the one
 * mail used (its attachment). The body is never read.
 */

const LOG = '[d2c-open-sale]';

export interface RunResult { looked: number; entries: OpenSaleEntry[]; skipped: string | null }

type Meta = { id: string; at: number; from: string; subject: string; headers: gmail_v1.Schema$MessagePartHeader[] };

const listIds = async (gmail: gmail_v1.Gmail, q: string): Promise<string[]> => {
  const r = await gmailCall('messages.list', GMAIL_UNITS.MESSAGES_LIST, () =>
    gmail.users.messages.list({ userId: 'me', q, maxResults: OPEN_SALE_MAIL.MAX_MAILS }));
  return (r.data.messages ?? []).map((m) => m.id).filter((id): id is string => !!id);
};

const metaOf = async (gmail: gmail_v1.Gmail, id: string): Promise<Meta> => {
  const r = await gmailCall('messages.get', GMAIL_UNITS.MESSAGES_GET, () =>
    gmail.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: [...OPEN_SALE_MAIL.HEADERS] }));
  const headers = r.data.payload?.headers ?? [];
  return { id, at: Number(r.data.internalDate ?? 0), from: firstHeader(headers, 'From') ?? '', subject: firstHeader(headers, 'Subject') ?? '', headers };
};

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The mail to the D2C Open Sale list (never in the background of the run's result). */
const notify = (e: OpenSaleEntry): void => {
  const upTo = e.upTo ? upToText(e.upTo) : '?';
  const lines: string[] = [];
  if (e.status === OPEN_SALE_STATUS.APPLIED || e.status === OPEN_SALE_STATUS.DRY_RUN) {
    const c = e.counts;
    lines.push(e.status === OPEN_SALE_STATUS.DRY_RUN ? `DRY RUN (${e.modeReason ?? ''}): nothing was saved.` : 'Drafts made on D2C Transfers (press Create SO to send them).');
    if (c) lines.push(`${c.transfers} draft(s), ${c.units} units; ${c.linesSkipped} line(s) skipped, ${c.cancelled} earlier draft(s) replaced, ${c.kept} kept.`);
    for (const t of e.transfers) lines.push(`- ${t.code ?? '(new)'} ${t.reference}: ${t.sender} -> ${t.location}, ${t.remark || 'no remark'}, ${t.lines} SKUs / ${t.units} units, ${t.priority}`);
    for (const p of e.problems.slice(0, 30)) lines.push(`  skipped row ${p.row} ${p.sku}: ${p.message}`);
    for (const k of e.kept) lines.push(`  kept ${k.code}: ${k.why}`);
  } else {
    lines.push(`The Open Sale mail was not used: ${e.reason ?? e.status}.`);
  }
  const url = `${env.auth.redirectUrl.replace(/\/+$/, '')}${OPEN_SALE_MAIL.NOTIFY_LINK}`;
  const text = lines.join('\n');
  void sendToList(MAIL_LIST.D2C_OPEN_SALE, {
    subject: OPEN_SALE_MAIL.NOTIFY_SUBJECT(upTo), text: `${text}\n\n${url}`, html: `<pre>${esc(text)}</pre><p><a href="${url}">${url}</a></p>`,
  }).catch((err: unknown) => logError(LOG_SOURCE.MAIL, `${LOG} notify mail not sent`, err));
};

/** Uses one trusted mail: attachment -> sheet -> drafts (or a dry run). */
const useMail = async (gmail: gmail_v1.Gmail, meta: Meta, rec: OpenSaleRecord, dryRunAsked: boolean): Promise<OpenSaleEntry> => {
  const mode = currentMode(dryRunAsked);
  const upTo = upToOf(meta.subject);
  const e = entryOf({ gmailId: meta.id, receivedAt: new Date(meta.at).toISOString(), from: fromAddress(meta.from), upTo, mode: mode.mode, modeReason: mode.reason });
  const refuse = (reason: string, status: OpenSaleStatus = OPEN_SALE_STATUS.REFUSED): OpenSaleEntry => ({ ...e, status, reason });
  const auth = authRefusal(gmailAuth(meta.headers));
  if (auth) return refuse(auth);
  if (!upTo) return refuse('the "up to" date in the subject is not a date');
  const last = rec.lastApplied;
  if (last && meta.at <= Date.parse(last.receivedAt)) return refuse(`older than the mail already used (${last.receivedAt})`, OPEN_SALE_STATUS.OLDER);
  if (last && upTo < last.upTo) return refuse(`report up to ${upToText(upTo)} is older than the one used (up to ${upToText(last.upTo)})`, OPEN_SALE_STATUS.OLDER_REPORT);

  const full = await gmailCall('messages.get', GMAIL_UNITS.MESSAGES_GET, () => gmail.users.messages.get({ userId: 'me', id: meta.id, format: 'full' }));
  const files = await downloadAttachments(gmail, meta.id, readParts(full.data.payload ?? undefined).attachments, OPEN_SALE_MAIL.ATTACHMENT);
  if (files.length !== 1) return refuse(files.length ? `${files.length} Open Sale attachments (one expected)` : 'no Open Sale .xlsx attached');
  const file = files[0];
  const sha256 = createHash('sha256').update(file.content).digest('hex');
  const withFile = { ...e, fileName: file.filename, sha256 };
  if (last && sha256 === last.sha256) return { ...withFile, status: OPEN_SALE_STATUS.DUPLICATE_FILE, reason: 'same file as the mail already used' };
  const sheet = parseOpenSale(new Uint8Array(file.content), D2C_LIMITS.UPLOAD_MAX_ROWS);
  if (sheet.error) return { ...withFile, status: OPEN_SALE_STATUS.REFUSED, reason: sheet.error };

  const live = mode.mode === OPEN_SALE_MODE.LIVE;
  const batchId = randomUUID();
  let fileUrl: string | null = null;
  if (live && env.s3.enabled) {
    fileUrl = s3UrlOfKey(uploadKey(batchId, file.filename));
    await writeS3File(fileUrl, file.content);
  }
  const r = await applyOpenSale(sheet.lines, { upTo, receivedAt: meta.at }, { live, batchId, fileUrl });
  if (!r.transfers.length && !r.cancelled.length) {
    return { ...withFile, ...r, batchId, fileUrl, status: OPEN_SALE_STATUS.REFUSED, reason: 'no line could be used (see skipped lines)' };
  }
  if (live) void flushChanges();
  return { ...withFile, ...r, batchId, fileUrl, status: live ? OPEN_SALE_STATUS.APPLIED : OPEN_SALE_STATUS.DRY_RUN, reason: live ? null : mode.reason };
};

/** One run: new mails since the last check. */
export const runOpenSaleOnce = async (o: { dryRunAsked?: boolean } = {}): Promise<RunResult> => {
  const gmail = getGmail();
  let rec = await readRecord();
  const startedAt = Date.now();
  const sinceMs = rec.lastCheckAt ? Date.parse(rec.lastCheckAt) - 86_400_000 : startedAt - OPEN_SALE_MAIL.LOOKBACK_DAYS * 86_400_000;
  const ids = (await listIds(gmail, `${OPEN_SALE_MAIL.QUERY} after:${Math.floor(sinceMs / 1000)}`)).filter((id) => o.dryRunAsked || !rec.seen.includes(id));
  const mark = !o.dryRunAsked;
  const metas: Meta[] = [];
  for (const id of ids) metas.push(await metaOf(gmail, id));
  const entries: OpenSaleEntry[] = [];
  const trusted: Meta[] = [];
  for (const m of metas) {
    if (!upToOf(m.subject)) continue;
    const from = fromAddress(m.from);
    if (!isTrusted(from)) {
      rec = { ...rec, ignored: [{ gmailId: m.id, from, at: new Date(m.at).toISOString() }, ...rec.ignored.filter((x) => x.gmailId !== m.id)].slice(0, OPEN_SALE_MAIL.KEEP_IGNORED), seen: mark ? [...rec.seen, m.id].slice(-OPEN_SALE_MAIL.KEEP_SEEN) : rec.seen };
      continue;
    }
    trusted.push(m);
  }
  trusted.sort((a, b) => b.at - a.at);
  const mode = currentMode(o.dryRunAsked);
  // only the newest; the rest of this run are older
  for (const m of trusted.slice(1)) {
    const e = { ...entryOf({ gmailId: m.id, receivedAt: new Date(m.at).toISOString(), from: fromAddress(m.from), upTo: upToOf(m.subject), mode: mode.mode, modeReason: mode.reason }), status: OPEN_SALE_STATUS.OLDER, reason: 'a newer Open Sale mail came in the same check' };
    rec = withEntry(rec, e, mark);
    entries.push(e);
  }
  if (trusted[0]) {
    const m = trusted[0];
    let e: OpenSaleEntry;
    try {
      e = await useMail(gmail, m, rec, !!o.dryRunAsked);
    } catch (err) {
      logError(LOG_SOURCE.APP, `${LOG} mail ${m.id} failed`, err);
      e = { ...entryOf({ gmailId: m.id, receivedAt: new Date(m.at).toISOString(), from: fromAddress(m.from), upTo: upToOf(m.subject), mode: mode.mode, modeReason: mode.reason }), status: OPEN_SALE_STATUS.FAILED, reason: (err instanceof Error ? err.message : String(err)).slice(0, 500) };
    }
    rec = withEntry(rec, e, mark);
    if (e.status === OPEN_SALE_STATUS.APPLIED && e.upTo && e.sha256 && e.batchId) {
      rec = { ...rec, lastApplied: { gmailId: e.gmailId, receivedAt: e.receivedAt, upTo: e.upTo, sha256: e.sha256, batchId: e.batchId } };
    }
    entries.push(e);
    const firstFailure = !o.dryRunAsked && e.status === OPEN_SALE_STATUS.FAILED && !rec.failedNotified.includes(e.gmailId);
    if (firstFailure) rec = { ...rec, failedNotified: [...rec.failedNotified, e.gmailId].slice(-OPEN_SALE_MAIL.KEEP_SEEN) };
    const tell: string[] = [OPEN_SALE_STATUS.APPLIED, OPEN_SALE_STATUS.DRY_RUN, OPEN_SALE_STATUS.REFUSED, OPEN_SALE_STATUS.OLDER_REPORT];
    // a Dry run pressed by hand only shows the result on the page, no mail (user, 2026-12-10)
    if (!o.dryRunAsked && (tell.includes(e.status) || firstFailure)) notify(e);
  }
  rec = { ...rec, lastCheckAt: mark ? new Date(startedAt).toISOString() : rec.lastCheckAt, lastError: null };
  await saveRecord(rec);
  return { looked: metas.length, entries, skipped: null };
};

/** A run in one server at a time; a busy lock = skipped (another server has it). */
export const runOpenSaleMail = async (o: { dryRunAsked?: boolean; trigger: 'timer' | 'manual' }): Promise<RunResult> => {
  try {
    return await withLock(OPEN_SALE_MAIL.LOCK, () => runJob('d2c-open-sale-mail', () => runOpenSaleOnce(o), { trigger: o.trigger }), 0);
  } catch (err) {
    if (err instanceof AppError && err.code === ERROR_CODES.INTRANSIT_BUSY) {
      log.info(LOG_SOURCE.APP, `${LOG} another server is running it: skipped`);
      return { looked: 0, entries: [], skipped: 'another server is running it' };
    }
    const rec = await readRecord().catch(() => null);
    if (rec) await saveRecord({ ...rec, lastError: (err instanceof Error ? err.message : String(err)).slice(0, 500) }).catch(() => undefined);
    throw err;
  }
};

let timer: NodeJS.Timeout | undefined;

/** The timer (server.ts): off unless D2C_OPEN_SALE_MAIL_ENABLED=true. Writes only when the live guard allows. */
export const startOpenSaleMail = (): { stop: () => void } | undefined => {
  if (!env.d2c.openSaleMail.enabled) {
    log.info(LOG_SOURCE.APP, `${LOG} timer off (D2C_OPEN_SALE_MAIL_ENABLED is not true)`);
    return undefined;
  }
  let stopped = false;
  const tick = async () => {
    try {
      await runOpenSaleMail({ trigger: 'timer' });
    } catch (err) {
      logError(LOG_SOURCE.APP, `${LOG} run failed (tried again next time)`, err);
    }
    if (!stopped) timer = setTimeout(() => void tick(), OPEN_SALE_MAIL.POLL_MINUTES * 60_000);
  };
  timer = setTimeout(() => void tick(), OPEN_SALE_MAIL.FIRST_DELAY_MS);
  const m = currentMode();
  log.info(LOG_SOURCE.APP, `${LOG} timer on (every ${OPEN_SALE_MAIL.POLL_MINUTES} min, ${m.mode}${m.reason ? `: ${m.reason}` : ''})`);
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
};
