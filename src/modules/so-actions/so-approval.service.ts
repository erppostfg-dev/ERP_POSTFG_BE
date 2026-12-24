import { AppDataSource } from '../../config/data-source';
import {
  ERROR_CODES, LOG_SOURCE, PO_TEAM, REVIEW_SUBMISSION_STATUS, REVIEW_SUBMISSION_TYPE, SO_ACTION, SO_NOTIFY, SO_PART,
  SO_PART_ROLE, SO_REMIND, SO_STAGE, SoAction, SoApproval, SoPart, SoStageInfo,
} from '../../constants';
import { env } from '../../config/env';
import { logError } from '../../utils/classify-error';
import { PoReviewSubmission, PoUpload, ReviewFixes } from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { approveRepunch, rejectDecision } from '../po-review/po-review-repunch.service';
import { bumpReview } from '../po-review/po-review.live';
import { peopleWithRoles } from '../po-working/opw-planning';
import { approveCancel, returnSoRequest, soActionOf } from './so-cancel.service';
import { approversOf, assertMayDecide, bell, coptPeople, Decider, mayPutback, partNames, partsFor, pendingParts, readStage } from './so-stage';
import { uniwareStateOf } from './so-state';

/*
 * Re-punch v2 step 1 (2026-12-23): deciding a sale order cancel / re-punch part by part (constants/so-actions.ts).
 *   decideSo   approve the parts this person may decide; parts still open = the request waits (bell to them + the
 *              requester); the last part = the order is read again in Uniware: blocked now -> the request closes
 *              ('returned'); moved to a stage that needs another manager -> that part is added and waits; else the
 *              cancel / re-punch runs as before (approveCancel / approveRepunch).
 *   rejectSo   any open-part approver (or a backup) rejects the whole request.
 * Requests made before step 1 have no approval record: one Operations part (+ COPT, as they used to decide them).
 */

const LOG = '[so-approval]';
const WHAT: Record<SoAction, string> = { cancel: 'Cancel', repunch: 'Re-punch' };

interface Loaded { s: PoReviewSubmission; action: SoAction; approval: SoApproval; code: string; poUid: string; po: string; legacy: boolean }

const legacyApproval = (): SoApproval => ({
  stage: { source: SO_STAGE.SOURCE.SYNC, readAt: new Date().toISOString(), soStatus: null, packages: [], parts: [SO_PART.OPS], facility: null },
  parts: [{ part: SO_PART.OPS, status: 'pending', byId: null, by: null, at: null, remark: null }], reason: null, reasonLabel: null,
});

const load = async (id: string): Promise<Loaded> => {
  const s = await AppDataSource.getRepository(PoReviewSubmission).findOneBy({ id, type: REVIEW_SUBMISSION_TYPE.APPROVAL });
  const action = soActionOf(s?.fixes);
  if (!s || !action) throw appError(ERROR_CODES.SUBMISSION_NOT_FOUND, id);
  if (s.status !== REVIEW_SUBMISSION_STATUS.PENDING) throw appError(ERROR_CODES.SUBMISSION_NOT_PENDING, id, s.status);
  const f = s.fixes as ReviewFixes;
  const code = f.cancel?.fromCode ?? f.repunch?.fromCode ?? '';
  const poUid = f.cancel?.fromPoUid ?? f.repunch?.fromPoUid ?? '';
  return { s, action, approval: f.approval ?? legacyApproval(), code, poUid, po: s.poNumber ?? '', legacy: !f.approval };
};

/** Old requests (no approval record): the COPT team may still decide them, as before step 1. */
const assertLegacyOrStage = async (x: Loaded, who: Decider & { poTeam?: string | null }): Promise<SoPart[]> => {
  if (x.legacy && who.poTeam === PO_TEAM.COPT) return pendingParts(x.approval);
  return assertMayDecide(x.approval, who);
};

