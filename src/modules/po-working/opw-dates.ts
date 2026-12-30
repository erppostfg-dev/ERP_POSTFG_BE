import { OPW_CLASS, OPW_DATES, OPW_PICKUP_MODE, type OpwClass } from '../../constants';
import { addDays, daysBetween } from './opw-open-pos';

/*
 * Open PO Working rollout step A (2026-12-16, PRD 'Open PO Working: rollout improvements' sections 1 + 2). PURE: the
 * engine (allocation order, class) and the PO list (shown live, so an edit or a new appointment shows at once) both use it.
 *   Dispatch date = the day the PO leaves our warehouse = deadline - transit days of the cheapest mode (PTL -> Train ->
 *     Air, OPW_DATES.MODE_ORDER); missed (before today) = today, the next day it can leave (working date too). The only dispatch date.
 *   Working date  = dispatch date - 1 day. Pickup (the channel collects): dispatch (ready) = appointment - 1, working =
 *     appointment - 2.
 *   An edited date (opw_po_date_edits) wins; editing only the dispatch date moves the working date with it.
 *   Mode = the cheapest mode whose transit days still reach the deadline when leaving on the dispatch date (today when
 *     that has passed). Air = needs logistics approval. None = 'No mode meets the date' (appointment change).
 *   Critical = ceiling hit: the PO must leave today / only Air still reaches / no mode reaches (appointment at risk).
 *   Priority = escalated, or no spare day (dispatch = working date), or working today with dispatch in 1-2 days.
 *   Normal   = the rest (no deadline included).
 *   Channel runs out of an SKU of the PO within OPW_COVER.DAYS days (2026-12-30, opw-channel-cover.ts) = Critical too.
 */

export interface DateEdit { date: string; by: string | null; at: string }
/** The SKU the channel runs out of first (days left), `more` = other SKUs of the PO under the limit too. */
export interface ChannelOut { sku: string; days: number; more: number }
export interface DatePlanIn {
  deadline: string | null;
  /** Modes of the lane with their days (any order); a pickup PO has [{ mode: 'Pickup', days: 0 }]. */
  lanes: { mode: string; days: number }[];
  escalated: boolean;
  workingEdit?: DateEdit | null;
  dispatchEdit?: DateEdit | null;
  channelOut?: ChannelOut | null;
}
export interface DatePlan {
  workingDate: string | null; dispatchDate: string | null;
  /** What the dates would be without an edit (shown on hover of an edited date). */
  calcWorking: string | null; calcDispatch: string | null;
  workingEdit: DateEdit | null; dispatchEdit: DateEdit | null;
  pickup: boolean;
  /** Recommended mode (null = pickup / no lane / none reaches). */
  mode: string | null; modeDays: number | null;
  needsApproval: boolean;
  /** No mode of the lane reaches the deadline any more. */
  noMode: boolean;
  /** The lane has no transit days (no lane in the TAT file). */
  noLane: boolean;
  /** Why the PO is Critical (codes of OPW_DATES.CRITICAL), empty = not critical. */
  critical: string[];
  channelOut: ChannelOut | null;
  poClass: OpwClass; classReason: string;
}

const C = OPW_DATES.CRITICAL;

/** The lane's modes in the agreed order (cheapest first); modes not in the order go last. */
export const orderedModes = (lanes: { mode: string; days: number }[]) => {
  const order = OPW_DATES.MODE_ORDER as readonly string[];
  const rank = (m: string) => { const i = order.indexOf(m); return i < 0 ? order.length : i; };
  return lanes.filter((l) => l.mode !== OPW_PICKUP_MODE).sort((a, b) => rank(a.mode) - rank(b.mode));
};

/** The cheapest mode that still reaches `deadline` when leaving on `day`. */
export const modeReaching = (lanes: { mode: string; days: number }[], day: string, deadline: string | null) => {
  const ms = orderedModes(lanes);
  if (!deadline) return ms[0] ?? null;
  return ms.find((l) => addDays(day, l.days) <= deadline) ?? null;
};

