import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../../config/data-source';
import { D2C_LIMITS, D2C_STAGE, SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, TABLES } from '../../../constants';
import { OPEN_SALE_KEPT, OPEN_SALE_MAIL } from '../../../constants/d2c-open-sale';
import { peekReferences, todayIst } from '../reference';
import { readSettings } from '../settings';
import { groupOfRemark } from '../stage';
import { cancelDraftLocked, insertTransfers } from '../transfers.service';
import { D2cMasters, loadMasters, ProposedTransfer, validateRows } from '../validate';
import { OpenSaleLine } from './parse';
import { DraftGroup, groupKeyOfName, groupsOf, MailFacts, rowsOf } from './rows';
import { upToText } from './trust';

/*
 * One Open Sale sheet -> drafts (plan v2 s.3-4, R2 grouping 2026-12-09). Lines with only an SKU / qty problem are
 * skipped and listed; a problem with the sender, location, channel or route fails the whole draft (its earlier draft
 * is kept). The newest mail replaces earlier mail drafts that are still drafts, never had Create SO pressed and were
 * never touched by a person; an earlier draft that is kept gets an overlap note on the new one.
 * Live: one transaction, the earlier drafts' rows locked FIRST (uid order), then the transfer-code and ref-serial rows
 * (insertTransfers), so no lock cycle with the screens. Dry run: reads only.
 */

/** Line-level fields: a problem there drops the line, not the draft. */
const LINE_FIELDS = new Set(['skuCode', 'qty']);

export interface EarlierDraft { uid: string; code: string; key: string | null; soState: string | null }

export interface ApplyResult {
  transfers: { uid: string | null; code: string | null; reference: string; sender: string; location: string; remark: string; lines: number; units: number; priority: string }[];
  problems: { row: number; sku: string; sender: string; location: string; message: string }[];
  notes: { row: number; sku: string; location: string; note: string }[];
  cancelled: { code: string; replacedBy: string }[];
  kept: { code: string; why: string }[];
  counts: { lines: number; units: number; transfers: number; linesSkipped: number; draftsSkipped: number; cancelled: number; kept: number };
}

/** Mail drafts still in draft: their `created` log is source system with an OpenSale group. */
export const earlierDrafts = async (q: Pick<EntityManager, 'query'> = AppDataSource.manager): Promise<EarlierDraft[]> => {
  const rows = await q.query<{ uid: string | number; code: string; remark: string | null; soState: string | null }[]>(
    `SELECT p.uid, p.transferCode code, c.remark, p.soState
       FROM ${TABLES.MASTER_PURCHASE_ORDERS} p
       JOIN ${TABLES.SHIPMENT_LOGS} c ON c.shipment_uid = p.uid AND c.action = ? AND c.source = ? AND c.remark LIKE ?
      WHERE p.transferCode IS NOT NULL AND p.transferStage = ?
      ORDER BY p.uid`,
    [SHIPMENT_LOG_ACTION.CREATED, SHIPMENT_LOG_SOURCE.SYSTEM, `%| group ${OPEN_SALE_MAIL.GROUP_PREFIX}%`, D2C_STAGE.DRAFT],
  );
  return rows.map((r) => ({ uid: String(r.uid), code: r.code, key: groupKeyOfName(groupOfRemark(r.remark)), soState: r.soState }));
};

/** Earlier drafts touched by a person (any log row with a user). */
const editedOf = async (q: Pick<EntityManager, 'query'>, uids: string[], forShare: boolean): Promise<Set<string>> => {
  if (!uids.length) return new Set();
  const rows = await q.query<{ uid: string | number }[]>(
    `SELECT DISTINCT shipment_uid uid FROM ${TABLES.SHIPMENT_LOGS} WHERE shipment_uid IN (?) AND user_id IS NOT NULL${forShare ? ' FOR SHARE' : ''}`,
    [uids],
  );
  return new Set(rows.map((r) => String(r.uid)));
};

/**
 * What happens to each earlier draft. NEW = this mail makes a draft for its key; FAILED = this mail has the key but
 * its draft failed; anything else is ABSENT. Untouched + NEW|ABSENT -> cancel; untouched + FAILED -> kept.
 */
export const pickReplacements = (
  earlier: EarlierDraft[], edited: Set<string>, newKeys: Set<string>, failedKeys: Set<string>,
): { cancel: EarlierDraft[]; kept: (EarlierDraft & { why: string })[] } => {
  const cancel: EarlierDraft[] = [];
  const kept: (EarlierDraft & { why: string })[] = [];
  for (const e of earlier) {
    if (e.soState) kept.push({ ...e, why: OPEN_SALE_KEPT.SO_TRIED });
    else if (edited.has(e.uid)) kept.push({ ...e, why: OPEN_SALE_KEPT.EDITED });
    else if (e.key && failedKeys.has(e.key) && !newKeys.has(e.key)) kept.push({ ...e, why: OPEN_SALE_KEPT.LANE_FAILED });
    else cancel.push(e);
  }
  return { cancel, kept };
};

