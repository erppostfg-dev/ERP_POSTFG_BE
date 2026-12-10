import { createHash } from 'crypto';
import { D2C_LIMITS, d2cOpenSaleRefTag, IST_OFFSET_MS } from '../../../constants';
import { OPEN_SALE_MAIL } from '../../../constants/d2c-open-sale';
import { RawRow } from '../validate';
import { OpenSaleLine } from './parse';
import { upToText, upToToken } from './trust';

/*
 * Sheet lines -> upload rows (plan v2 s.2-3 + R2 decision A, 2026-12-09): ONE draft per From + To + Remark. Its group
 * name `OpenSale <ddMonyyyy> <SENDER>-><Location> #<remark key>` also finds it again when the next mail comes; its
 * reference is <prefix>|<PO date>|<NN>|<first two letters of the remark> (refTag, set after validation). Pure.
 */

/** Lower case, spaces squashed: 'OpenSale  SuperUrgent ' -> 'opensale superurgent'. */
export const remarkKeyOf = (remark: string): string => (remark ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** The remark key as it goes into a group name: at most 24 letters, a short hash of the whole key when longer. */
export const groupRemarkPart = (key: string): string =>
  key.length <= 24 ? key : `${key.slice(0, 24)}~${createHash('sha1').update(key).digest('hex').slice(0, 6)}`;

/** `sender>location` lower case: the lane of a pair. */
export const laneOf = (sender: string, location: string): string => `${sender.trim().toLowerCase()}>${location.trim().toLowerCase()}`;

/** `sender>location>#part`: one draft. */
export const groupKeyOf = (sender: string, location: string, remark: string): string =>
  `${laneOf(sender, location)}>#${groupRemarkPart(remarkKeyOf(remark))}`;

/** The group name of a draft. */
export const groupNameOf = (upTo: string, sender: string, location: string, remark: string): string =>
  `${OPEN_SALE_MAIL.GROUP_PREFIX}${upToToken(upTo)} ${sender.trim()}->${location.trim()} #${groupRemarkPart(remarkKeyOf(remark))}`;

/**
 * The draft key of an earlier mail draft's group name, or null when it is not one. Old names (before 2026-12-09,
 * no '#') read with an empty remark part.
 */
export const groupKeyOfName = (group: string | null): string | null => {
  const m = /^OpenSale \S+ (.+?)->(.+?)(?: #(.*))?$/.exec((group ?? '').trim());
  if (!m) return null;
  return `${laneOf(m[1], m[2])}>#${(m[3] ?? '').trim()}`;
};

export interface MailFacts {
  /** "up to" day of the subject (YYYY-MM-DD). */
  upTo: string;
  /** Gmail internalDate (ms). */
  receivedAt: number;
}

/** The PO date: the mail's day in India. */
export const poDateOf = (receivedAt: number): string => new Date(receivedAt + IST_OFFSET_MS).toISOString().slice(0, 10);

const recvText = (ms: number): string => {
  const d = new Date(ms + IST_OFFSET_MS);
  const mon = d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  return `${String(d.getUTCDate()).padStart(2, '0')} ${mon} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

/** The Remarks of one draft, built from its kept lines; cut to REMARKS_MAX. */
export const remarksOf = (lines: OpenSaleLine[], facts: MailFacts, skipped: number, extra: string[] = []): string => {
  const remark = lines[0]?.remark.trim() || 'no remark';
  const head = `Open Sale mail up to ${upToText(facts.upTo)} (recv ${recvText(facts.receivedAt)}). ${lines.length} ${remark} line${lines.length === 1 ? '' : 's'}${skipped ? ` (${skipped} skipped)` : ''}.`;
  const notes = lines.filter((l) => l.note).map((l) => `${l.sku} ${l.note}`);
  const parts = [head, ...extra];
  let text = parts.join(' ');
  if (notes.length) {
    const room = D2C_LIMITS.REMARKS_MAX - text.length - ' MWH to close first: '.length;
    let shown = '';
    let n = 0;
    for (const note of notes) {
      const next = shown ? `${shown}; ${note}` : note;
      const tail = ` ... +${notes.length - n - 1} more (see Open Sale mail log)`;
      if (next.length + (n + 1 < notes.length ? tail.length : 0) > room) break;
      shown = next;
      n++;
    }
    text += ` MWH to close first: ${shown}${n < notes.length ? ` ... +${notes.length - n} more (see Open Sale mail log)` : ''}`;
  }
  return text.length > D2C_LIMITS.REMARKS_MAX ? `${text.slice(0, D2C_LIMITS.REMARKS_MAX - 3)}...` : text;
};

export interface DraftGroup {
  key: string;
  lane: string;
  group: string;
  sender: string;
  location: string;
  remark: string;
  tag: string;
  priority: string;
  lines: OpenSaleLine[];
}

/** Lines -> drafts, in the order their first line comes. */
export const groupsOf = (lines: OpenSaleLine[], facts: MailFacts): DraftGroup[] => {
  const out = new Map<string, DraftGroup>();
  for (const l of lines) {
    const key = groupKeyOf(l.sender, l.location, l.remark);
    let g = out.get(key);
    if (!g) {
      const urgent = remarkKeyOf(l.remark) === OPEN_SALE_MAIL.URGENT_REMARK;
      g = {
        key, lane: laneOf(l.sender, l.location), group: groupNameOf(facts.upTo, l.sender, l.location, l.remark), sender: l.sender.trim(),
        location: l.location.trim(), remark: l.remark.trim(), tag: d2cOpenSaleRefTag(l.remark.trim()),
        priority: urgent ? OPEN_SALE_MAIL.PRIORITY_URGENT : OPEN_SALE_MAIL.PRIORITY_NORMAL, lines: [],
      };
      out.set(key, g);
    }
    g.lines.push(l);
  }
  return [...out.values()];
};

/** Upload rows of the drafts. `skipped` / `extra` by group key (lines dropped, overlap notes). */
export const rowsOf = (
  groups: DraftGroup[], facts: MailFacts, skipped: Map<string, number> = new Map(), extra: Map<string, string[]> = new Map(),
): RawRow[] => {
  const poDate = poDateOf(facts.receivedAt);
  return groups.flatMap((g) => {
    const remarks = remarksOf(g.lines, facts, skipped.get(g.key) ?? 0, extra.get(g.key) ?? []);
    const channel = OPEN_SALE_MAIL.CHANNEL_BY_SENDER[g.sender.toUpperCase()] ?? OPEN_SALE_MAIL.CHANNEL;
    const uniwareChannel = OPEN_SALE_MAIL.UNIWARE_CHANNEL_BY_LANE[`${g.sender.toUpperCase()}>${g.location}`] ?? '';
    return g.lines.map((l): RawRow => ({
      row: l.row, channel, location: g.location, poDate, sender: g.sender, uniwareChannel, priority: g.priority, group: g.group,
      poNumber: '', type: OPEN_SALE_MAIL.TYPE, expiry: '', skuCode: l.sku, skuName: l.name, qty: l.qty, remarks,
    }));
  });
};
