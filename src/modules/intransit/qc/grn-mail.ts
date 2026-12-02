import { QC_GRN_MAIL_DAYS, QC_GRN_MAILS } from '../../../constants';
import { GMAIL_UNITS } from '../../../constants/gmail-intake';
import { getGmail } from '../../email-intake/gmail.client';
import { downloadAttachments, readParts } from '../../email-intake/gmail-message';
import { gmailCall } from '../../email-intake/gmail-pace';
import { istDay } from '../input-store';
import { readQcFile } from './files';
import { grnHistory, mergeIntoHistory, QcWho } from './store';

/*
 * GRN reports that come by mail (2026-12-01/02, plan v2 "GRN mail readers"): Instamart's 30-day report, Blinkit's mail
 * per PO, BigBasket's mail per GRN - all to the intake mailbox (read-only Gmail scope). Each file's new mails (newer
 * than the last one merged into its history) are merged oldest first, so the newest mail wins; one new history
 * version per file. A mail whose attachment fails the column check is skipped and named in the result.
 */

export interface MailRead {
  file: string;
  /** New mails found / merged. */
  found: number;
  merged: number;
  rows: number | null;
  skipped: string[];
  error: string | null;
}

const MAX_MAILS = 300;

const listIds = async (q: string): Promise<string[]> => {
  const gmail = getGmail();
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const r = await gmailCall('messages.list', GMAIL_UNITS.MESSAGES_LIST, () => gmail.users.messages.list({ userId: 'me', q, maxResults: 100, pageToken }));
    ids.push(...(r.data.messages ?? []).map((m) => m.id).filter((id): id is string => !!id));
    pageToken = r.data.nextPageToken ?? undefined;
  } while (pageToken && ids.length < MAX_MAILS);
  return ids;
};

/** Read one file's new GRN mails into its history. */
const readOne = async (spec: (typeof QC_GRN_MAILS)[number], who: QcWho, log: (line: string) => void): Promise<MailRead> => {
  const out: MailRead = { file: spec.file, found: 0, merged: 0, rows: null, skipped: [], error: null };
  const gmail = getGmail();
  const since = (await grnHistory(spec.file))?.state.lastMailAt ?? 0;
  const ids = await listIds(`${spec.subject.map((p) => `subject:"${p}"`).join(' ')} has:attachment newer_than:${QC_GRN_MAIL_DAYS}d`);
  const mails: { id: string; at: number }[] = [];
  for (const id of ids) {
    const m = await gmailCall('messages.get', GMAIL_UNITS.MESSAGES_GET, () => gmail.users.messages.get({ userId: 'me', id, format: 'minimal' }));
    const at = Number(m.data.internalDate ?? 0);
    if (at > since) mails.push({ id, at });
  }
  mails.sort((a, b) => a.at - b.at);
  out.found = mails.length;
  const tables: { rows: string[][]; day: string }[] = [];
  let newest = 0;
  for (const mail of mails) {
    const m = await gmailCall('messages.get', GMAIL_UNITS.MESSAGES_GET, () => gmail.users.messages.get({ userId: 'me', id: mail.id, format: 'full' }));
    const files = await downloadAttachments(gmail, mail.id, readParts(m.data.payload ?? undefined).attachments, spec.attachment);
    const day = istDay(mail.at);
    let used = false;
    for (const f of files) {
      const t = readQcFile(spec.file, new Uint8Array(f.content));
      if (t.problems.length) {
        out.skipped.push(`${day} ${f.filename}: ${t.problems.join('; ')}`);
        continue;
      }
      tables.push({ rows: t.rows, day });
      used = true;
    }
    if (!files.length) out.skipped.push(`${day}: no attachment like ${spec.attachment.source}`);
    if (used) out.merged++;
    newest = Math.max(newest, mail.at);
  }
  if (newest) {
    const r = await mergeIntoHistory(spec.file, tables, who, 'mail', newest);
    out.rows = r.rows;
  }
  log(`  ${spec.file}: ${out.found} new mail(s), ${out.merged} merged${out.rows !== null ? ` - history ${out.rows} rows` : ''}${out.skipped.length ? ` (${out.skipped.length} skipped)` : ''}`);
  return out;
};

/** Every GRN mail source; a source that fails is reported, the others go on. */
export const readGrnMails = async (who: QcWho, log: (line: string) => void): Promise<MailRead[]> => {
  const out: MailRead[] = [];
  for (const spec of QC_GRN_MAILS) {
    try {
      out.push(await readOne(spec, who, log));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`  ${spec.file}: mails NOT read - ${msg} (the history as it is is used)`);
      out.push({ file: spec.file, found: 0, merged: 0, rows: null, skipped: [], error: msg.slice(0, 500) });
    }
  }
  return out;
};
