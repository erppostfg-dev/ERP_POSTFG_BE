import { OPW_CLASS, OPW_ENGINE, OPW_FINAL, OPW_OPEN, OPW_PACKAGES, OPW_PICKUP_MODE, type OpwClass, type OpwDeadlineSource, type OpwOption, type OpwTag } from '../../constants';
import { modeReaching, planDates, type DateEdit, type DatePlan, type ChannelOut } from './opw-dates';
import { factsOf, blockerOf, outcomeOf, type PoOutcome } from './opw-outcome';
import { addDays, daysBetween } from './opw-open-pos';

/*
 * Open PO Working step 4 (2026-12-07): the engine, PURE (no DB; opw-engine.service.ts gathers the inputs and stores the
 * answer). Goal (user): MINIMISE LOSS = the value we cannot send. Per open PO of a mother warehouse:
 *   1. what is still to send per SKU (Uniware's open sale order: unallocated + unfulfillable; else the PO's lines),
 *   2. stock is shared in the agreed order (board 2026-12-15: Critical -> Priority -> Normal (opw-dates planDates), then earliest
 *      last-dispatch day -> partial picklist first -> channel priority -> bigger PO value) in three rounds: stock NOW at its warehouse (free = on shelf - blocked; B2B only fresh stock,
 *      others aged first), then stock COMING in time (Uniware purchase orders by delivery date, putaway pending, the
 *      planners' virtual stock by its received-by date (step 5); + the warehouse's putaway days), then a TRANSFER from another mother warehouse when it still arrives in time and the
 *      unit is worth more than the recall cost,
 *   3. a PO that cannot reach its channel's minimum fill % (100 % when the channel takes no partial) by its date is lost
 *      anyway: it gets NOTHING and its stock goes to the next POs (repeated until nothing changes); then each such PO is
 *      tried again with stock taken from later POs: kept only when the TOTAL loss goes down (rescue),
 *   4. options per PO with their loss (step 6 = the design's actions): Allocate (the shelf covers it all) / Cancel short
 *      qty (send what is on the shelf, cancel the rest) / Hold N days (stock coming) / Recall (+ stock from another
 *      mother warehouse) / Appointment change (booked appointments only; loss unknown = never picked by itself);
 *      recommended = the feasible one with the lowest loss; same loss = Allocate, then the PO type's order from the
 *      settings (tieOrderB2b / tieOrderB2c). Every option says how its loss is worked out (`basis`) and why it was not
 *      picked (`whyNot`); the PO says why the winner won (`decision`),
 *   5. packing capacity per warehouse per day (tables x units per table) in the same order: a full day moves later while
 *      it still meets the last dispatch day.
 * user 2026-12-08: a channel / warehouse rule not set = the sheet's way (`defaulted`: earliest date first, part can go,
 * no capacity limit, pickable on arrival), counted once for Masters & settings; only PO data gaps stay on the PO (`missing`).
 * Rules missing in the masters are listed per PO (`missing`) and the engine works on without them (no minimum fill,
 * partial allowed, no capacity limit, buffer / putaway 0, unknown PO type = B2B shelf life = the strict one).
 */

export interface EngineLineIn { sku: string; ordered: number; done: number; cancelled: number; remaining: number; unitPrice: number;
  /** Rollout step C: MRP per unit (PO line GMV / qty, else the PEP SKU master); null / missing = unknown. */
  mrp?: number | null;
  /** 2026-12-30: the planner cancelled this SKU on the PO (Decide per SKU) = it takes no stock and asks for none. */
  cancelChosen?: boolean }
export interface EnginePoIn {
  uid: number; poNumber: string; warehouse: string | null; isMother: boolean;
  poType: string | null; priority: number | null; minFillPct: number | null; partialAllowed: boolean | null;
  deadline: string | null; deadlineSource: OpwDeadlineSource;
  /** Modes the lane has, cheapest first; empty = no lane. */
  lanes: { mode: string; days: number }[];
  orderedValue: number; partialPick: boolean; closedInUniware: boolean;
  lines: EngineLineIn[];
  /** Step 7: the planner's current final action (opw_final_actions); cancel_short = keeps only its shelf stock. */
  finalAction?: string | null;
  /** Board 2026-12-15: a planner escalated the PO (opw_po_escalations) = at least Priority. */
  escalated?: boolean;
  /** Step 9: the PO Uniware sync sees it fully dispatched / complete (its lines come in with nothing left). */
  uniwareSent?: boolean;
  /** Rollout step A: a planner's own working / dispatch date in force (opw_po_date_edits). */
  dateEdits?: { working?: DateEdit | null; dispatch?: DateEdit | null };
  poDate?: string | null;
  /** 2026-12-30: the channel runs out of one of its SKUs soon = Critical. */
  channelOut?: ChannelOut | null;
  /** 2026-12-30: the channel's own delivery days from the PO date (Channel rules, Drop-in); null = the setting. */
  targetDays?: number | null;
}
/** Free usable stock of one warehouse x SKU now. */
export interface Pool { fresh: number; aged: number }
/** Stock coming to a warehouse x SKU (day = when it can be picked, putaway days included). */
export interface Incoming { day: string; qty: number; what: 'purchase' | 'putaway' | 'virtual'; ref: string | null }
export interface WhRules { bufferDays: number | null; putawayDays: number | null; capacity: number | null }
export interface EngineIn {
  today: string;
  pos: EnginePoIn[];
  pools: Map<string, Pool>;
  incoming: Map<string, Incoming[]>;
  warehouses: Map<string, WhRules>;
  mothers: string[];
  /** tieB2b / tieB2c: option order on the same loss (settings tieOrderB2b / tieOrderB2c; Allocate always first). */
  settings: { transferDays: number; recallCostPerUnit: number; holdMinSavePct?: number; holdMinSaveValue?: number; deliveryTargetDays?: number; tieB2b?: string[]; tieB2c?: string[] };
  /** 2026-12-08: transfer days per pair, key `fromto` (warehouse codes); a pair not set = settings.transferDays. */
  transferPairs?: Map<string, number>;
}