/** Write the approval record (only fixes.approval changes); inside a lock so two managers never overwrite each other. */
const saveApproval = async (id: string, next: (a: SoApproval) => SoApproval): Promise<SoApproval> => {
  let out: SoApproval | null = null;
  await AppDataSource.transaction(async (m) => {
    const s = await m.getRepository(PoReviewSubmission).findOne({ where: { id, type: REVIEW_SUBMISSION_TYPE.APPROVAL }, lock: { mode: 'pessimistic_write' } });
    if (!s) throw appError(ERROR_CODES.SUBMISSION_NOT_FOUND, id);
    if (s.status !== REVIEW_SUBMISSION_STATUS.PENDING) throw appError(ERROR_CODES.SUBMISSION_NOT_PENDING, id, s.status);
    const f = s.fixes as ReviewFixes;
    out = next(f.approval ?? legacyApproval());
    await m.getRepository(PoReviewSubmission).save({ ...s, fixes: { ...f, approval: out } });
  });
  return out as unknown as SoApproval;
};

const approve = (a: SoApproval, parts: SoPart[], who: Decider, remark: string | null): SoApproval => ({
  ...a,
  parts: a.parts.map((p) => (p.status === 'pending' && parts.includes(p.part) ? { ...p, status: 'approved', byId: who.id, by: who.email, at: new Date().toISOString(), remark } : p)),
});

const opsManagers = () => peopleWithRoles([SO_PART_ROLE.ops]);
/** The requester's link: the portal for a request asked there (null = portal in the email), else Processed. */
const reqLink = (x: Loaded): string | null => (x.approval.portal ? null : SO_STAGE.PROCESSED_LINK);
/** Decided: the requester, COPT and the Operations Managers hear it. */
const tellAll = async (x: Loaded, text: string, actor: number) => {
  if (x.s.submittedBy) await bell([x.s.submittedBy], text, reqLink(x), actor);
  await bell([...(await coptPeople()), ...(await opsManagers())].filter((id) => id !== x.s.submittedBy), text, SO_STAGE.PROCESSED_LINK, actor);
};

export interface SoDecision { status: string; submissionId: string; approvedParts: SoPart[]; waitingFor: SoPart[]; saleOrderCode?: string; uniware?: string }

