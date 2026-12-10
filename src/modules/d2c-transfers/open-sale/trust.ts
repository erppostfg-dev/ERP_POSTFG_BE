import { OPEN_SALE_MAIL } from '../../../constants/d2c-open-sale';

/*
 * Which Open Sale mails are used (plan v2 s.1): the subject must match, the From address must be on the trusted list,
 * and Gmail's own check of the mail must not say spf=fail or dmarc=fail. Only the FIRST Authentication-Results header
 * written by mx.google.com counts: headers further down could have been written by anyone (toHeaderMap keeps the last
 * copy, so the raw list is read here). X-Original-Sender / Reply-To are never used: they can be typed by the sender.
 */

type Header = { name?: string | null; value?: string | null };

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The address in a From header, lower case: 'Sadaquat <S.H@x.com>' -> 's.h@x.com'. */
export const fromAddress = (from: string | null | undefined): string => {
  const s = (from ?? '').trim();
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(s) ?? /([^\s<>"',;]+@[^\s<>"',;]+)/.exec(s);
  return (m?.[1] ?? '').toLowerCase();
};

export const isTrusted = (address: string): boolean => OPEN_SALE_MAIL.TRUSTED_SENDERS.includes(address.trim().toLowerCase());

/** One header by name from the raw list: the first copy. */
export const firstHeader = (headers: Header[] | undefined, name: string): string | null => {
  const h = (headers ?? []).find((x) => (x.name ?? '').toLowerCase() === name.toLowerCase());
  return h?.value ?? null;
};

/** Gmail's own Authentication-Results: the first such header whose authserv-id is mx.google.com, else null. */
export const gmailAuth = (headers: Header[] | undefined): string | null => {
  for (const h of headers ?? []) {
    if ((h.name ?? '').toLowerCase() !== 'authentication-results') continue;
    const v = (h.value ?? '').trim();
    if (v.toLowerCase().startsWith(OPEN_SALE_MAIL.AUTH_SERVER)) return v;
  }
  return null;
};

/** Why the auth result refuses the mail (spf=fail or dmarc=fail), else null. No header at all is accepted. */
export const authRefusal = (auth: string | null): string | null => {
  if (!auth) return null;
  const a = auth.toLowerCase();
  if (/\bdmarc=fail\b/.test(a)) return 'Gmail says dmarc=fail';
  if (/\bspf=fail\b/.test(a)) return 'Gmail says spf=fail';
  return null;
};

/** The "up to" date of a subject as YYYY-MM-DD, or null when the subject is not an Open Sale mail. */
export const upToOf = (subject: string | null | undefined): string | null => {
  const m = OPEN_SALE_MAIL.SUBJECT.exec(subject ?? '');
  if (!m) return null;
  const [d, mon, y] = m[1].trim().split(/\s+/);
  const mo = MONTHS.indexOf(mon.slice(0, 3).toLowerCase());
  if (mo < 0) return null;
  const t = new Date(Date.UTC(Number(y), mo, Number(d)));
  if (t.getUTCDate() !== Number(d) || t.getUTCMonth() !== mo) return null;
  return t.toISOString().slice(0, 10);
};

/** 2026-12-08 -> '08 Dec 2026' (the Remarks and the record). */
export const upToText = (day: string): string => {
  const [y, mo, d] = day.split('-');
  const m = MONTHS[Number(mo) - 1];
  return `${d} ${m.charAt(0).toUpperCase()}${m.slice(1)} ${y}`;
};

/** 2026-12-08 -> '08Dec2026' (the group name). */
export const upToToken = (day: string): string => upToText(day).replace(/\s+/g, '');