/** Days to move stock from one warehouse to another: the pair's own days, else the setting. */
export const transferDaysOf = (input: Pick<EngineIn, 'settings' | 'transferPairs'>, from: string, to: string): number =>
  input.transferPairs?.get(`${from}${to}`) ?? input.settings.transferDays;

export interface TimelinePoint { day: string; units: number; value: number; loss: number; note: string }
/** days = Hold: days waited; from = Recall: the warehouses; basis = how the loss is worked out; whyNot = why it lost. */
export interface OptionOut {
  option: OpwOption; feasible: boolean; dispatchDay: string | null; mode: string | null; units: number; value: number; loss: number | null; note: string;
  days: number | null; from: string[]; basis: string; whyNot: string | null;
  /** false = possible, but waiting saves less than the settings ask for. */
  worth?: boolean;
}
interface Coming { day: string; qty: number; what: string; ref: string | null }
interface Transfer { from: string; qty: number }
export interface LineOut extends EngineLineIn { now: number; coming: Coming[]; transfers: Transfer[]; short: number }
export interface EnginePoOut {
  uid: number; poNumber: string; warehouse: string | null; tag: OpwTag; recommended: OpwOption | null;
  dispatchDay: string | null; mode: string | null; lastDispatch: string | null; packDay: string | null;
  remainingUnits: number; remainingValue: number; sendUnits: number; sendValue: number; lossValue: number;
  fillPct: number | null; missing: string[]; defaulted: string[]; reasons: string[]; capacityShort: boolean; rescued: boolean;
  /** Step 6: in plain words, why the recommendation (or why none). */
  decision: string;
  /** Board 2026-12-15: Critical / Priority / Normal and why (null = not worked: done / not a mother warehouse). */
  poClass: OpwClass | null; classReason: string | null;
  /** Rollout step A: working / dispatch dates, mode, Critical reasons (null = not worked); deadline used for them. */
  dates: DatePlan | null; deadline: string | null;
  /** Rollout step C: the ten outcome numbers; a PO not worked (done / not a mother warehouse) = its PO qty / value / GMV only (notWorked). */
  outcome: PoOutcome | null;
  lines: LineOut[]; timeline: TimelinePoint[]; options: OptionOut[];
}
export interface EngineOut {
  pos: EnginePoOut[];
  /** Per warehouse per pack day: units planned / capacity (null = not set). */
  capacity: Record<string, { day: string; units: number; capacity: number | null }[]>;
}

const T = OPW_ENGINE.TAG;
const O = OPW_ENGINE.OPTION;
const M = OPW_ENGINE.MISSING;
const key = (wh: string, sku: string) => `${wh}\u0001${sku}`;
const r2 = (n: number) => Math.round(n * 100) / 100;
const isB2bStock = (poType: string | null) => poType === null || poType === 'B2B';
const EPS = 1e-9;

/** Take up to `qty` from a pool: B2B only fresh; others aged first (the design's rule). Returns what was taken. */
const take = (p: Pool | undefined, qty: number, b2b: boolean): number => {
  if (!p || qty <= 0) return 0;
  if (b2b) { const t = Math.min(qty, p.fresh); p.fresh -= t; return t; }
  const a = Math.min(qty, p.aged); p.aged -= a;
  const f = Math.min(qty - a, p.fresh); p.fresh -= f;
  return a + f;
};
const usable = (p: Pool | undefined, b2b: boolean) => (p ? (b2b ? p.fresh : p.fresh + p.aged) : 0);

interface Work {
  po: EnginePoIn;
  buffer: number;
  putaway: number;
  /** Last day it can leave the warehouse: the dispatch date (rollout step A), else deadline - fastest mode; null = no deadline. */
  lastDispatch: string | null;
  dates: DatePlan;
  /** Last day stock may arrive and still be packed in time. */
  readyBy: string;
  poClass: OpwClass;
  classReason: string;
  missing: string[];
  defaulted: string[];
}