/** Approve the parts this person may decide; the last part runs the cancel / re-punch. */
export const decideSo = async (id: string, who: Decider & { poTeam?: string | null }, remark?: string): Promise<SoDecision> => {
  const x = await load(id);
  const mine = await assertLegacyOrStage(x, who);
  const what = WHAT[x.action];
  const left = pendingParts(x.approval).filter((p) => !mine.includes(p));
  if (left.length) {
    await saveApproval(id, (a) => approve(a, mine, who, remark ?? null));
    const text = SO_NOTIFY.PART_DONE(what, x.code, partNames(mine), who.email, partNames(left));
    for (const p of left) await bell(await approversOf(p, x.approval.stage.facility), text, SO_STAGE.LINK, who.id);
    await bell(x.s.submittedBy ? [x.s.submittedBy] : [], text, reqLink(x), who.id);
    log.info(LOG_SOURCE.APP, `${LOG} request ${id}: ${partNames(mine)} approved by ${who.email}; waiting for ${partNames(left)}`);
    bumpReview();
    return { status: REVIEW_SUBMISSION_STATUS.PENDING, submissionId: id, approvedParts: mine, waitingFor: left };
  }

  // the last part: is the order still where it was? (no hold call by POST FG: the warehouse may have moved on)
  let finalStage: SoStageInfo | null = null;
  if (!x.legacy) {
    const stage = await readStage(x.code, x.approval.stage.facility, await uniwareStateOf(x.poUid, x.code));
    finalStage = stage.info;
    if (stage.blocked) {
      await bell(x.s.submittedBy ? [x.s.submittedBy] : [], SO_NOTIFY.RETURNED(what, x.code, stage.blocked), reqLink(x), who.id);
      return returnSoRequest(id, appError(ERROR_CODES.SO_STAGE_BLOCKED, x.code, stage.blocked));
    }
    const done = x.approval.parts.filter((p) => p.status === 'approved').map((p) => p.part).concat(mine);
    const added = stage.info.parts.filter((p) => !done.includes(p));
    if (added.length) {
      // the same person may decide the new part too (e.g. an admin): approved at once, else it waits for its manager
      const mineNow = await partsFor({ ...x.approval, stage: stage.info, parts: added.map((part) => ({ part, status: 'pending' as const, byId: null, by: null, at: null, remark: null })) }, who);
      if (mineNow.length !== added.length) {
        await saveApproval(id, (a) => {
          const next = approve(a, mine, who, remark ?? null);
          return { ...next, stage: stage.info, parts: [...next.parts, ...added.map((part) => ({ part, status: 'pending' as const, byId: null, by: null, at: null, remark: null }))] };
        });
        const text = SO_NOTIFY.MOVED(what, x.code, partNames(added));
        for (const p of added) await bell(await approversOf(p, stage.info.facility), text, SO_STAGE.LINK, who.id);
        await bell(x.s.submittedBy ? [x.s.submittedBy] : [], text, reqLink(x), who.id);
        log.info(LOG_SOURCE.APP, `${LOG} request ${id}: order moved in Uniware, now also waits for ${partNames(added)}`);
        bumpReview();
        return { status: REVIEW_SUBMISSION_STATUS.PENDING, submissionId: id, approvedParts: mine, waitingFor: added };
      }
      mine.push(...added);
    }
  }

  const by = { id: who.id, email: who.email };
  // PM point 8 + follow-up 2: a CSV never downloaded is simply replaced (nothing to cancel in Uniware); downloaded but
  // never seen there = the new CSV + a warning not to upload the old file
  const up = await AppDataSource.getRepository(PoUpload).findOne({ select: { id: true, csvDownloadedAt: true }, where: { id: x.s.uploadId } });
  const oldCsvTaken = !!up?.csvDownloadedAt && !(await uniwareStateOf(x.poUid, x.code)).seen;
  const result: { saleOrderCode?: string | null; switched?: boolean; switchFallback?: string } = x.action === SO_ACTION.CANCEL ? await approveCancel(id, by, remark) : await approveRepunch(id, by, remark);
  // step 3: picking had started and the old code is cancelled = the warehouse puts the picked stock back
  const picked = !!finalStage?.parts.includes(SO_PART.WAREHOUSE) && !result.switched;
  const facility = finalStage?.facility ?? x.approval.stage.facility;
  // the record shows who approved each part (the request is decided now: a plain update)
  const s = await AppDataSource.getRepository(PoReviewSubmission).findOneBy({ id });
  if (s?.fixes) {
    const a = s.fixes.approval ?? legacyApproval();
    const putback = picked ? { facility, packages: (finalStage?.packages ?? []).filter((p) => SO_STAGE.WAREHOUSE_PACKAGES.includes(p.status)).map((p) => p.code), doneById: null, doneBy: null, doneAt: null } : null;
    await AppDataSource.getRepository(PoReviewSubmission).save({ ...s, fixes: { ...s.fixes, approval: { ...approve(a, pendingParts(a), who, remark ?? null), ...(putback ? { putback } : {}) } } });
  }
  const sw = s?.fixes?.repunch?.switchFacility;
  const text = (result.switched && sw ? SO_NOTIFY.SWITCHED(x.code, sw.from, sw.to, who.email) : SO_NOTIFY.APPROVED(what, x.code, who.email) + (result.switchFallback ? SO_NOTIFY.SWITCH_FALLBACK(result.switchFallback) : ''))
    + (oldCsvTaken && !result.switched ? SO_NOTIFY.OLD_CSV(x.code) : '');
  await tellAll(x, text, who.id);
  if (picked) await bell(await approversOf(SO_PART.WAREHOUSE, facility), SO_NOTIFY.PUTBACK(x.code, facility ?? ''), SO_STAGE.LINK, who.id);
  return { ...result, status: REVIEW_SUBMISSION_STATUS.APPROVED, submissionId: id, approvedParts: mine, waitingFor: [], saleOrderCode: result.saleOrderCode ?? undefined };
};

