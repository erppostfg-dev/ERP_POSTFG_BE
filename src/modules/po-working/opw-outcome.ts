import { OPW_BLOCKER, OPW_ENGINE, type OpwBlocker } from '../../constants';
import { daysBetween } from './opw-open-pos';

/*
 * Open PO Working rollout step C (2026-12-16, PRD 'rollout improvements' 5 + 6). PURE: one PO's outcome in ten
 * numbers, from the engine's own split of each line (shelf now / coming in / transfer / short), so the columns always
 * agree with the recommendation. Every fill rate is on GMV at MRP against the FULL PO (never units or PO value).
 *   PO qty        = open qty (ordered - sent - cancelled in Uniware)       PO value = PO qty x PO price
 *   GMV value     = PO qty x MRP                                           Available = units on the shelf for it now
 *   Loss          = short x PO price | short x MRP, short = PO qty - available (if nothing more arrives)
 *   Current fill  = (sent + available) x MRP / GMV of the full PO
 *   Fill if hold  = (sent + available + hold) x MRP / GMV of the full PO
 *   Hold          = stock coming in / transferred that still makes the dispatch date (a feasible Hold / Recall option);
 *                   days = until it can leave; sources = Transfer (from which warehouse) / New inward (mfg) / ...
 *   Cancel        = PO qty - (available + hold); cancel loss = cancel qty x PO price
 * MRP per line = the PO line's own GMV / qty (every prod line has it), else the PEP SKU master MRP; null = unknown
 * (that line's GMV counts as 0 and missingMrp says how many lines).
 */

export interface OutcomeLine {
  ordered: number; done: number; remaining: number; unitPrice: number; mrp: number | null;
  now: number; coming: { day: string; qty: number; what: string; ref: string | null }[]; transfers: { from: string; qty: number }[];
}
export interface OutcomeOption { option: string; feasible: boolean; dispatchDay: string | null; from: string[] }
export interface HoldSource { kind: 'transfer' | 'inward' | 'putaway' | 'virtual'; label: string; qty: number; day: string | null }
export interface PoOutcome {
  poQty: number; poValue: number; gmvValue: number; availableQty: number;
  lossPo: number; lossGmv: number;
  /** % (0-100, 1 decimal); null = the PO has no GMV (no MRP known). */
  fillNow: number | null; fillIfHold: number | null;
  holdQty: number; holdDays: number | null; holdSources: HoldSource[];
  cancelQty: number; cancelLoss: number;
  missingMrp: number;
  /** GMV of the full PO and of what is sent + available: a channel's fill rate = sum filledGmv / sum fullGmv. */
  fullGmv: number; filledGmv: number;
  /** 2026-12-22 (PM: 'why are these blank'): a PO the engine does not plan (done in Uniware / not a mother warehouse)
   * still shows its PO qty / value / GMV; every planning number is then left out (shown as '-'). */
  notWorked?: boolean;
  /** POSTFG-64: why it cannot go out in full (null = it can; absent = a run before 28 Dec 2026). */
  blocker?: OpwBlocker | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);
const COMING_KIND: Record<string, HoldSource['kind']> = { purchase: 'inward', putaway: 'putaway', virtual: 'virtual' };
const KIND_LABEL: Record<HoldSource['kind'], string> = { transfer: 'Transfer', inward: 'New inward (mfg)', putaway: 'Putaway', virtual: 'Virtual stock' };

/**
 * The cause of most of the short units. PURE. late = the last dispatch day has passed (only a new appointment helps);
 * laterUnits = what comes in after the last dispatch day; a tie = the cause that is quickest to solve.
 */
export const blockerOf = (lines: Pick<OutcomeLine, 'remaining' | 'now' | 'coming' | 'transfers'>[], o: { late: boolean; laterUnits: number; capacityShort: boolean }): OpwBlocker | null => {
  const B = OPW_BLOCKER;
  if (o.late) return B.APPOINTMENT;
  let short = 0, coming = 0, moved = 0;
  for (const l of lines) {
    short += Math.max(0, l.remaining - l.now);
    coming += l.coming.reduce((s, c) => s + c.qty, 0);
    moved += l.transfers.reduce((s, t) => s + t.qty, 0);
  }
  if (short <= 0) return o.capacityShort ? B.CAPACITY : null;
  const rest = Math.max(0, short - coming - moved);
  const later = Math.min(rest, Math.max(0, o.laterUnits));
  const causes: [OpwBlocker, number][] = [[B.OTHER_WAREHOUSE, moved], [B.INWARD_IN_TIME, coming], [B.INWARD_LATE, later], [B.NO_INWARD, rest - later]];
  return causes.reduce((a, b) => (b[1] > a[1] ? b : a))[0];
};