/** The last dispatch day by the fastest mode; null = no deadline. */
const lastDispatchOf = (po: EnginePoIn): string | null => {
  if (!po.deadline) return null;
  const fastest = po.lanes.length ? Math.min(...po.lanes.map((l) => l.days)) : 0;
  return addDays(po.deadline, -fastest);
};
/** The cheapest mode that still meets the deadline when leaving on `day` (lanes are cheapest first). */
const modeFor = (po: EnginePoIn, day: string): string | null => {
  if (po.lanes.some((l) => l.mode === OPW_PICKUP_MODE)) return OPW_PICKUP_MODE;
  return modeReaching(po.lanes, day, po.deadline)?.mode ?? null;
};
const fillOf = (po: EnginePoIn, sendUnits: number): number => {
  const ordered = po.lines.reduce((a, l) => a + l.ordered - l.cancelled, 0);
  const done = po.lines.reduce((a, l) => a + l.done, 0);
  return ordered > 0 ? Math.min(100, ((done + sendUnits) / ordered) * 100) : 100;
};
/** The fill the channel needs (null = none). No partial = 100 %. */
// user 2026-12-08: no minimum fill % (any part that can go is sent); only 'partial not allowed' needs the full PO
const neededFill = (po: EnginePoIn): number | null => (po.partialAllowed === false ? 100 : null);
const remainingValueOf = (po: EnginePoIn) => po.lines.reduce((s, l) => s + l.remaining * l.unitPrice, 0);
/** Loss when sending `units` worth `value` (+ recall cost): the rest, or the whole PO when below the channel's fill. */
const lossOf = (po: EnginePoIn, units: number, value: number, recall = 0): number => {
  const need = neededFill(po);
  return (need !== null && fillOf(po, units) + EPS < need ? po.orderedValue : remainingValueOf(po) - value) + recall;
};
const rs = (n: number) => `Rs ${Math.round(n).toLocaleString('en-IN')}`;
/** How lossOf got its number, in words (the "How is this recommended?" panel). */
const basisOf = (po: EnginePoIn, units: number, value: number, recallUnits = 0, recallCost = 0): string => {
  const need = neededFill(po);
  const fill = Math.round(fillOf(po, units) * 10) / 10;
  const recall = recallUnits ? ` + ${recallUnits} units x ${rs(recallCost)} recall = ${rs(recallUnits * recallCost)}` : '';
  if (need !== null && fillOf(po, units) + EPS < need) {
    return `Sends ${fill}% of the PO, below the channel's ${need === 100 ? 'no-partial rule (100%)' : `minimum fill ${need}%`}: the whole PO ${rs(po.orderedValue)} is lost${recall}`;
  }
  const left = remainingValueOf(po);
  return `Value not sent: ${rs(left)} still to send - ${rs(value)} sent = ${rs(left - value)}${recall}`;
};
const labelOf = (o: OptionOut) => {
  const name = OPW_ENGINE.OPTION_LABEL[o.option] ?? o.option;
  if (o.option === O.HOLD && o.days === 0) return `${name} for today's putaway`;
  if (o.option === O.HOLD && o.days !== null) return `${name} ${o.days} day${o.days === 1 ? '' : 's'}`;
  if (o.option === O.TRANSFER && o.from.length) return `${name} from ${o.from.join(', ')}`;
  return name;
};
const DEFAULT_TIE_B2B = ['hold', 'transfer', 'appointment_change', 'cancel_short'];
const DEFAULT_TIE_B2C = ['cancel_short', 'hold', 'transfer', 'appointment_change'];

interface Alloc { now: number[]; coming: Coming[][]; transfers: Transfer[][] }
interface Pass { out: Map<number, Alloc>; pools: Map<string, Pool>; incoming: Map<string, (Incoming & { left: number })[]> }

/** One allocation over the POs not skipped (in order) on fresh copies of the stock: now, then coming, then transfers. */
const allocate = (input: EngineIn, works: Work[], skip: Set<number>): Pass => {
  const pools = new Map([...input.pools].map(([k, v]) => [k, { ...v }]));
  const incoming = new Map([...input.incoming].map(([k, v]) => [k, v.map((x) => ({ ...x, left: x.qty })).sort((a, b) => a.day.localeCompare(b.day))]));
  const out = new Map<number, Alloc>();
  const live = works.filter((w) => !skip.has(w.po.uid));
  // 1 stock now (a later PO never takes today's stock from an earlier one)
  for (const w of live) {
    const b2b = isB2bStock(w.po.poType);
    out.set(w.po.uid, { now: w.po.lines.map((l) => (l.cancelChosen ? 0 : take(pools.get(key(w.po.warehouse!, l.sku)), l.remaining, b2b))), coming: w.po.lines.map(() => []), transfers: w.po.lines.map(() => []) });
  }
  // 2 stock coming in time (a PO whose final action is Cancel short qty takes only its shelf stock: step 7)
  const keepsShelfOnly = (w: Work) => w.po.finalAction === OPW_ENGINE.OPTION.CANCEL_SHORT;
  for (const w of live) {
    if (keepsShelfOnly(w)) continue;
    const a = out.get(w.po.uid)!;
    w.po.lines.forEach((l, i) => {
      if (l.cancelChosen) return;
      let short = l.remaining - a.now[i];
      for (const inc of incoming.get(key(w.po.warehouse!, l.sku)) ?? []) {
        if (short <= 0) break;
        if (inc.left <= 0 || inc.day > w.readyBy) continue;
        const t = Math.min(short, inc.left);
        inc.left -= t; short -= t;
        a.coming[i].push({ day: inc.day, qty: t, what: inc.what, ref: inc.ref });
      }
    });
  }
  // 3 transfers from the other mother warehouses' stock left over, when they arrive in time and pay for themselves
  for (const w of live) {
    if (keepsShelfOnly(w)) continue;
    // only warehouses whose stock arrives in time (each pair has its own transfer days)
    const inTime = input.mothers.filter((m) => m !== w.po.warehouse && addDays(input.today, transferDaysOf(input, m, w.po.warehouse!) + w.putaway) <= w.readyBy);
    if (!inTime.length) continue;
    const a = out.get(w.po.uid)!;
    const b2b = isB2bStock(w.po.poType);
    w.po.lines.forEach((l, i) => {
      if (l.cancelChosen || l.unitPrice <= input.settings.recallCostPerUnit) return;
      let short = l.remaining - a.now[i] - a.coming[i].reduce((s, c) => s + c.qty, 0);
      const froms = [...inTime]
        .sort((x, y) => usable(pools.get(key(y, l.sku)), b2b) - usable(pools.get(key(x, l.sku)), b2b));
      for (const from of froms) {
        if (short <= 0) break;
        const t = take(pools.get(key(from, l.sku)), short, b2b);
        if (t > 0) { a.transfers[i].push({ from, qty: t }); short -= t; }
      }
    });
  }
  return { out, pools, incoming };
};

