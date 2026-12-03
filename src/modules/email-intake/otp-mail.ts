import { gmail_v1 } from 'googleapis';
import { OTP_PORTALS, OtpPortal, OtpPortalKey } from '../../constants';
import { getGmail } from './gmail.client';
import { EmailHeaders, readParts, toHeaderMap } from './gmail-message';

/*
 * One-time codes mailed to the intake mailbox (env.gmail.mailbox), for robots that log in to a portal whose login
 * sends an OTP by email - Flipkart Seller Hub mails it to support@, which lands here (user, 2026-10-28).
 */

export interface OtpMail {
  /** Gmail search for the sender, e.g. 'from:noreply@rmo.flipkart.com'. */
  query: string;
  /** The code: group 1 of this, tried on the subject first, then the body. */
  pattern: RegExp;
  /** Only mails received at or after this time (ms) - the moment the portal was asked to send the code. */
  sentAfterMs: number;
  timeoutMs?: number;
  pollMs?: number;
}

const DEFAULT_TIMEOUT_MS = 3 * 60_000;
const DEFAULT_POLL_MS = 5_000;
// Gmail's after: filter is in whole seconds and mail clocks drift; internalDate decides precisely below.
const SEARCH_SLACK_S = 60;
const CLOCK_SLACK_MS = 15_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The code in a mail, or null: the subject is tried first, then the text body. */
export const otpFromMail = (subject: string, body: string, pattern: RegExp): string | null =>
  pattern.exec(subject)?.[1] ?? pattern.exec(body)?.[1] ?? null;

/**
 * Waits for the newest matching mail received after `sentAfterMs` and returns its code. The newest wins: a portal
 * shared by several people may mail more than one code, and only the last one sent is valid.
 */