export const outcomeOf = (lines: OutcomeLine[], options: OutcomeOption[], today: string): PoOutcome => {
  const O = OPW_ENGINE.OPTION;
  const transfer = options.find((o) => o.option === O.TRANSFER && o.feasible);
  const hold = options.find((o) => o.option === O.HOLD && o.feasible);
  // a feasible Recall brings the coming stock + the transfers; else a feasible Hold brings the coming stock; else nothing
  const useComing = !!(transfer || hold);
  const useTransfers = !!transfer;
  const leaveDay = transfer?.dispatchDay ?? hold?.dispatchDay ?? null;

  let poQty = 0, poValue = 0, gmvValue = 0, availableQty = 0, lossPo = 0, lossGmv = 0, holdQty = 0, cancelQty = 0, cancelLoss = 0;
  let fullGmv = 0, nowGmv = 0, holdGmv = 0, missingMrp = 0;
  const src = new Map<string, HoldSource>();
  for (const l of lines) {
    const mrp = l.mrp ?? 0;
    if (l.mrp === null && l.ordered > 0) missingMrp += 1;
    const avail = Math.min(l.now, l.remaining);
    const comingQty = useComing ? l.coming.reduce((s, c) => s + c.qty, 0) : 0;
    const moveQty = useTransfers ? l.transfers.reduce((s, t) => s + t.qty, 0) : 0;
    const held = Math.max(0, Math.min(l.remaining - avail, comingQty + moveQty));
    const short = l.remaining - avail;
    const cancel = Math.max(0, l.remaining - avail - held);
    poQty += l.remaining; poValue += l.remaining * l.unitPrice; gmvValue += l.remaining * mrp; availableQty += avail;
    lossPo += short * l.unitPrice; lossGmv += short * mrp;
    holdQty += held; cancelQty += cancel; cancelLoss += cancel * l.unitPrice;
    fullGmv += l.ordered * mrp; nowGmv += (l.done + avail) * mrp; holdGmv += held * mrp;
    if (useComing) for (const c of l.coming) {
      const kind = COMING_KIND[c.what] ?? 'inward';
      const k = `${kind}|${kind === 'inward' ? c.ref ?? '' : ''}`;
      const cur = src.get(k) ?? { kind, label: KIND_LABEL[kind], qty: 0, day: c.day };
      cur.qty += c.qty; if (!cur.day || c.day > cur.day) cur.day = c.day;
      src.set(k, cur);
    }
    if (useTransfers) for (const t of l.transfers) {
      const k = `transfer|${t.from}`;
      const cur = src.get(k) ?? { kind: 'transfer' as const, label: `${KIND_LABEL.transfer} from ${t.from}`, qty: 0, day: transfer?.dispatchDay ?? null };
      cur.qty += t.qty; src.set(k, cur);
    }
  }
  const holdSources = holdQty > 0 ? [...src.values()].filter((s) => s.qty > 0).sort((a, b) => (a.day ?? '').localeCompare(b.day ?? '')) : [];
  return {
    poQty, poValue: r2(poValue), gmvValue: r2(gmvValue), availableQty, lossPo: r2(lossPo), lossGmv: r2(lossGmv),
    fillNow: pct(nowGmv, fullGmv), fillIfHold: holdQty > 0 ? pct(nowGmv + holdGmv, fullGmv) : null,
    holdQty, holdDays: holdQty > 0 && leaveDay ? Math.max(0, daysBetween(today, leaveDay)) : null, holdSources,
    cancelQty, cancelLoss: r2(cancelLoss), missingMrp, fullGmv: r2(fullGmv), filledGmv: r2(nowGmv),
  };
};

/**
 * The PO's own numbers for a PO the engine does not plan: open qty, value, GMV (no fill, loss, hold). PURE.
 * 2026-12-24 (PM: PO qty / available / allotted on every PO): availableQty = units of its SKUs on the shelf at its
 * warehouse now, up to the PO qty per line (`shelf`); NOT reserved for it (the engine does not plan it).
 */
export const factsOf = (lines: { sku?: string; remaining: number; unitPrice: number; ordered: number; mrp?: number | null }[], shelf?: (sku: string) => number): PoOutcome => {
  let poQty = 0, poValue = 0, gmvValue = 0, missingMrp = 0, availableQty = 0;
  for (const l of lines) {
    if ((l.mrp ?? null) === null && l.ordered > 0) missingMrp += 1;
    poQty += l.remaining; poValue += l.remaining * l.unitPrice; gmvValue += l.remaining * (l.mrp ?? 0);
    if (shelf && l.sku && l.remaining > 0) availableQty += Math.min(l.remaining, Math.max(0, shelf(l.sku)));
  }
  return {
    poQty, poValue: r2(poValue), gmvValue: r2(gmvValue), availableQty, lossPo: 0, lossGmv: 0, fillNow: null, fillIfHold: null,
    holdQty: 0, holdDays: null, holdSources: [], cancelQty: 0, cancelLoss: 0, missingMrp, fullGmv: 0, filledGmv: 0, notWorked: true,
  };
};
