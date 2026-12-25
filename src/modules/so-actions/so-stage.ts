import { In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import {
  APPROVER_ROLES, ERROR_CODES, LOG_SOURCE, PO_TEAM, SO_ACTION, SO_NOTIFY, SO_PART, SO_PART_LABEL, SO_PART_ROLE, SO_STAGE, USER_STATUS,
  SoAction, SoApproval, SoPart, SoReason, SoStageInfo,
} from '../../constants';
import { MasterFacility, User, UserFacility } from '../../entities';
import { appError } from '../../utils/AppError';
import { logError } from '../../utils/classify-error';
import { sendMail } from '../mail/mailer.service';
import { sendSystemNotices } from '../notices/notices.service';
import { getSoSettings } from './so-settings';
import { peopleWithRoles } from '../po-working/opw-planning';
import { readSaleOrder, SoDetail } from '../po-uniware-sync/sale-order';
import { poUniwareClient, UniwarePoster } from '../po-uniware-sync/uniware-client';
import { SoUniwareState } from './so-state';

/*
 * Re-punch v2 step 1 (2026-12-23, constants/so-actions.ts SO_STAGE): the order's stage in Uniware decides who approves.
 *   stageOf       PURE: a saleorder/get answer -> blocked (why) or the parts to approve (ops / warehouse / both).
 *   readStage     the live read (read only); a laptop, the sync switched off or Uniware not answering -> the PO sync's last
 *                 answer (po_uniware_state), marked source 'sync'.
 *   partsFor      which open parts this person may decide (admin / developer: all).
 *   notify*       bells (app notices) to the approvers, COPT, the requester and the Operations Managers.
 */

const LOG = '[so-stage]';

export interface StageResult { info: SoStageInfo; blocked: string | null }

const now = () => new Date().toISOString();

/** PURE. `so` null = the code is not in Uniware (never uploaded / created): nothing to stop, Operations decides. */
export const stageOf = (so: SoDetail | null, facility: string | null, readAt = now()): StageResult => {
  if (!so) return { info: { source: SO_STAGE.SOURCE.NONE, readAt, soStatus: null, packages: [], parts: [SO_PART.OPS], facility }, blocked: null };
  const packages = so.packages.map((p) => ({ code: p.code, status: p.status }));
  const info = (parts: SoPart[]): SoStageInfo => ({ source: SO_STAGE.SOURCE.LIVE, readAt, soStatus: so.status, packages, parts, facility });
  if (SO_STAGE.BLOCKED_ORDER.includes(so.status)) return { info: info([]), blocked: `the sale order is ${so.status} in Uniware` };
  // already cancelled in Uniware: nothing to stop there; closing / re-punching it is an Operations decision
  if (so.status === SO_STAGE.CANCELLED) return { info: info([SO_PART.OPS]), blocked: null };
  const live = so.packages.filter((p) => !SO_STAGE.IGNORED_PACKAGES.includes(p.status));
  const late = live.find((p) => !SO_STAGE.OPS_PACKAGES.includes(p.status) && !SO_STAGE.WAREHOUSE_PACKAGES.includes(p.status));
  if (late) return { info: info([]), blocked: `package ${late.code} is ${late.status || 'in an unknown state'} in Uniware` };
  if (!live.length) return { info: info([so.status === SO_STAGE.PROCESSING ? SO_PART.WAREHOUSE : SO_PART.OPS]), blocked: null };
  const parts: SoPart[] = [];
  if (live.some((p) => SO_STAGE.OPS_PACKAGES.includes(p.status))) parts.push(SO_PART.OPS);
  if (live.some((p) => SO_STAGE.WAREHOUSE_PACKAGES.includes(p.status))) parts.push(SO_PART.WAREHOUSE);
  return { info: info(parts), blocked: null };
};

/** PURE. The PO sync's last answer when Uniware cannot be read now. */
export const stageFromSync = (state: SoUniwareState, facility: string | null, readAt = now()): StageResult => {
  const base = { source: SO_STAGE.SOURCE.SYNC, readAt, soStatus: state.status, packages: [], facility };
  if (state.dispatched) return { info: { ...base, parts: [] }, blocked: 'it is dispatched in Uniware (last sync)' };
  if (state.status && SO_STAGE.BLOCKED_ORDER.includes(state.status)) return { info: { ...base, parts: [] }, blocked: `the sale order is ${state.status} in Uniware (last sync)` };
  const warehouse = state.seen && state.status === SO_STAGE.PROCESSING;
  return { info: { ...base, parts: [warehouse ? SO_PART.WAREHOUSE : SO_PART.OPS] }, blocked: null };
};

/** Live read of the order's stage (read only), the sync's answer as the fallback. Never throws for Uniware trouble. */
export const readStage = async (code: string, facility: string | null, state: SoUniwareState, api?: UniwarePoster): Promise<StageResult> => {
  if (!code) return stageOf(null, facility);
  if (!api && (env.laptopMode || !env.poUniwareSync.enabled)) return stageFromSync(state, facility);
  try {
    return stageOf(await readSaleOrder(api ?? poUniwareClient(), code, facility ?? ''), facility);
  } catch (err) {
    logError(LOG_SOURCE.APP, `${LOG} could not read ${code} in Uniware: using the last sync`, err);
    return stageFromSync(state, facility);
  }
};

/** The request's approval record at the start: every part of the stage pending. */
export const newApproval = (stage: SoStageInfo, reason: SoReason | null, reasonLabel: string | null): SoApproval => ({
  stage, reason, reasonLabel, parts: stage.parts.map((part) => ({ part, status: 'pending', byId: null, by: null, at: null, remark: null })),
});

export const pendingParts = (a: SoApproval | undefined): SoPart[] => (a?.parts ?? []).filter((p) => p.status === 'pending').map((p) => p.part);
export const partNames = (parts: SoPart[]): string => parts.map((p) => SO_PART_LABEL[p]).join(' + ');

// ---- who may decide ---------------------------------------------------------------------------------------------------

export interface Decider { id: number; email: string; roles: string[] }

const isBackup = (roles: string[]) => roles.some((r) => (APPROVER_ROLES as readonly string[]).includes(r));

/** The facility codes a person works for (empty = all). */
const facilitiesOf = async (userId: number): Promise<string[]> => {
  const rows = await AppDataSource.getRepository(UserFacility).find({ select: { facilityId: true }, where: { userId } });
  if (!rows.length) return [];
  return (await AppDataSource.getRepository(MasterFacility).find({ select: { code: true }, where: { id: In(rows.map((r) => r.facilityId)) } })).map((f) => f.code);
};

/** PURE: may someone with these roles + warehouses decide this part of an order at `facility`? */
export const mayDecidePart = (part: SoPart, roles: string[], myFacilities: string[], facility: string | null): boolean => {
  if (isBackup(roles)) return true;
  if (!roles.includes(SO_PART_ROLE[part])) return false;
  if (part !== SO_PART.WAREHOUSE || !myFacilities.length) return true;
  return !!facility && myFacilities.includes(facility);
};

/** The open parts of this request this person may decide (several = all at once). */
export const partsFor = async (a: SoApproval | undefined, who: Decider): Promise<SoPart[]> => {
  const open = pendingParts(a);
  if (!open.length) return [];
  if (isBackup(who.roles)) return open;
  const mine = open.includes(SO_PART.WAREHOUSE) && who.roles.includes(SO_PART_ROLE.warehouse) ? await facilitiesOf(who.id) : [];
  return open.filter((p) => mayDecidePart(p, who.roles, mine, a?.stage.facility ?? null));
};

/** Same, for many requests at once (the Approvals list): one facility read per person. */
export const partsForMany = async (list: (SoApproval | undefined)[], who: Decider): Promise<SoPart[][]> => {
  const mine = who.roles.includes(SO_PART_ROLE.warehouse) && !isBackup(who.roles) ? await facilitiesOf(who.id) : [];
  return list.map((a) => pendingParts(a).filter((p) => mayDecidePart(p, who.roles, mine, a?.stage.facility ?? null)));
};

/** Step 3: may this person tick the put back (Warehouse Manager of that warehouse, or a backup)? */
export const mayPutback = async (who: Decider, facility: string | null): Promise<boolean> => {
  if (isBackup(who.roles)) return true;
  if (!who.roles.includes(SO_PART_ROLE.warehouse)) return false;
  return mayDecidePart(SO_PART.WAREHOUSE, who.roles, await facilitiesOf(who.id), facility);
};

/** The list: per request, may this person tick its open put back (one facility read). */
export const putbackForMany = async (list: (SoApproval | undefined)[], who: Decider): Promise<boolean[]> => {
  const open = list.map((a) => !!a?.putback && !a.putback.doneAt);
  if (!open.some(Boolean)) return open.map(() => false);
  if (isBackup(who.roles)) return open;
  if (!who.roles.includes(SO_PART_ROLE.warehouse)) return open.map(() => false);
  const mine = await facilitiesOf(who.id);
  return list.map((a, i) => open[i] && mayDecidePart(SO_PART.WAREHOUSE, who.roles, mine, a?.putback?.facility ?? null));
};

/** May decide every part right away (Settings > Sale orders "approval off": the request is approved in the same step). */
export const decidesAll = async (a: SoApproval, who: Decider): Promise<boolean> => (await partsFor(a, who)).length === pendingParts(a).length;

export const assertMayDecide = async (a: SoApproval | undefined, who: Decider): Promise<SoPart[]> => {
  const mine = await partsFor(a, who);
  if (!mine.length) throw appError(ERROR_CODES.NOT_SO_STAGE_APPROVER, partNames(pendingParts(a)) || 'nobody');
  return mine;
};

// ---- bells ------------------------------------------------------------------------------------------------------------

const active = async (ids: number[]): Promise<number[]> =>
  ids.length ? (await AppDataSource.getRepository(User).find({ select: { id: true }, where: { id: In(ids), status: USER_STATUS.ACTIVE } })).map((u) => u.id) : [];

/** The people who approve this part: the role (warehouse: own warehouse or none set). Not the backups (they would get every bell). */
export const approversOf = async (part: SoPart, facility: string | null): Promise<number[]> => {
  const ids = await peopleWithRoles([SO_PART_ROLE[part]]);
  if (part !== SO_PART.WAREHOUSE || !ids.length) return ids;
  const rows = await AppDataSource.getRepository(UserFacility).find({ select: { userId: true, facilityId: true }, where: { userId: In(ids) } });
  if (!rows.length) return ids;
  const codes = new Map((await AppDataSource.getRepository(MasterFacility).find({ select: { id: true, code: true }, where: { id: In([...new Set(rows.map((r) => r.facilityId))]) } })).map((f) => [f.id, f.code]));
  return ids.filter((id) => {
    const mine = rows.filter((r) => r.userId === id).map((r) => codes.get(r.facilityId));
    return !mine.length || (!!facility && mine.includes(facility));
  });
};

export const coptPeople = async (): Promise<number[]> =>
  (await AppDataSource.getRepository(User).find({ select: { id: true }, where: { poTeam: PO_TEAM.COPT, status: USER_STATUS.ACTIVE } })).map((u) => u.id);

/**
 * One message per person (the actor is left out), by Settings > Sale orders (step 2): bell when notifyBell, email when
 * notifyEmail (one email, everyone in BCC). `link` null = the person asked from the Bulk portal: the email links there.
 * Never throws: a message must not undo a decision.
 */
export const bell = async (ids: number[], text: string, link: string | null, except?: number | null): Promise<void> => {
  try {
    const to = await active([...new Set(ids)].filter((id) => id !== except));
    if (!to.length) return;
    const s = await getSoSettings();
    if (s.notifyBell) await sendSystemNotices(to, text, link);
    if (s.notifyEmail) {
      const emails = (await AppDataSource.getRepository(User).find({ select: { email: true }, where: { id: In(to) } })).map((u) => u.email).filter(Boolean);
      const url = link ? `${env.auth.frontendOrigin}${link}` : env.auth.bulkPortalUrl;
      if (emails.length) {
        void sendMail({
          to: [], bcc: emails, subject: SO_NOTIFY.SUBJECT(text),
          text: `${text}

${url}`, html: `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p><p><a href="${url}">${url}</a></p>`,
        }).catch((err) => logError(LOG_SOURCE.MAIL, `${LOG} email not sent (the bell has it): ${text}`, err));
      }
    }
  } catch (err) {
    logError(LOG_SOURCE.APP, `${LOG} message not sent: ${text}`, err);
  }
};

/** After a request is saved: bells to each part's approvers and to COPT. Never throws. */
export const notifyAsked = async (action: SoAction, approval: SoApproval, code: string, po: string, by: { id: number; email: string }): Promise<void> => {
  const what = action === SO_ACTION.CANCEL ? 'Cancel' : 'Re-punch';
  for (const p of approval.parts) await bell(await approversOf(p.part, approval.stage.facility), SO_NOTIFY.ASKED(what, code, po, SO_PART_LABEL[p.part]), SO_STAGE.LINK, by.id);
  await bell(await coptPeople(), SO_NOTIFY.ASKED_COPT(what, code, po, by.email, approval.reasonLabel ?? ''), SO_STAGE.LINK, by.id);
};