export const waitForOtp = async (mail: OtpMail): Promise<string> => {
  const gmail = getGmail();
  const deadline = Date.now() + (mail.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const q = `${mail.query} after:${Math.floor(mail.sentAfterMs / 1000) - SEARCH_SLACK_S}`;
  for (;;) {
    const list = await gmail.users.messages.list({ userId: 'me', q, maxResults: 10 });
    let best: { at: number; code: string } | null = null;
    for (const m of list.data.messages ?? []) {
      if (!m.id) continue;
      const msg = await gmail.users.messages.get({ userId: 'me', id: m.id, format: 'full' });
      const at = Number(msg.data.internalDate ?? 0);
      if (at < mail.sentAfterMs - CLOCK_SLACK_MS || (best && at <= best.at)) continue;
      const code = otpFromMail(toHeaderMap(msg.data.payload?.headers).subject ?? '', readParts(msg.data.payload).body.text, mail.pattern);
      if (code) best = { at, code };
    }
    if (best) return best.code;
    if (Date.now() > deadline) throw new Error(`no OTP mail (${mail.query}) within ${Math.round((mail.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} s`);
    await sleep(mail.pollMs ?? DEFAULT_POLL_MS);
  }
};

// ---- vendor portals (B2B robots, moved from the lab ERP_OTP_LAB 2026-12-03) ------------------------------------------
//
// Zepto and Purplle codes come through the SupplyPo Google Group, so From is the group: the portal is told apart by its
// real address in X-Original-From / Reply-To (Purplle's X-Original-Sender is the recipient, not Purplle). Instamart's
// code is forwarded straight to the mailbox. A robot types a code only when exactly ONE code mail came after its click:
// two means a person asked at the same moment, and typing either could lock one of them out.

/** A mail reduced to what the OTP check needs. */
export interface OtpCandidate {
  receivedAtMs: number;
  headers: EmailHeaders;
  body: string;
}

export type OtpCheck = { ok: true; code: string } | { ok: false; reason: 'sender' | 'subject' | 'recipient' | 'no-code' };

const addressOf = (raw: string | undefined): string => {
  const v = (raw ?? '').trim();
  const m = /<([^>]+)>/.exec(v);
  return (m ? m[1] : v).trim().toLowerCase();
};

/** The portal's real address: X-Original-From and Reply-To first (the group keeps the portal there). */
export const portalSender = (h: EmailHeaders): string =>
  addressOf(h['x-original-from'] || h['reply-to'] || h['x-original-sender'] || h['from']);

/** Whether a mail is this portal's login code, and the code. `to`, when given, must be among the recipients. */
export const checkOtpMail = (mail: OtpCandidate, portal: OtpPortal, to?: string): OtpCheck => {
  if (!portal.senders.includes(portalSender(mail.headers))) return { ok: false, reason: 'sender' };
  const subject = mail.headers['subject'] ?? '';
  if (!portal.subject.test(subject)) return { ok: false, reason: 'subject' };
  if (to && !(mail.headers['to'] ?? '').toLowerCase().includes(to.toLowerCase())) return { ok: false, reason: 'recipient' };
  const code = portal.code.exec(mail.body)?.[1] ?? portal.code.exec(subject)?.[1];
  return code ? { ok: true, code } : { ok: false, reason: 'no-code' };
};

/** A robot's click and Gmail's receive time are both from synced clocks: only a little slack before the click. */
const PORTAL_CLOCK_SLACK_MS = 2_000;

export type PortalOtpPick = { code: string; receivedAtMs: number } | { conflict: number } | null;

/**
 * The code to type: the valid code mails received after `sentAfterMs` and inside the portal's validity at `nowMs`.
 * One -> its code; two or more different codes -> conflict (type none); none -> null.
 */
export const pickPortalOtp = (mails: OtpCandidate[], portal: OtpPortal, sentAfterMs: number, nowMs: number, to?: string): PortalOtpPick => {
  const valid = new Map<string, number>();
  for (const m of mails) {
    if (m.receivedAtMs < sentAfterMs - PORTAL_CLOCK_SLACK_MS) continue;
    if (nowMs - m.receivedAtMs > portal.validMs) continue;
    const r = checkOtpMail(m, portal, to);
    if (r.ok) valid.set(r.code, Math.max(valid.get(r.code) ?? 0, m.receivedAtMs));
  }
  if (valid.size > 1) return { conflict: valid.size };
  const [first] = [...valid.entries()];
  return first ? { code: first[0], receivedAtMs: first[1] } : null;
};

export interface WaitForPortalOtpOptions {
  /** The moment just before the robot pressed the button that sends the code (ms). */
  sentAfterMs: number;
  /** Only mails sent to this address (the portal login). */
  to?: string;
  timeoutMs?: number;
  pollMs?: number;
  /** For tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const portalOtpQuery = (portal: OtpPortal, sentAfterMs: number): string =>
  `${portal.query} after:${Math.floor(sentAfterMs / 1000) - SEARCH_SLACK_S}`;

/** The newest few candidate mails of one search (a code mail is always among the newest). */
const portalCandidates = async (gmail: gmail_v1.Gmail, q: string): Promise<OtpCandidate[]> => {
  const list = await gmail.users.messages.list({ userId: 'me', q, maxResults: 3 });
  const out: OtpCandidate[] = [];
  for (const { id } of list.data.messages ?? []) {
    if (!id) continue;
    const msg = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
    out.push({ receivedAtMs: Number(msg.data.internalDate ?? 0), headers: toHeaderMap(msg.data.payload?.headers), body: readParts(msg.data.payload).body.text });
  }
  return out;
};

/**
 * Waits for the portal's login code mailed after `sentAfterMs` (one try; the caller never asks for a second code in the
 * same build). Throws when none comes in time, or when two different codes came (a person logging in too).
 */
export const waitForPortalOtp = async (gmail: gmail_v1.Gmail, key: OtpPortalKey, o: WaitForPortalOtpOptions): Promise<string> => {
  const portal: OtpPortal = OTP_PORTALS[key];
  const now = o.now ?? Date.now;
  const wait = o.sleep ?? sleep;
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  const q = portalOtpQuery(portal, o.sentAfterMs);
  for (;;) {
    const pick = pickPortalOtp(await portalCandidates(gmail, q), portal, o.sentAfterMs, now(), o.to);
    if (pick && 'conflict' in pick) throw new Error(`${pick.conflict} ${portal.label} code mails came at once - a person may be logging in; not typed, the next build tries again`);
    if (pick) return pick.code;
    if (now() > deadline) throw new Error(`no ${portal.label} code mail within ${Math.round(timeoutMs / 1000)} s`);
    await wait(o.pollMs ?? DEFAULT_POLL_MS);
  }
};