/** Step 3: POST /approvals/po-reviews/:id/putback-done: the Warehouse Manager of that warehouse (or a backup) ticks it. */
export const putbackDone = async (id: string, who: Decider): Promise<{ submissionId: string; doneAt: string; doneBy: string }> => {
  const s0 = await AppDataSource.getRepository(PoReviewSubmission).findOneBy({ id, type: REVIEW_SUBMISSION_TYPE.APPROVAL });
  const pb = s0?.fixes?.approval?.putback;
  if (!s0 || !pb || pb.doneAt) throw appError(ERROR_CODES.SO_PUTBACK_NOT_OPEN, id);
  if (!(await mayPutback(who, pb.facility))) throw appError(ERROR_CODES.NOT_PUTBACK_PERSON);
  const at = new Date().toISOString();
  let code = '';
  await AppDataSource.transaction(async (m) => {
    const s = await m.getRepository(PoReviewSubmission).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
    const a = s?.fixes?.approval;
    if (!s || !a?.putback || a.putback.doneAt) throw appError(ERROR_CODES.SO_PUTBACK_NOT_OPEN, id);
    code = s.fixes?.cancel?.fromCode ?? s.fixes?.repunch?.fromCode ?? '';
    await m.getRepository(PoReviewSubmission).save({ ...s, fixes: { ...s.fixes, approval: { ...a, putback: { ...a.putback, doneById: who.id, doneBy: who.email, doneAt: at } } } });
  });
  await bell([...(await coptPeople()), ...(await opsManagers())], SO_NOTIFY.PUTBACK_DONE(code, who.email), SO_STAGE.LINK, who.id);
  log.info(LOG_SOURCE.APP, `${LOG} request ${id}: put back of ${code} ticked by ${who.email}`);
  bumpReview();
  return { submissionId: id, doneAt: at, doneBy: who.email };
};

/** Reject the whole request (any open part's approver, or a backup). */
export const rejectSo = async (id: string, remark: string, who: Decider & { poTeam?: string | null }) => {
  const x = await load(id);
  await assertLegacyOrStage(x, who);
  const out = await rejectDecision(id, remark, { id: who.id, email: who.email });
  await tellAll(x, SO_NOTIFY.REJECTED(WHAT[x.action], x.code, who.email, remark), who.id);
  return out;
};

// ---- reminder (step 2, PM follow-up 3 default) -------------------------------------------------------------------------

/** One reminder to the open parts' approvers when a request waits over SO_REMIND.HOURS; marked so it goes once. */
export const remindWaiting = async (now = new Date()): Promise<number> => {
  const due = new Date(now.getTime() - SO_REMIND.HOURS * 3_600_000);
  const list = await AppDataSource.getRepository(PoReviewSubmission).find({ where: { type: REVIEW_SUBMISSION_TYPE.APPROVAL, status: REVIEW_SUBMISSION_STATUS.PENDING } });
  let sent = 0;
  for (const s of list) {
    const f = s.fixes;
    const a = f?.approval;
    const action = soActionOf(f);
    if (!a || !action || a.remindedAt || s.submittedAt > due) continue;
    const code = f.cancel?.fromCode ?? f.repunch?.fromCode ?? '';
    for (const p of pendingParts(a)) {
      await bell(await approversOf(p, a.stage.facility), SO_NOTIFY.REMIND(WHAT[action], code, s.poNumber ?? '', SO_REMIND.HOURS, partNames([p])), SO_STAGE.LINK);
    }
    await AppDataSource.getRepository(PoReviewSubmission).save({ ...s, fixes: { ...f, approval: { ...a, remindedAt: now.toISOString() } } });
    sent += 1;
  }
  if (sent) log.info(LOG_SOURCE.APP, `${LOG} reminded ${sent} waiting request(s)`);
  return sent;
};

/** server.ts: the reminder check every SO_REMIND.CHECK_MINUTES. Not on a laptop. */
export const startSoReminders = (): { stop: () => void } | undefined => {
  if (env.laptopMode) return undefined;
  const t = setInterval(() => void remindWaiting().catch((err) => logError(LOG_SOURCE.APP, `${LOG} reminder round failed`, err)), SO_REMIND.CHECK_MINUTES * 60_000);
  return { stop: () => clearInterval(t) };
};