/** masters.open without the drafts about to be cancelled (they are not "open" any more). */
export const withoutOpen = (m: D2cMasters, codes: string[]): D2cMasters => {
  if (!codes.length) return m;
  const drop = new Set(codes);
  const open = new Map<string, string[]>();
  for (const [k, list] of m.open) {
    const left = list.filter((c) => !drop.has(c));
    if (left.length) open.set(k, left);
  }
  return { ...m, open };
};

interface Split { groups: DraftGroup[]; failed: Set<string>; skipped: Map<string, number>; problems: ApplyResult['problems'] }

/** Pass 1: drop bad lines; a draft-level problem fails the whole draft. */
export const splitLines = (groups: DraftGroup[], facts: MailFacts, m: D2cMasters): Split => {
  const outcome = validateRows(rowsOf(groups, facts), m);
  const byRow = new Map(outcome.rows.map((r) => [r.row, r]));
  const failed = new Set<string>();
  const skipped = new Map<string, number>();
  const problems: ApplyResult['problems'] = [];
  const kept: DraftGroup[] = [];
  for (const g of groups) {
    const res = g.lines.map((l) => ({ l, errs: byRow.get(l.row)?.errors ?? [] }));
    const draftErr = res.find((x) => x.errs.some((e) => !LINE_FIELDS.has(e.field)));
    const push = (l: OpenSaleLine, message: string) => problems.push({ row: l.row, sku: l.sku, sender: g.sender, location: g.location, message });
    if (draftErr) {
      failed.add(g.key);
      const msg = draftErr.errs.filter((e) => !LINE_FIELDS.has(e.field)).map((e) => e.message).join('; ');
      for (const { l } of res) push(l, `whole draft skipped: ${msg}`);
      continue;
    }
    const good = res.filter((x) => !x.errs.length).map((x) => x.l);
    for (const x of res.filter((y) => y.errs.length)) push(x.l, x.errs.map((e) => e.message).join('; '));
    if (!good.length) {
      failed.add(g.key);
      continue;
    }
    if (good.length < g.lines.length) skipped.set(g.key, g.lines.length - good.length);
    kept.push({ ...g, lines: good });
  }
  return { groups: kept, failed, skipped, problems: problems.slice(0, OPEN_SALE_MAIL.MAX_PROBLEMS) };
};

/** Pass 2: the proposed transfers of the kept drafts, each with its reference tag. */
const proposalsOf = (split: Split, facts: MailFacts, m: D2cMasters, extra: Map<string, string[]>): ProposedTransfer[] => {
  const outcome = validateRows(rowsOf(split.groups, facts, split.skipped, extra), m);
  const bad = outcome.rows.filter((r) => r.errors.length);
  if (bad.length) throw new Error(`Open Sale: row ${bad[0].row} still invalid after pass 1: ${bad[0].errors.map((e) => e.message).join('; ')}`);
  const tagOf = new Map(split.groups.map((g) => [g.group, g.tag]));
  return outcome.transfers.map((t) => ({ ...t, refTag: tagOf.get(t.group ?? '') ?? 'NA' }));
};

const overlapNotes = (kept: (EarlierDraft & { why: string })[], newKeys: Set<string>): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  for (const k of kept) {
    if (!k.key || !newKeys.has(k.key) || k.why === OPEN_SALE_KEPT.LANE_FAILED) continue;
    out.set(k.key, [...(out.get(k.key) ?? []), `Earlier ${k.code} kept (${k.why}): check overlap.`]);
  }
  return out;
};

const summary = (split: Split): Omit<ApplyResult, 'transfers' | 'cancelled' | 'kept' | 'counts'> => ({
  problems: split.problems,
  notes: split.groups.flatMap((g) => g.lines.filter((l) => l.note).map((l) => ({ row: l.row, sku: l.sku, location: g.location, note: l.note }))),
});

const countsOf = (lines: OpenSaleLine[], split: Split, r: Pick<ApplyResult, 'transfers' | 'cancelled' | 'kept'>, allGroups: number): ApplyResult['counts'] => ({
  lines: lines.length,
  units: split.groups.reduce((n, g) => n + g.lines.reduce((u, l) => u + (Number(l.qty) || 0), 0), 0),
  transfers: r.transfers.length,
  linesSkipped: split.problems.length,
  draftsSkipped: allGroups - split.groups.length,
  cancelled: r.cancelled.length,
  kept: r.kept.length,
});