/** Units / value one PO gets from a pass (now + coming + transfers) and its recall cost. */
const reach = (input: EngineIn, w: Work, a: Alloc | undefined) => {
  if (!a) return { units: 0, value: 0, recall: 0 };
  let units = 0, value = 0, moved = 0;
  w.po.lines.forEach((l, i) => {
    const q = a.now[i] + a.coming[i].reduce((s, c) => s + c.qty, 0) + a.transfers[i].reduce((s, t) => s + t.qty, 0);
    units += q; value += q * l.unitPrice; moved += a.transfers[i].reduce((s, t) => s + t.qty, 0);
  });
  return { units, value, recall: moved * input.settings.recallCostPerUnit };
};
/** Total loss of a plan: POs left out lose their whole value when their channel needs a minimum fill, else what is left. */
const totalLoss = (input: EngineIn, works: Work[], pass: Pass, skip: Set<number>) => works.reduce((s, w) => {
  if (skip.has(w.po.uid)) return s + lossOf(w.po, 0, 0);
  const r = reach(input, w, pass.out.get(w.po.uid));
  return s + lossOf(w.po, r.units, r.value, r.recall);
}, 0);
const reachesFill = (input: EngineIn, w: Work, a: Alloc | undefined) => {
  const need = neededFill(w.po);
  return need === null || fillOf(w.po, reach(input, w, a).units) + EPS >= need;
};

/** Leaves out POs that cannot reach their channel's fill (never the pinned ones) until nothing changes. */
const settle = (input: EngineIn, works: Work[], skip0: Set<number>, pinned: Set<number>): { pass: Pass; skip: Set<number> } => {
  const skip = new Set(skip0);
  let pass = allocate(input, works, skip);
  for (let i = 0; i <= works.length; i++) {
    const drop = works.filter((w) => !skip.has(w.po.uid) && !pinned.has(w.po.uid) && !reachesFill(input, w, pass.out.get(w.po.uid)));
    if (!drop.length) break;
    for (const w of drop) skip.add(w.po.uid);
    pass = allocate(input, works, skip);
  }
  return { pass, skip };
};

