import crypto from 'node:crypto';
import { env } from '../../config/env';
import { REPUNCH_TEXT, REPUNCH_TICKET_TTL_SECONDS } from '../../constants/d2c-repunch';

/*
 * Precheck tickets (2026-12-17, port of Abhiraj's ticket.py): makes "run the checks, then repunch" enforced. Precheck
 * signs EXACTLY the codes it approved, with the reason and each code's list date, for 30 minutes and for the person who
 * ran it; the run refuses anything else. So 5 checked codes cannot become 500, and an old ticket cannot be reused under
 * a LATER list date to slip past the newer-order guard. Signed with AUTH_SECRET (as the session).
 * What it cannot catch: a person typing a dishonest list date. The audit rows (who, when, which date) cover that.
 */

export class TicketError extends Error {}

const b64 = (buf: Buffer) => buf.toString('base64url');
const secret = (): string => {
  if (!env.auth.secret) throw new TicketError(REPUNCH_TEXT.TICKET_INVALID);
  return env.auth.secret;
};
const sign = (raw: string) => b64(crypto.createHmac('sha256', secret()).update(raw).digest());

/** Python json.dumps(sort_keys=True, separators=(',', ':')) for the plain values used here. */
const canonical = (v: unknown): string => {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
};

/** Bound to WHAT was approved: sorted codes (paste order does not matter), the reason, every code's list date. */
const digest = (codes: readonly string[], reason: string | null | undefined, cutoffs: ReadonlyMap<string, number | null>): string => {
  const sorted = [...codes].sort();
  const payload = { codes: sorted, reason: (reason ?? '').trim(), cutoffs: Object.fromEntries(sorted.map((c) => [c, cutoffs.get(c) ?? null])) };
  return crypto.createHash('sha256').update(canonical(payload)).digest('hex');
};

const person = (email: string | null | undefined) => (email ?? '').trim().toLowerCase() || null;

export const issueTicket = (codes: readonly string[], reason: string | null | undefined, cutoffs: ReadonlyMap<string, number | null>, requestedBy: string | null | undefined, nowMs = Date.now(), ttlSeconds = REPUNCH_TICKET_TTL_SECONDS): string => {
  const body = { n: codes.length, d: digest(codes, reason, cutoffs), exp: Math.floor(nowMs / 1000) + ttlSeconds, by: person(requestedBy) };
  const raw = b64(Buffer.from(canonical(body)));
  return `${raw}.${sign(raw)}`;
};

/** Throws TicketError unless the ticket covers exactly this run: same codes, reason, dates, person, not expired. */
export const verifyTicket = (ticket: string | null | undefined, codes: readonly string[], reason: string | null | undefined, cutoffs: ReadonlyMap<string, number | null>, requestedBy: string | null | undefined, nowMs = Date.now()): true => {
  if (!ticket || !ticket.includes('.')) throw new TicketError(REPUNCH_TEXT.TICKET_MISSING);
  const dot = ticket.lastIndexOf('.');
  const raw = ticket.slice(0, dot);
  const sig = Buffer.from(ticket.slice(dot + 1));
  const expect = Buffer.from(sign(raw));
  if (sig.length !== expect.length || !crypto.timingSafeEqual(sig, expect)) throw new TicketError(REPUNCH_TEXT.TICKET_INVALID);
  let body: { n?: number; d?: string; exp?: number; by?: string | null };
  try { body = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as typeof body; } catch { throw new TicketError(REPUNCH_TEXT.TICKET_UNREADABLE); }
  if ((body.exp ?? 0) < nowMs / 1000) throw new TicketError(REPUNCH_TEXT.TICKET_EXPIRED(REPUNCH_TICKET_TTL_SECONDS / 60));
  const who = person(requestedBy);
  if (body.by && who && body.by !== who) throw new TicketError(REPUNCH_TEXT.TICKET_OTHER_PERSON(body.by, who));
  if (digest(codes, reason, cutoffs) !== body.d) throw new TicketError(REPUNCH_TEXT.TICKET_OTHER_LIST(codes.length, body.n ?? 'a different set'));
  return true;
};