/** Applies (live) or previews (dry run) one sheet. */
export const applyOpenSale = async (
  lines: OpenSaleLine[], facts: MailFacts, o: { live: boolean; batchId: string; fileUrl: string | null },
): Promise<ApplyResult> => {
  const settings = await readSettings();
  const today = todayIst();
  const all = groupsOf(lines, facts);
  const loaded = await loadMasters(lines.map((l) => l.sku), settings, today);
  const earlier = await earlierDrafts();
  const candidates = earlier.filter((e) => !e.soState);
  // the mail runs with every live facility (the guard already refuses test-only servers for live writes)
  const masters = withoutOpen({ ...loaded, testOnly: false }, candidates.map((c) => c.code));
  const split = splitLines(all, facts, masters);
  const newKeys = new Set(split.groups.map((g) => g.key));
  const draftOf = (t: ProposedTransfer) => split.groups.find((g) => g.group === t.group) as DraftGroup;
  const units = (t: ProposedTransfer) => t.lines.reduce((n, l) => n + l.qty, 0);

  if (!o.live) {
    const edited = await editedOf(AppDataSource.manager, candidates.map((c) => c.uid), false);
    const pick = pickReplacements(earlier, edited, newKeys, split.failed);
    const proposals = proposalsOf(split, facts, masters, overlapNotes(pick.kept, newKeys));
    const refs = await peekReferences(proposals.map((t) => ({ prefix: t.prefix as string, poDate: t.poDate as string, type: t.type as string, tag: t.refTag })), settings, today);
    const transfers = proposals.map((t, i) => {
      const g = draftOf(t);
      return { uid: null, code: null, reference: refs[i], sender: g.sender, location: g.location, remark: g.remark, lines: t.lines.length, units: units(t), priority: g.priority };
    });
    const cancelled = pick.cancel.map((c) => ({ code: c.code, replacedBy: `would be replaced (Open Sale mail up to ${upToText(facts.upTo)})` }));
    const kept = pick.kept.map((k) => ({ code: k.code, why: k.why }));
    return { ...summary(split), transfers, cancelled, kept, counts: countsOf(lines, split, { transfers, cancelled, kept }, all.length) };
  }

  return AppDataSource.transaction(async (m) => {
    // 1. earlier drafts locked first, uid order; re-checked under the lock
    const uids = candidates.map((c) => c.uid);
    const locked = uids.length
      ? await m.query<{ uid: string | number; transferStage: string | null; soState: string | null }[]>(
        `SELECT uid, transferStage, soState FROM ${TABLES.MASTER_PURCHASE_ORDERS} WHERE uid IN (?) ORDER BY uid FOR UPDATE`, [uids],
      )
      : [];
    const still = new Map(locked.map((r) => [String(r.uid), r]));
    // a candidate that left draft meanwhile is no longer ours to decide; one that got Create SO is kept
    const live = earlier.flatMap((e) => {
      if (e.soState) return [e];
      const r = still.get(e.uid);
      if (!r || r.transferStage !== D2C_STAGE.DRAFT) return [];
      return [r.soState ? { ...e, soState: r.soState } : e];
    });
    // 2. touched by a person?
    const edited = await editedOf(m, live.filter((e) => !e.soState).map((e) => e.uid), true);
    const pick = pickReplacements(live, edited, newKeys, split.failed);
    // 3. new drafts, then the cancels
    const proposals = proposalsOf(split, facts, masters, overlapNotes(pick.kept, newKeys));
    const created = await insertTransfers(m, proposals, { source: SHIPMENT_LOG_SOURCE.SYSTEM, batchId: o.batchId, userId: null, fileUrl: o.fileUrl, today });
    const codeByKey = new Map<string, string>();
    created.forEach((c, i) => {
      const g = draftOf(proposals[i]);
      codeByKey.set(g.key, c.transferCode);
    });
    const cancelled: ApplyResult['cancelled'] = [];
    for (const c of pick.cancel) {
      const by = (c.key && codeByKey.get(c.key)) || `Open Sale mail up to ${upToText(facts.upTo)}`;
      const reason = `Replaced by ${by}`.slice(0, D2C_LIMITS.REASON_MAX);
      await cancelDraftLocked(m, { uid: c.uid, transferStage: D2C_STAGE.DRAFT }, { reason, batchId: o.batchId, userId: null, source: SHIPMENT_LOG_SOURCE.SYSTEM });
      cancelled.push({ code: c.code, replacedBy: by });
    }
    const transfers = created.map((c, i) => {
      const g = draftOf(proposals[i]);
      return { uid: c.uid, code: c.transferCode, reference: c.reference, sender: g.sender, location: g.location, remark: g.remark, lines: proposals[i].lines.length, units: units(proposals[i]), priority: g.priority };
    });
    const kept = pick.kept.map((k) => ({ code: k.code, why: k.why }));
    return { ...summary(split), transfers, cancelled, kept, counts: countsOf(lines, split, { transfers, cancelled, kept }, all.length) };
  });
};