export const planDates = (p: DatePlanIn, today: string): DatePlan => {
  const pickup = p.lanes.some((l) => l.mode === OPW_PICKUP_MODE);
  const modes = orderedModes(p.lanes);
  const noLane = !pickup && modes.length === 0;
  let calcDispatch: string | null = null;
  let calcWorking: string | null = null;
  if (p.deadline) {
    // a day already gone = today (the next day it can still happen)
    const notPast = (d: string) => (d < today ? today : d);
    if (pickup) {
      calcDispatch = notPast(addDays(p.deadline, -OPW_DATES.PICKUP_READY_DAYS));
      calcWorking = notPast(addDays(p.deadline, -OPW_DATES.PICKUP_WORKING_DAYS));
    } else {
      calcDispatch = notPast(addDays(p.deadline, -(modes[0]?.days ?? 0)));
      calcWorking = notPast(addDays(calcDispatch, -OPW_DATES.WORKING_BEFORE_DISPATCH));
    }
  }
  const dispatchEdit = p.dispatchEdit ?? null;
  const workingEdit = p.workingEdit ?? null;
  const dispatchDate = dispatchEdit?.date ?? calcDispatch;
  const workingDate = workingEdit?.date
    ?? (dispatchEdit && dispatchDate ? addDays(dispatchDate, -OPW_DATES.WORKING_BEFORE_DISPATCH) : calcWorking);

  // mode from the day it really leaves (the dispatch date, or today once that has passed)
  const leaves = dispatchDate && dispatchDate < today ? today : dispatchDate;
  const m = !pickup && leaves ? modeReaching(p.lanes, leaves, p.deadline) : null;
  const noMode = !pickup && !noLane && !!p.deadline && !m;
  const mode = pickup ? null : m?.mode ?? (p.deadline ? null : modes[0]?.mode ?? null);
  const modeDays = pickup ? null : m?.days ?? (p.deadline ? null : modes[0]?.days ?? null);

  const critical: string[] = [];
  if (p.deadline && leaves && leaves <= today) critical.push(C.DISPATCH_TODAY);
  if (mode === OPW_DATES.AIR) critical.push(C.AIR_ONLY);
  if (noMode) critical.push(C.APPOINTMENT_AT_RISK);
  const channelOut = p.channelOut ?? null;
  if (channelOut) critical.push(C.CHANNEL_OUT);

  let poClass: OpwClass;
  let classReason: string;
  if (critical.length) {
    poClass = OPW_CLASS.CRITICAL;
    classReason = critical.map((c) => (c === C.CHANNEL_OUT && channelOut ? OPW_DATES.CHANNEL_OUT_TEXT(channelOut.sku, channelOut.days, channelOut.more) : OPW_DATES.CRITICAL_TEXT[c])).join(' · ');
  } else {
    const why: string[] = [];
    if (p.escalated) why.push('Escalated by a planner');
    if (workingDate && dispatchDate && workingDate >= dispatchDate) why.push('No spare day: the dispatch date is the working date');
    else if (workingDate === today && dispatchDate) {
      const gap = daysBetween(today, dispatchDate);
      if (gap >= 1 && gap <= OPW_CLASS.PRIORITY_DAYS) why.push(`Work today: dispatch ${gap === 1 ? 'tomorrow' : `in ${gap} days`}`);
    }
    if (why.length) { poClass = OPW_CLASS.PRIORITY; classReason = why.join('; '); }
    else { poClass = OPW_CLASS.NORMAL; classReason = p.deadline ? `Working date ${workingDate ?? '-'}, dispatch ${dispatchDate ?? '-'}` : 'No deadline yet'; }
  }
  return {
    workingDate, dispatchDate, calcWorking, calcDispatch, workingEdit, dispatchEdit, pickup,
    mode, modeDays, needsApproval: mode === OPW_DATES.AIR, noMode, noLane, critical, channelOut, poClass, classReason,
  };
};

/** Why the recommended mode changed since the last plan (shown under the mode); null = same mode / nothing before. */
export const modeChangeOf = (
  before: { mode: string | null; dispatchDate: string | null; deadline: string | null; warehouse: string | null } | null,
  now: { mode: string | null; dispatchDate: string | null; deadline: string | null; warehouse: string | null },
): { from: string; why: string } | null => {
  if (!before || !before.mode || before.mode === now.mode) return null;
  let why: string;
  if (before.warehouse !== now.warehouse) why = `warehouse now ${now.warehouse ?? '-'}`;
  else if (before.deadline !== now.deadline) why = `appointment moved to ${now.deadline ?? '-'}`;
  else if (before.dispatchDate !== now.dispatchDate) why = `dispatch moved to ${now.dispatchDate ?? '-'}`;
  else why = 'fewer days left';
  return { from: before.mode, why };
};