/** Runs the engine. */
export const runEngine = (input: EngineIn): EngineOut => {
  const { today } = input;
  const mothers = new Set(input.mothers);
  const results: EnginePoOut[] = [];
  const works: Work[] = [];

  for (const po of input.pos) {
    const rules = po.warehouse ? input.warehouses.get(po.warehouse) : undefined;
    // PO data gaps: shown on the PO
    const missing: string[] = [];
    if (!po.poType) missing.push(M.PO_TYPE);
    // rules not set: the sheet's way is used, listed once in Masters & settings (user 2026-12-08)
    const defaulted: string[] = [];
    if (po.priority === null) defaulted.push(M.PRIORITY);
    if (po.partialAllowed === null) defaulted.push(M.PARTIAL);
    if (!rules || rules.capacity === null) defaulted.push(M.CAPACITY);
    if (!rules || rules.putawayDays === null) defaulted.push(M.PUTAWAY);
    if (!po.lanes.length) missing.push(M.LANE);
    if (!po.deadline) missing.push(M.DEADLINE);
    const remainingUnits = po.lines.reduce((a, l) => a + l.remaining, 0);
    // not planned: the shelf stock of its SKUs at its warehouse (shown, not reserved; 2026-12-24)
    const shelf = (sku: string) => (po.warehouse ? usable(input.pools.get(key(po.warehouse, sku)), isB2bStock(po.poType)) : 0);
    const base = (tag: OpwTag, reasons: string[]): EnginePoOut => ({
      uid: po.uid, poNumber: po.poNumber, warehouse: po.warehouse, tag, recommended: null, dispatchDay: null, mode: null, lastDispatch: lastDispatchOf(po), packDay: null,
      remainingUnits, remainingValue: r2(remainingValueOf(po)), sendUnits: 0, sendValue: 0, lossValue: 0, fillPct: null, missing, defaulted, reasons, capacityShort: false, rescued: false, decision: reasons[0] ?? '', poClass: null, classReason: null, dates: null, deadline: po.deadline, outcome: factsOf(po.lines, shelf),
      lines: po.lines.map((l) => ({ ...l, now: 0, coming: [], transfers: [], short: l.remaining })), timeline: [], options: [],
    });
    if (!po.warehouse || !po.isMother || !mothers.has(po.warehouse)) { results.push(base(T.NOT_MOTHER, ['The PO\'s warehouse is not a mother warehouse: B2B POs go from the mother warehouses only'])); continue; }
    if (remainingUnits <= 0) {
      results.push(base(T.DONE, [po.uniwareSent ? OPW_PACKAGES.DONE_REASON : po.closedInUniware ? 'Uniware shows its sale order as complete / cancelled' : 'Nothing left to send: Uniware has everything allocated / in process / complete']));
      continue;
    }
    const buffer = 0; // user 2026-12-08: same-day dispatch, no buffer days
    // rollout step A: the dispatch date SHOWN is the cheapest mode's day (or the planner's). The engine's ceiling stays the
    // last day ANY mode still meets the deadline (deadline - fastest mode), so stock that arrives after the cheap-mode day
    // is still counted and its option names the faster mode (Air = needs approval). A planner's dispatch date, or a
    // Pickup PO (the channel collects: deadline - 1), IS the ceiling. Test: engine 'transfer days per pair'.
    const dates = planDates({ deadline: po.deadline, lanes: po.lanes, escalated: !!po.escalated, workingEdit: po.dateEdits?.working, dispatchEdit: po.dateEdits?.dispatch, channelOut: po.channelOut }, today);
    const lastDispatch = dates.dispatchEdit || dates.pickup ? dates.dispatchDate : lastDispatchOf(po);
    const readyBy = lastDispatch ? addDays(lastDispatch, -buffer) : addDays(today, OPW_ENGINE.HORIZON_DAYS);
    works.push({ po, buffer, putaway: rules?.putawayDays ?? 0, lastDispatch, readyBy, missing, defaulted, poClass: dates.poClass, classReason: dates.classReason, dates });
  }

  // the agreed order (user 2026-12-07; board 2026-12-15: Critical, Priority, Normal first; rollout step A: then the dispatch date)
  works.sort((a, b) => OPW_CLASS.RANK[a.poClass] - OPW_CLASS.RANK[b.poClass]
    || (a.lastDispatch ?? '9999').localeCompare(b.lastDispatch ?? '9999')
    || Number(b.po.partialPick) - Number(a.po.partialPick)
    || (a.po.priority ?? 99) - (b.po.priority ?? 99)
    || b.po.orderedValue - a.po.orderedValue
    || a.po.uid - b.po.uid);

  // leave out POs that are lost anyway, then try to rescue each one (kept only when the total loss goes down)
  const pinned = new Set<number>();
  let { pass, skip } = settle(input, works, new Set(), pinned);
  const rescued = new Set<number>();
  for (const w of works) {
    if (!skip.has(w.po.uid)) continue;
    const tryPinned = new Set([...pinned, w.po.uid]);
    const trySkip = new Set(skip); trySkip.delete(w.po.uid);
    const cand = settle(input, works, trySkip, tryPinned);
    if (!reachesFill(input, w, cand.pass.out.get(w.po.uid))) continue;
    if (totalLoss(input, works, cand.pass, cand.skip) + 0.005 < totalLoss(input, works, pass, skip)) {
      pass = cand.pass; skip = cand.skip; pinned.add(w.po.uid); rescued.add(w.po.uid);
    }
  }

  const capUse = new Map<string, Map<string, number>>();
  const capOf = (wh: string) => input.warehouses.get(wh)?.capacity ?? null;

  for (const w of works) {
    const { po, buffer, lastDispatch } = w;
    const risk = skip.has(po.uid);
    const a = pass.out.get(po.uid) ?? { now: po.lines.map(() => 0), coming: po.lines.map(() => []), transfers: po.lines.map(() => []) };
    const price = (i: number) => po.lines[i].unitPrice;
    const lines: LineOut[] = po.lines.map((l, i) => ({
      ...l, now: a.now[i], coming: a.coming[i], transfers: a.transfers[i],
      short: l.cancelChosen ? 0 : l.remaining - a.now[i] - a.coming[i].reduce((x, c) => x + c.qty, 0) - a.transfers[i].reduce((x, t) => x + t.qty, 0),
    }));
    const remainingUnits = po.lines.reduce((s, l) => s + l.remaining, 0);
    const nowUnits = lines.reduce((s, l) => s + l.now, 0);
    const nowValue = lines.reduce((s, l, i) => s + l.now * price(i), 0);
    const reasons: string[] = [];
    const eff = (d: string) => (d < today ? today : d);

    // timeline: today = stock now; then every day stock comes in (cumulative), up to the last pack day
    const days = [...new Set(lines.flatMap((l) => l.coming.map((c) => eff(c.day))))].sort();
    const timeline: TimelinePoint[] = [{ day: today, units: nowUnits, value: r2(nowValue), loss: r2(lossOf(po, nowUnits, nowValue)), note: 'Stock in the warehouse now' }];
    let cu = nowUnits, cv = nowValue;
    for (const d of days) {
      const what = new Set<string>();
      lines.forEach((l, i) => { for (const c of l.coming) if (eff(c.day) === d) { cu += c.qty; cv += c.qty * price(i); what.add(c.what === 'purchase' ? `purchase ${c.ref ?? ''}`.trim() : c.what === 'virtual' ? `virtual stock${c.ref ? ` (${c.ref})` : ''}` : 'putaway'); } });
      timeline.push({ day: d, units: cu, value: r2(cv), loss: r2(lossOf(po, cu, cv)), note: `Coming in: ${[...what].join(', ')}` });
    }
    const moved = lines.reduce((s, l) => s + l.transfers.reduce((x, t) => x + t.qty, 0), 0);
    const movedValue = lines.reduce((s, l, i) => s + l.transfers.reduce((x, t) => x + t.qty, 0) * price(i), 0);
    const usedFroms = [...new Set(lines.flatMap((l) => l.transfers.map((t) => t.from)))];
    const moveDays = usedFroms.length ? Math.max(...usedFroms.map((f) => transferDaysOf(input, f, po.warehouse!))) : input.settings.transferDays;
    const arrive = addDays(today, moveDays + w.putaway);
    if (moved) timeline.push({ day: arrive, units: cu + moved, value: r2(cv + movedValue), loss: r2(lossOf(po, cu + moved, cv + movedValue, moved * input.settings.recallCostPerUnit)), note: `Transfer in: ${[...new Set(lines.flatMap((l) => l.transfers.map((t) => t.from)))].join(', ')}` });
    timeline.sort((x, y) => x.day.localeCompare(y.day));
    if (lastDispatch && w.readyBy > today && !timeline.some((t) => t.day === w.readyBy)) {
      const last = timeline[timeline.length - 1];
      timeline.push({ ...last, day: w.readyBy, note: 'Last day to pack (last dispatch day - buffer)' });
    }

    const options: OptionOut[] = [];
    const recallCost = input.settings.recallCostPerUnit;
    const sendNowDay = addDays(today, buffer);
    const late = !!lastDispatch && sendNowDay > lastDispatch;
    const fits = (d: string) => !late && (!lastDispatch || d <= lastDispatch);
    const tooLate = `Too late: packing today still misses the last dispatch day ${lastDispatch ?? ''}`.trim();
    const misses = (d: string) => (late ? tooLate : `Dispatch on ${d} misses the last dispatch day ${lastDispatch}`);
    const opt = (o: Omit<OptionOut, 'whyNot' | 'days' | 'from'> & Partial<Pick<OptionOut, 'days' | 'from'>>, blocked: string | null): OptionOut =>
      ({ days: null, from: [], ...o, whyNot: o.feasible ? null : blocked });
    // Allocate = the shelf covers everything still to send; Cancel short qty = send what is on the shelf, cancel the rest
    const covered = nowUnits >= remainingUnits;
    // PM 2026-12-30: a waiting PO is packed in parts (one package each) but dispatched together
    const together = nowUnits > 0 ? `. Pack the ${nowUnits} on the shelf now, dispatch all together` : '';
    options.push(opt({
      option: O.ALLOCATE, feasible: !late && covered, dispatchDay: sendNowDay, mode: modeFor(po, sendNowDay), units: covered ? nowUnits : 0, value: r2(covered ? nowValue : 0),
      loss: covered ? r2(lossOf(po, nowUnits, nowValue)) : null, basis: covered ? basisOf(po, nowUnits, nowValue) : '-',
      note: covered ? `All ${remainingUnits} units are on the shelf now` : `${nowUnits} of ${remainingUnits} units are on the shelf now`,
    }, late ? tooLate : `Only ${nowUnits} of ${remainingUnits} units are on the shelf`));
    if (!covered) {
      options.push(opt({
        option: O.CANCEL_SHORT, feasible: !late && nowUnits > 0, dispatchDay: sendNowDay, mode: modeFor(po, sendNowDay), units: nowUnits, value: r2(nowValue),
        loss: r2(lossOf(po, nowUnits, nowValue)), basis: basisOf(po, nowUnits, nowValue),
        note: `Send the ${nowUnits} units on the shelf now, cancel ${remainingUnits - nowUnits}`,
      }, late ? tooLate : 'Nothing on the shelf to send now'));
    }
    if (days.length) {
      const holdDay = days[days.length - 1];
      const d = addDays(holdDay, buffer);
      const n = daysBetween(today, holdDay);
      options.push(opt({
        option: O.HOLD, feasible: fits(d), dispatchDay: d, mode: modeFor(po, d), units: cu, value: r2(cv), loss: r2(lossOf(po, cu, cv)), basis: basisOf(po, cu, cv), days: n,
        note: `Wait ${n} day(s) for stock coming in: ${cu} of ${remainingUnits} units by ${holdDay}${together}`,
      }, misses(d)));
    }
    if (moved) {
      const last = [days[days.length - 1] ?? today, arrive].sort()[1];
      const d = addDays(last, buffer);
      const froms = [...new Set(lines.flatMap((l) => l.transfers.map((t) => t.from)))];
      options.push(opt({
        option: O.TRANSFER, feasible: fits(d), dispatchDay: d, mode: modeFor(po, d), units: cu + moved, value: r2(cv + movedValue),
        loss: r2(lossOf(po, cu + moved, cv + movedValue, moved * recallCost)), basis: basisOf(po, cu + moved, cv + movedValue, moved, recallCost), from: froms,
        note: `${moved} units from ${froms.join(', ')} (${moveDays} day transfer, ${rs(recallCost)} a unit)${together}`,
      }, misses(d)));
    }
    // appointment change: only a booked appointment can move; stock coming AFTER the last pack day that nobody took
    const shortLines = lines.filter((l) => l.short > 0);
    if ((po.deadlineSource === OPW_OPEN.DEADLINE.APPOINTMENT || po.deadlineSource === OPW_OPEN.DEADLINE.FIRST_APPOINTMENT) && (late || shortLines.length || risk)) {
      const later = { units: 0, last: '' };
      for (const l of risk ? lines : shortLines) {
        let s = risk && !l.cancelChosen ? l.remaining : l.short;
        for (const inc of pass.incoming.get(key(po.warehouse!, l.sku)) ?? []) {
          if (s <= 0) break;
          if (inc.left <= 0) continue;
          const t = Math.min(s, inc.left);
          s -= t; later.units += t; if (inc.day > later.last) later.last = inc.day;
        }
      }
      if (later.units || late) {
        const from = later.last && later.last > today ? later.last : today;
        const d = addDays(from, buffer);
        const newDate = addDays(d, po.lanes[0]?.days ?? 0);
        options.push(opt({
          option: O.APPOINTMENT, feasible: true, dispatchDay: d, mode: po.lanes[0]?.mode ?? null, units: (risk ? 0 : cu + moved) + later.units, value: r2(risk ? 0 : cv), loss: null,
          basis: 'Depends on the channel (needs its DRR / days of cover, backlog C15)',
          note: `Ask the channel to move the appointment to ${newDate} (${later.units} more units by then)`,
        }, null));
      }
    }

    // recommendation: feasible + known loss + sends something, lowest loss; same loss = Allocate, then the PO type's order
    const b2b = isB2bStock(po.poType);
    const tie: string[] = [O.ALLOCATE, ...((b2b ? input.settings.tieB2b : input.settings.tieB2c) ?? (b2b ? DEFAULT_TIE_B2B : DEFAULT_TIE_B2C))];
    const tieName = b2b ? 'B2B' : 'B2C / D2C';
    const rank = (o: OptionOut) => { const i = tie.indexOf(o.option); return i < 0 ? 99 : i; };
    // PM design 29 Dec: waiting days for inward must save enough against sending what is there now (settings; today's putaway is free)
    const shipNow = options.find((o) => o.option === O.CANCEL_SHORT && o.feasible && o.units > 0);
    const holdMin = Math.max(po.orderedValue * (input.settings.holdMinSavePct ?? 0) / 100, input.settings.holdMinSaveValue ?? 0);
    const tooSmall = (o: OptionOut) => o.option === O.HOLD && !!o.days && !!shipNow && o.loss !== null && shipNow.loss! - o.loss < holdMin;
    // the delivery target: waiting is refused only when it is the wait that misses it (a PO already past its target follows the money)
    const target = po.poDate && input.settings.deliveryTargetDays ? addDays(po.poDate, po.targetDays ?? input.settings.deliveryTargetDays) : null;
    const lands = (d: string) => addDays(d, modeReaching(po.lanes, d, po.deadline)?.days ?? 0);
    const pastTarget = (o: OptionOut) => o.option === O.HOLD && !!o.days && !!target && !!shipNow && !!o.dispatchDay && lands(shipNow.dispatchDay!) <= target && lands(o.dispatchDay) > target;
    const candidates = risk ? [] : options.filter((o) => o.feasible && o.loss !== null && o.units > 0 && !tooSmall(o) && !pastTarget(o))
      .sort((x, y) => (x.loss! - y.loss!) || rank(x) - rank(y));
    const pick = candidates[0] ?? null;
    // why each other option lost (infeasible ones already say why)
    for (const o of options) {
      if (o === pick || !o.feasible) continue;
      if (risk) o.whyNot = 'The PO is at risk: its stock went to POs it can save';
      else if (o.loss === null) o.whyNot = 'Its loss depends on the channel (DRR, backlog C15): shown, never picked by itself';
      else if (o.units <= 0) o.whyNot = 'Sends nothing';
      else if (tooSmall(o)) { o.whyNot = `Waiting saves only ${rs(shipNow!.loss! - o.loss)}, below the ${rs(holdMin)} needed to wait (Settings)`; o.worth = false; }
      else if (pastTarget(o)) { o.whyNot = `Waiting lands on ${lands(o.dispatchDay!)}, after the delivery target ${target}`; o.worth = false; }
      else if (pick && o.loss > pick.loss! + 0.005) o.whyNot = `Loses ${rs(o.loss - pick.loss!)} more than ${labelOf(pick)}`;
      else if (pick) o.whyNot = `Same loss as ${labelOf(pick)}; the ${tieName} order in Masters & settings puts ${labelOf(pick)} first`;
    }
    const need = neededFill(po);
    let tag: OpwTag;
    if (risk) {
      tag = T.AT_RISK;
      reasons.push(need === 100 ? 'The channel takes no partial dispatch and the full PO cannot be covered in time: its stock goes to POs it can save'
        : `Cannot reach the channel's minimum fill ${need ?? 0}% in time: the whole PO is at risk, its stock goes to POs it can save`);
    } else if (late) { tag = T.LATE; reasons.push(`The last dispatch day ${lastDispatch} has passed (or is closer than the ${buffer} buffer day(s))`); }
    else if (!pick) { tag = T.SHORT; reasons.push('Nothing of this PO is on the shelf or coming in time'); }
    else if (pick.option === O.TRANSFER) tag = T.TRANSFER;
    else if (pick.option === O.HOLD) tag = T.HOLD;
    else tag = lines.every((l) => l.now >= l.remaining) ? T.READY : T.SHORT;
    if (!po.deadline && tag !== T.READY) { tag = T.NO_DEADLINE; reasons.push('No deadline: no appointment, expiry or closing TAT'); }
    if (po.finalAction === O.CANCEL_SHORT) reasons.push(OPW_FINAL.ENGINE_NOTE.CANCEL_SHORT);
    const dropped = po.lines.filter((l) => l.cancelChosen && l.remaining > 0).map((l) => l.sku);
    if (dropped.length) reasons.push(OPW_FINAL.ENGINE_NOTE.SKU_CANCELLED(dropped));
    if (rescued.has(po.uid)) reasons.push('Saved by taking stock from POs with a later date: the total loss is lower this way');
    if (moved && pick?.option !== O.TRANSFER) {
      // transfer stock was set aside for this PO but another option is better: say so (it stays reserved this run)
      reasons.push(`${moved} units could come from another warehouse; the recommended option does not need them`);
    }
    const appointment = options.find((o) => o.option === O.APPOINTMENT);
    let decision: string;
    if (pick) {
      const second = candidates[1];
      decision = pick.option === O.ALLOCATE && pick.loss! <= 0.005 ? `${labelOf(pick)}: everything is on the shelf, nothing is lost`
        : `${labelOf(pick)}: loss ${rs(pick.loss!)}, the lowest of ${candidates.length} possible option${candidates.length === 1 ? '' : 's'}`
          + (second && Math.abs(second.loss! - pick.loss!) <= 0.005 ? ` (same loss as ${labelOf(second)}: the ${tieName} order picks it)` : '');
    } else if ((risk || late) && appointment) decision = `${OPW_ENGINE.OPTION_LABEL[O.APPOINTMENT]}: no option sends enough in time; ask the channel for a later appointment`;
    else if (risk) decision = 'No option: the PO cannot reach the channel\'s minimum fill in time';
    else if (late) decision = 'No option: the last dispatch day has passed';
    else decision = 'No option: nothing of this PO is on the shelf or coming in time';

    // packing capacity: the pack day = dispatch - buffer; a full day moves later while it still meets the last dispatch
    const plan = pick ? { ...pick } : null;
    let packDay = plan?.dispatchDay ? addDays(plan.dispatchDay, -buffer) : null;
    let capacityShort = false;
    if (plan && packDay) {
      const cap = capOf(po.warehouse!);
      const use = capUse.get(po.warehouse!) ?? new Map<string, number>();
      capUse.set(po.warehouse!, use);
      if (cap !== null) {
        let d = packDay;
        const lastPack = lastDispatch ? addDays(lastDispatch, -buffer) : addDays(today, OPW_ENGINE.HORIZON_DAYS);
        while ((use.get(d) ?? 0) + plan.units > cap && d < lastPack) d = addDays(d, 1);
        if ((use.get(d) ?? 0) + plan.units > cap) { capacityShort = true; d = packDay; reasons.push(`Packing capacity at ${po.warehouse!} is full up to the last pack day`); }
        else if (d !== packDay) { reasons.push(`Packing moved to ${d}: the tables are full on ${packDay}`); plan.dispatchDay = addDays(d, buffer); plan.mode = modeFor(po, plan.dispatchDay); }
        packDay = d;
      }
      use.set(packDay, (use.get(packDay) ?? 0) + plan.units);
    }
    results.push({
      uid: po.uid, poNumber: po.poNumber, warehouse: po.warehouse, tag,
      recommended: plan?.option ?? ((risk || late) && appointment ? O.APPOINTMENT : null),
      dispatchDay: plan?.dispatchDay ?? null, mode: plan?.mode ?? null, lastDispatch, packDay,
      remainingUnits, remainingValue: r2(remainingValueOf(po)), sendUnits: plan?.units ?? 0, sendValue: r2(plan?.value ?? 0),
      lossValue: r2(plan ? plan.loss! : lossOf(po, 0, 0)),
      fillPct: Math.round(fillOf(po, plan?.units ?? 0) * 10) / 10, missing: w.missing, defaulted: w.defaulted, reasons, capacityShort, rescued: rescued.has(po.uid), decision,
      poClass: w.poClass, classReason: w.classReason, dates: w.dates, deadline: po.deadline,
      outcome: { ...outcomeOf(lines.map((l) => ({ ...l, mrp: l.mrp ?? null })), options, today),
        blocker: blockerOf(lines, { late, laterUnits: appointment ? appointment.units - (risk ? 0 : cu + moved) : 0, capacityShort }) }, lines, timeline, options,
    });
  }

  const capacity: EngineOut['capacity'] = {};
  for (const [wh, use] of capUse) capacity[wh] = [...use].sort(([a], [b]) => a.localeCompare(b)).map(([day, units]) => ({ day, units, capacity: capOf(wh) }));
  // worked POs in the engine's order, then the ones not worked (not mother / done)
  const order = new Map(works.map((w, i) => [w.po.uid, i]));
  results.sort((a, b) => (order.get(a.uid) ?? 1e9) - (order.get(b.uid) ?? 1e9));
  return { pos: results, capacity };
};
