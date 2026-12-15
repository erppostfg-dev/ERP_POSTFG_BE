import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import {
  ANALYTICS_NIGHT as N, ANALYTICS_VIEW, DATA_GAP, INSIGHTS, IST_OFFSET_MS, OPEN_STAGE, PEOPLE_LOG_SOURCES, PO_GROUP, PO_GROUPS,
  PO_TEAM_COLUMNS, PO_TEAM_LABEL, PO_TEAM_ORDER, PoGroup, PoTeam, TABLES,
} from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { log } from '../../utils/logger';
import { logError } from '../../utils/classify-error';
import { istClock, readKey, saveKey } from '../pepims-sync/sync-runner';
import { base, num, text } from './po-received';

/*
 * Deep dive (night insights, 2026-12-15, user: "deep overview on the heavy calculations on the db with all the channels at
 * a higher level: what is happening in the POs activity, useful for business improvement"; everything lives in PO
 * Overview now, no PEPIMS sync). Once a night (02:00 IST, catch-up until 07:00) on each server's OWN database, never on a
 * laptop. Reads PO Overview in a few grouped queries, one after the other, and writes ONE app_state row (ANALYTICS_NIGHT.KEY);
 * the page reads that row as it is. Up to yesterday (IST). Sections:
 *   groups      per PO group: POs, value, dispatched / cancelled / open, on time
 *   journey     A1 days per stage (PO date -> RTS -> dispatch -> invoice -> delivery) by channel + warehouse
 *   deadlines   A2 dispatched by the PO expiry / appointment, late value, open POs already past expiry
 *   appointments A3 rescheduled how often, days pushed, by channel
 *   open        A4 open POs today by age bucket x stage, value, oldest
 *   money       B5 invoiced vs ordered, short value, fill rate where dispatched qty exists, closed reasons
 *               B6 cancelled by channel x month + reasons; B7 PO date -> invoice days
 *   channels    C rhythm / quiet, weekdays, new + lost SKUs, top SKUs not ordered, concentration, steady SKUs, run rate
 *   team        D8 updates per team (people vs the app / Uniware), per day, dates typed late
 *   gaps        D9 missing data per type, by channel, biggest POs to fix
 * Switch: ANALYTICS_NIGHT_ENABLED=false. npm run analytics:night = dry run (prints), --apply saves.
 */

type Raw = Record<string, unknown>;
const DAY_MS = 86_400_000;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const diffDays = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const monthStart = (d: string, back = 0) => {
  const [y, m] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 10);
};
const daysInMonth = (d: string) => {
  const [y, m] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const DAY_RE = /^\d{4}-\d{2}-\d{2}/;
const dayOf = (v: unknown): string | null => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = text(v).trim();
  return DAY_RE.test(s) ? s.slice(0, 10) : null;
};
const round = (n: number) => Math.round(n);
const pct1 = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 10) / 10;
};
const groupBy = <T, K>(xs: T[], key: (x: T) => K) => {
  const m = new Map<K, T[]>();
  for (const x of xs) {
    const k = key(x);
    const a = m.get(k);
    if (a) a.push(x);
    else m.set(k, [x]);
  }
  return m;
};
const posBetween = (from: string, to: string, groups: readonly PoGroup[]) =>
  base({ from, to, view: ANALYTICS_VIEW.CHANNEL, poGroup: [...groups], channel: [], brand: [], sku: [], status: [] }, from, to);
const SKU = `COALESCE(d.skuCode, '')`;
const SKU_NAME = `MAX(COALESCE(ms.name, d.skuName))`;

export interface SkuRef { sku: string; name: string | null; value: number }
export interface PoRef { uid: number; poNumber: string; channel: string; value: number; days: number | null }
type Steps = { poToRts: number | null; rtsToDispatch: number | null; dispatchToInvoice: number | null; poToDispatch: number | null; dispatchToDelivery: number | null; pos: number };
export interface NightInsights {
  asOf: string;
  ranAt: string;
  ms: number;
  windows: { journeyFrom: string; teamFrom: string; rhythmFrom: string; recentFrom: string; beforeFrom: string; trendMonths: string[]; runRateMonths: string[]; month: string };
  groups: { group: string; pos: number; value: number; dispatched: number; cancelled: number; open: number; openValue: number; onTimePct: number | null }[];
  journey: { overall: Steps; byChannel: (Steps & { channel: string })[]; byWarehouse: (Steps & { facility: string })[] };
  deadlines: {
    checked: number; onTime: number; late: number; lateValue: number; onTimePct: number | null;
    apptChecked: number; apptKept: number; pastExpiryOpen: number; pastExpiryValue: number;
    byChannel: { channel: string; checked: number; onTimePct: number; lateValue: number; pastExpiryOpen: number; pastExpiryValue: number }[];
  };
  appointments: { pos: number; rescheduled: number; avgChanges: number; medianDaysPushed: number | null; byChannel: { channel: string; pos: number; rescheduled: number; medianDaysPushed: number | null }[] };
  open: {
    pos: number; value: number; buckets: { label: string; pos: number; value: number }[];
    byStage: { stage: string; pos: number; value: number; medianAge: number | null }[];
    grid: { stage: string; bucket: string; pos: number; value: number }[];
    oldest: (PoRef & { stage: string })[];
  };
  money: {
    invoicedPos: number; invoicedValue: number; orderedValue: number; shortValue: number; invoicedPct: number | null;
    fill: { pos: number; orderedQty: number; dispatchedQty: number; pct: number | null };
    closed: { reason: string; pos: number; value: number }[];
    byChannel: { channel: string; orderedValue: number; invoicedValue: number; shortValue: number; poToInvoiceDays: number | null }[];
    poToInvoiceDays: number | null;
    cancelled: { pos: number; value: number; share: number; byMonth: { month: string; pos: number; value: number }[]; byChannel: { channel: string; pos: number; value: number }[]; reasons: { reason: string; pos: number; value: number }[] };
  };
  rhythm: { channel: string; pos: number; value: number; avgPoValue: number; posPerWeek: number; orderDays: number; usualGapDays: number | null; lastPo: string; daysSince: number; quiet: boolean }[];
  weekdays: { day: number; pos: number; value: number }[];
  newLost: { channel: string; newCount: number; lostCount: number; newValue: number; lostValue: number; newSkus: SkuRef[]; lostSkus: SkuRef[] }[];
  whitespace: { topSkus: SkuRef[]; channels: { channel: string; missing: SkuRef[] }[] };
  concentration: { channel: string; value: number; topShare: number; skus: number; top: SkuRef[] }[];
  steady: { growers: { sku: string; name: string | null; months: number[] }[]; fallers: { sku: string; name: string | null; months: number[] }[] };
  runRate: { channel: string; usualMonth: number; soFar: number; projected: number; pct: number | null }[];
  team: {
    total: number; people: number; system: number; perDay: number;
    byTeam: { team: string; label: string; people: number; system: number; perDay: number; topFields: { field: string; n: number }[] }[];
    byDay: { day: string; people: number; system: number }[];
    lateEntry: { field: string; label: string; n: number; medianLagDays: number | null; latePct: number }[];
  };
  gaps: { type: string; pos: number; value: number; byChannel: { channel: string; pos: number }[]; top: PoRef[] }[];
}

interface Po {
  uid: number; poNumber: string; channel: string; group: string; facility: string; poDate: string;
  rts: string | null; dispatch: string | null; invoice: string | null; delivery: string | null; expiry: string | null;
  appt: string | null; firstAppt: string | null; statusPlanning: string; statusWarehouse: string; statusLogistics: string; uniware: string;
  invoiceValue: number | null; closedReason: string | null; value: number; qty: number; dispatchedQty: number; dispLines: number;
}

const CANCELLED_TEXT = INSIGHTS.CANCELLED_PLANNING;
const isCancelled = (p: Po) => p.statusPlanning === CANCELLED_TEXT || p.uniware.toUpperCase().startsWith(INSIGHTS.CANCELLED_UNIWARE_PREFIX) || !!p.closedReason;
const DISPATCHED_WORDS = ['dispatched', 'inward done', 'delivered'];
const isDispatched = (p: Po) => !!p.dispatch || [p.statusLogistics, p.statusWarehouse].some((s) => DISPATCHED_WORDS.includes(s.toLowerCase()))
  || p.uniware.toUpperCase().startsWith('COMPLETE');
const stageOf = (p: Po): string => {
  const w = p.statusWarehouse.toLowerCase();
  if (p.uniware.toLowerCase().includes('not in uniware') || !p.uniware) return OPEN_STAGE.NOT_IN_UNIWARE;
  if (w === 'rts' || p.rts) return OPEN_STAGE.RTS;
  if (w === 'packed') return OPEN_STAGE.PACKED;
  if (w === 'picking') return OPEN_STAGE.PICKING;
  return OPEN_STAGE.WAITING;
};
const step = (a: string | null, b: string | null) => (a && b && b >= a ? diffDays(a, b) : null);
const stepsOf = (ps: Po[]): Steps => {
  const m = (f: (p: Po) => number | null) => median(ps.map(f).filter((x): x is number => x !== null));
  return {
    pos: ps.length,
    poToRts: m((p) => step(p.poDate, p.rts)), rtsToDispatch: m((p) => step(p.rts, p.dispatch)),
    dispatchToInvoice: m((p) => step(p.dispatch, p.invoice)), poToDispatch: m((p) => step(p.poDate, p.dispatch)),
    dispatchToDelivery: m((p) => step(p.dispatch, p.delivery)),
  };
};
const ref = (p: Po, days: number | null): PoRef => ({ uid: p.uid, poNumber: p.poNumber, channel: p.channel, value: round(p.value), days });

/** Field -> the PO Overview team that owns it (PO_TEAM_COLUMNS). */
const FIELD_TEAM = new Map<string, PoTeam>();
const FIELD_LABEL = new Map<string, string>();
for (const t of PO_TEAM_ORDER) for (const c of PO_TEAM_COLUMNS[t]) { FIELD_TEAM.set(c.field, t); FIELD_LABEL.set(c.field, c.label); }
const LATE_FIELDS = ['rtsDate', 'dispatchDate', 'invoiceDate', 'deliveryDate'];
const OTHER_TEAM = 'other';

// ---------------------------------------------------------------------------------------------------------------------
const loadPos = async (from: string, to: string): Promise<Po[]> => {
  const q = posBetween(from, to, PO_GROUPS);
  const rows = await AppDataSource.query<Raw[]>(
    `SELECT po.uid AS uid, MAX(po.poNumber) AS poNumber, MAX(COALESCE(po.channel, '')) AS channel, MAX(po.poGroup) AS grp,
       MAX(COALESCE(NULLIF(TRIM(po.facility), ''), '(no warehouse)')) AS facility, MAX(po.poDate) AS poDate,
       MAX(po.rtsDate) AS rts, MAX(po.dispatchDate) AS dispatch, MAX(po.invoiceDate) AS invoice, MAX(po.deliveryDate) AS delivery,
       MAX(po.labelsLink) AS expiry, MAX(po.currentAppointmentDate) AS appt, MAX(COALESCE(po.firstAppointmentDateCOPT, po.firstAppointmentDate)) AS firstAppt,
       MAX(COALESCE(po.statusPlanning, '')) AS sp, MAX(COALESCE(po.statusWarehouse, '')) AS sw, MAX(COALESCE(po.statusLogistics, '')) AS sl,
       MAX(COALESCE(po.uniwareStatus, '')) AS uw, MAX(po.invoiceValue) AS invoiceValue, MAX(po.balanceClosedReason) AS closedReason,
       COALESCE(SUM(d.poValue), 0) AS value, COALESCE(SUM(d.qty), 0) AS qty,
       COALESCE(SUM(d.dispatchedQty), 0) AS dispatchedQty, SUM(d.dispatchedQty IS NOT NULL) AS dispLines
     ${q.sql} GROUP BY po.uid`, q.params);
  return rows.map((r) => ({
    uid: num(r.uid), poNumber: text(r.poNumber), channel: text(r.channel), group: text(r.grp) || PO_GROUP.CHANNEL, facility: text(r.facility),
    poDate: dayOf(r.poDate) ?? from, rts: dayOf(r.rts), dispatch: dayOf(r.dispatch), invoice: dayOf(r.invoice), delivery: dayOf(r.delivery),
    expiry: dayOf(r.expiry), appt: dayOf(r.appt), firstAppt: dayOf(r.firstAppt),
    statusPlanning: text(r.sp), statusWarehouse: text(r.sw), statusLogistics: text(r.sl), uniware: text(r.uw),
    invoiceValue: r.invoiceValue == null ? null : num(r.invoiceValue), closedReason: (r.closedReason as string | null) || null,
    value: num(r.value), qty: num(r.qty), dispatchedQty: num(r.dispatchedQty), dispLines: num(r.dispLines),
  }));
};

const sectionPoActivity = (pos: Po[], asOf: string, apptChanges: Map<number, number>) => {
  const live = pos.filter((p) => !isCancelled(p));
  const done = live.filter(isDispatched);
  const open = live.filter((p) => !isDispatched(p));
  const onTimeOf = (ps: Po[]) => {
    const checked = ps.filter((p) => p.dispatch && p.expiry);
    const late = checked.filter((p) => (p.dispatch ?? '') > (p.expiry ?? ''));
    return { checked, late };
  };

  // groups
  const groups = [...groupBy(pos, (p) => p.group)].map(([group, ps]) => {
    const l = ps.filter((p) => !isCancelled(p));
    const o = l.filter((p) => !isDispatched(p));
    const t = onTimeOf(l.filter(isDispatched));
    return {
      group, pos: ps.length, value: round(ps.reduce((s, p) => s + p.value, 0)), dispatched: l.length - o.length, cancelled: ps.length - l.length,
      open: o.length, openValue: round(o.reduce((s, p) => s + p.value, 0)), onTimePct: t.checked.length ? pct1(t.checked.length - t.late.length, t.checked.length) : null,
    };
  }).sort((a, b) => b.value - a.value);

  // A1 journey
  const bigChannels = [...groupBy(done, (p) => p.channel)].sort((a, b) => b[1].length - a[1].length).slice(0, N.CHANNEL_ROWS);
  const journey = {
    overall: stepsOf(done),
    byChannel: bigChannels.map(([channel, ps]) => ({ channel, ...stepsOf(ps) })),
    byWarehouse: [...groupBy(done, (p) => p.facility)].sort((a, b) => b[1].length - a[1].length).slice(0, N.CHANNEL_ROWS).map(([facility, ps]) => ({ facility, ...stepsOf(ps) })),
  };

  // A2 deadlines
  const t = onTimeOf(done);
  const apptChecked = done.filter((p) => p.dispatch && p.appt);
  const pastExpiry = open.filter((p) => p.expiry && p.expiry < asOf);
  const deadlines = {
    checked: t.checked.length, onTime: t.checked.length - t.late.length, late: t.late.length, lateValue: round(t.late.reduce((s, p) => s + p.value, 0)),
    onTimePct: t.checked.length ? pct1(t.checked.length - t.late.length, t.checked.length) : null,
    apptChecked: apptChecked.length, apptKept: apptChecked.filter((p) => (p.dispatch ?? '') <= (p.appt ?? '')).length,
    pastExpiryOpen: pastExpiry.length, pastExpiryValue: round(pastExpiry.reduce((s, p) => s + p.value, 0)),
    byChannel: [...groupBy(live, (p) => p.channel)].map(([channel, ps]) => {
      const x = onTimeOf(ps.filter(isDispatched));
      const pe = ps.filter((p) => !isDispatched(p) && p.expiry && p.expiry < asOf);
      return {
        channel, checked: x.checked.length, onTimePct: pct1(x.checked.length - x.late.length, x.checked.length),
        lateValue: round(x.late.reduce((s, p) => s + p.value, 0)), pastExpiryOpen: pe.length, pastExpiryValue: round(pe.reduce((s, p) => s + p.value, 0)),
      };
    }).filter((c) => c.checked || c.pastExpiryOpen).sort((a, b) => b.lateValue + b.pastExpiryValue - (a.lateValue + a.pastExpiryValue)).slice(0, N.CHANNEL_ROWS),
  };

  // A3 appointments
  const withAppt = live.filter((p) => p.appt);
  const pushed = (p: Po) => (p.firstAppt && p.appt && p.appt > p.firstAppt ? diffDays(p.firstAppt, p.appt) : null);
  const resched = (p: Po) => (apptChanges.get(p.uid) ?? 0) > 0 || pushed(p) !== null;
  const appointments = {
    pos: withAppt.length, rescheduled: withAppt.filter(resched).length,
    avgChanges: withAppt.length ? Math.round((withAppt.reduce((s, p) => s + (apptChanges.get(p.uid) ?? 0), 0) / withAppt.length) * 10) / 10 : 0,
    medianDaysPushed: median(withAppt.map(pushed).filter((x): x is number => x !== null)),
    byChannel: [...groupBy(withAppt, (p) => p.channel)].map(([channel, ps]) => ({
      channel, pos: ps.length, rescheduled: ps.filter(resched).length, medianDaysPushed: median(ps.map(pushed).filter((x): x is number => x !== null)),
    })).sort((a, b) => b.rescheduled - a.rescheduled).slice(0, N.CHANNEL_ROWS),
  };

  // A4 open POs by age x stage
  const [b1, b2, b3] = N.AGE_BUCKETS;
  const bucketOf = (age: number) => (age <= b1 ? `0-${b1} days` : age <= b2 ? `${b1 + 1}-${b2} days` : age <= b3 ? `${b2 + 1}-${b3} days` : `${b3 + 1}+ days`);
  const bucketLabels = [`0-${b1} days`, `${b1 + 1}-${b2} days`, `${b2 + 1}-${b3} days`, `${b3 + 1}+ days`];
  const openRows = open.map((p) => ({ p, age: Math.max(0, diffDays(p.poDate, asOf)), stage: stageOf(p) }));
  const openSec = {
    pos: open.length, value: round(open.reduce((s, p) => s + p.value, 0)),
    buckets: bucketLabels.map((label) => {
      const g = openRows.filter((r) => bucketOf(r.age) === label);
      return { label, pos: g.length, value: round(g.reduce((s, r) => s + r.p.value, 0)) };
    }),
    byStage: Object.values(OPEN_STAGE).map((stage) => {
      const g = openRows.filter((r) => r.stage === stage);
      return { stage, pos: g.length, value: round(g.reduce((s, r) => s + r.p.value, 0)), medianAge: median(g.map((r) => r.age)) };
    }),
    grid: Object.values(OPEN_STAGE).flatMap((stage) => bucketLabels.map((bucket) => {
      const g = openRows.filter((r) => r.stage === stage && bucketOf(r.age) === bucket);
      return { stage, bucket, pos: g.length, value: round(g.reduce((s, r) => s + r.p.value, 0)) };
    })),
    oldest: [...openRows].sort((a, b) => b.age - a.age || b.p.value - a.p.value).slice(0, N.GAP_SAMPLES).map((r) => ({ ...ref(r.p, r.age), stage: r.stage })),
  };

  // B5 / B6 / B7 money
  const oddInvoice = (p: Po) => p.invoiceValue !== null && p.invoiceValue > p.value * N.INVOICE_MAX_RATIO;
  const invoiced = live.filter((p) => p.invoiceValue !== null && p.invoiceValue > 0 && !oddInvoice(p));
  const short = (p: Po) => Math.max(0, p.value - (p.invoiceValue ?? 0));
  const withDisp = live.filter((p) => p.dispLines > 0);
  const cancelled = pos.filter(isCancelled);
  const reasonOf = (p: Po) => p.closedReason ?? (p.statusPlanning === CANCELLED_TEXT ? 'Cancelled by planning' : 'Cancelled in Uniware');
  const totalValue = pos.reduce((s, p) => s + p.value, 0);
  const money = {
    invoicedPos: invoiced.length, invoicedValue: round(invoiced.reduce((s, p) => s + (p.invoiceValue ?? 0), 0)),
    orderedValue: round(invoiced.reduce((s, p) => s + p.value, 0)), shortValue: round(invoiced.reduce((s, p) => s + short(p), 0)),
    invoicedPct: invoiced.length ? pct1(invoiced.reduce((s, p) => s + (p.invoiceValue ?? 0), 0), invoiced.reduce((s, p) => s + p.value, 0)) : null,
    fill: {
      pos: withDisp.length, orderedQty: withDisp.reduce((s, p) => s + p.qty, 0), dispatchedQty: withDisp.reduce((s, p) => s + p.dispatchedQty, 0),
      pct: withDisp.length ? pct1(withDisp.reduce((s, p) => s + p.dispatchedQty, 0), withDisp.reduce((s, p) => s + p.qty, 0)) : null,
    },
    closed: [...groupBy(pos.filter((p) => p.closedReason), (p) => p.closedReason ?? '')].map(([reason, ps]) => ({ reason, pos: ps.length, value: round(ps.reduce((s, p) => s + p.value, 0)) }))
      .sort((a, b) => b.value - a.value),
    byChannel: [...groupBy(invoiced, (p) => p.channel)].map(([channel, ps]) => ({
      channel, orderedValue: round(ps.reduce((s, p) => s + p.value, 0)), invoicedValue: round(ps.reduce((s, p) => s + (p.invoiceValue ?? 0), 0)),
      shortValue: round(ps.reduce((s, p) => s + short(p), 0)), poToInvoiceDays: median(ps.map((p) => step(p.poDate, p.invoice)).filter((x): x is number => x !== null)),
    })).sort((a, b) => b.shortValue - a.shortValue).slice(0, N.CHANNEL_ROWS),
    poToInvoiceDays: median(invoiced.map((p) => step(p.poDate, p.invoice)).filter((x): x is number => x !== null)),
    cancelled: {
      pos: cancelled.length, value: round(cancelled.reduce((s, p) => s + p.value, 0)), share: pct1(cancelled.reduce((s, p) => s + p.value, 0), totalValue),
      byMonth: [...groupBy(cancelled, (p) => p.poDate.slice(0, 7))].map(([month, ps]) => ({ month, pos: ps.length, value: round(ps.reduce((s, p) => s + p.value, 0)) }))
        .sort((a, b) => a.month.localeCompare(b.month)),
      byChannel: [...groupBy(cancelled, (p) => p.channel)].map(([channel, ps]) => ({ channel, pos: ps.length, value: round(ps.reduce((s, p) => s + p.value, 0)) }))
        .sort((a, b) => b.value - a.value).slice(0, N.CHANNEL_ROWS),
      reasons: [...groupBy(cancelled, reasonOf)].map(([reason, ps]) => ({ reason, pos: ps.length, value: round(ps.reduce((s, p) => s + p.value, 0)) }))
        .sort((a, b) => b.value - a.value),
    },
  };

  // D9 gaps
  const apptShare = new Map([...groupBy(done, (p) => p.channel)].map(([c, ps]) => [c, ps.filter((p) => p.appt).length / ps.length]));
  const gapDefs: { type: string; ps: Po[]; days: (p: Po) => number | null }[] = [
    { type: DATA_GAP.NO_INVOICE, ps: done.filter((p) => !p.invoice && p.dispatch && diffDays(p.dispatch, asOf) > N.INVOICE_GRACE_DAYS), days: (p) => (p.dispatch ? diffDays(p.dispatch, asOf) : null) },
    { type: DATA_GAP.NO_DISPATCH_DATE, ps: done.filter((p) => !p.dispatch), days: (p) => diffDays(p.poDate, asOf) },
    { type: DATA_GAP.INVOICE_NO_DISPATCH, ps: live.filter((p) => p.invoice && !p.dispatch), days: (p) => (p.invoice ? diffDays(p.invoice, asOf) : null) },
    { type: DATA_GAP.PAST_EXPIRY, ps: pastExpiry, days: (p) => (p.expiry ? diffDays(p.expiry, asOf) : null) },
    { type: DATA_GAP.ODD_INVOICE, ps: live.filter(oddInvoice), days: (p) => (p.invoice ? diffDays(p.invoice, asOf) : null) },
    { type: DATA_GAP.NO_EXPIRY, ps: open.filter((p) => !p.expiry), days: (p) => diffDays(p.poDate, asOf) },
    {
      type: DATA_GAP.NO_APPOINTMENT,
      ps: open.filter((p) => !p.appt && (apptShare.get(p.channel) ?? 0) >= N.APPT_CHANNEL_SHARE && diffDays(p.poDate, asOf) >= N.APPT_MIN_AGE_DAYS),
      days: (p) => diffDays(p.poDate, asOf),
    },
  ];
  const gaps = gapDefs.map((g) => ({
    type: g.type, pos: g.ps.length, value: round(g.ps.reduce((s, p) => s + p.value, 0)),
    byChannel: [...groupBy(g.ps, (p) => p.channel)].map(([channel, ps]) => ({ channel, pos: ps.length })).sort((a, b) => b.pos - a.pos).slice(0, 5),
    top: [...g.ps].sort((a, b) => b.value - a.value).slice(0, N.GAP_SAMPLES).map((p) => ref(p, g.days(p))),
  }));

  return { groups, journey, deadlines, appointments, open: openSec, money, gaps };
};

// ---- team (change history) -------------------------------------------------------------------------------------------
const sectionTeam = async (teamFrom: string, asOf: string) => {
  const fromUtc = new Date(Date.parse(`${teamFrom}T00:00:00Z`) - IST_OFFSET_MS);
  const toUtc = new Date(Date.parse(`${addDays(asOf, 1)}T00:00:00Z`) - IST_OFFSET_MS);
  const people = PEOPLE_LOG_SOURCES.map(() => '?').join(', ');
  const counts = await AppDataSource.query<Raw[]>(
    `SELECT COALESCE(l.field_name, '') AS field, (l.source IN (${people})) AS person,
       DATE(DATE_ADD(l.created_at, INTERVAL ${IST_OFFSET_MS / 60_000} MINUTE)) AS day, COUNT(*) AS n
     FROM ${TABLES.SHIPMENT_LOGS} l WHERE l.created_at >= ? AND l.created_at < ? GROUP BY field, person, day`,
    [...PEOPLE_LOG_SOURCES, fromUtc, toUtc]);
  const lags = await AppDataSource.query<Raw[]>(
    `SELECT l.field_name AS field, (l.source IN (${people})) AS person,
       DATEDIFF(DATE(DATE_ADD(l.created_at, INTERVAL ${IST_OFFSET_MS / 60_000} MINUTE)), LEFT(l.new_value, 10)) AS lagDays
     FROM ${TABLES.SHIPMENT_LOGS} l
     WHERE l.created_at >= ? AND l.created_at < ? AND l.field_name IN (${LATE_FIELDS.map(() => '?').join(', ')}) AND l.new_value REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}'`,
    [...PEOPLE_LOG_SOURCES, fromUtc, toUtc, ...LATE_FIELDS]);
  const rows = counts.map((r) => ({ field: text(r.field), person: num(r.person) === 1, day: dayOf(r.day) ?? '', n: num(r.n) }));
  const days = Math.max(1, diffDays(teamFrom, asOf) + 1);
  const teamOf = (f: string) => FIELD_TEAM.get(f) ?? OTHER_TEAM;
  const byTeam = [...PO_TEAM_ORDER, OTHER_TEAM].map((team) => {
    const g = rows.filter((r) => teamOf(r.field) === team);
    const p = g.filter((r) => r.person).reduce((s, r) => s + r.n, 0);
    const sys = g.filter((r) => !r.person).reduce((s, r) => s + r.n, 0);
    const fields = [...groupBy(g.filter((r) => r.field), (r) => r.field)].map(([field, x]) => ({ field: FIELD_LABEL.get(field) ?? field, n: x.reduce((s, r) => s + r.n, 0) }))
      .sort((a, b) => b.n - a.n).slice(0, 4);
    return { team, label: team === OTHER_TEAM ? 'Other / system' : PO_TEAM_LABEL[team as PoTeam], people: p, system: sys, perDay: Math.round(((p + sys) / days) * 10) / 10, topFields: fields };
  }).filter((t) => t.people || t.system);
  const byDay = [...groupBy(rows, (r) => r.day)].map(([day, g]) => ({ day, people: g.filter((r) => r.person).reduce((s, r) => s + r.n, 0), system: g.filter((r) => !r.person).reduce((s, r) => s + r.n, 0) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const lagRows = lags.map((r) => ({ field: text(r.field), lag: r.lagDays == null ? null : num(r.lagDays) })).filter((r): r is { field: string; lag: number } => r.lag !== null && r.lag >= 0);
  const lateEntry = LATE_FIELDS.map((field) => {
    const ls = lagRows.filter((r) => r.field === field).map((r) => r.lag);
    return { field, label: FIELD_LABEL.get(field) ?? field, n: ls.length, medianLagDays: median(ls), latePct: pct1(ls.filter((x) => x > N.LATE_ENTRY_DAYS).length, ls.length) };
  }).filter((x) => x.n);
  const total = rows.reduce((s, r) => s + r.n, 0);
  const ppl = rows.filter((r) => r.person).reduce((s, r) => s + r.n, 0);
  return { total, people: ppl, system: total - ppl, perDay: Math.round((total / days) * 10) / 10, byTeam, byDay, lateEntry };
};

// ---- channels + SKUs (Channel POs) -----------------------------------------------------------------------------------
const sectionChannels = async (asOf: string) => {
  const rhythmFrom = addDays(asOf, -(N.RHYTHM_DAYS - 1));
  const recentFrom = addDays(asOf, -(N.RECENT_DAYS - 1));
  const beforeFrom = addDays(recentFrom, -N.BEFORE_DAYS);
  const trendFrom = monthStart(asOf, N.TREND_MONTHS);
  const thisMonth = monthStart(asOf);
  const trendMonths = Array.from({ length: N.TREND_MONTHS }, (_, i) => monthStart(asOf, N.TREND_MONTHS - i).slice(0, 7));
  const runRateMonths = trendMonths.slice(-N.RUN_RATE_MONTHS);
  const oldest = [beforeFrom, rhythmFrom].sort()[0];
  const CH = [PO_GROUP.CHANNEL];

  const q1 = posBetween(rhythmFrom, asOf, CH);
  const byDay = await AppDataSource.query<Raw[]>(
    `SELECT COALESCE(po.channel, '') AS channel, po.poDate AS day, COUNT(DISTINCT po.uid) AS pos, COALESCE(SUM(d.poValue), 0) AS value
     ${q1.sql} GROUP BY channel, po.poDate`, q1.params);
  const q2 = posBetween(oldest, asOf, CH);
  const bySku = await AppDataSource.query<Raw[]>(
    `SELECT COALESCE(po.channel, '') AS channel, ${SKU} AS sku, ${SKU_NAME} AS name,
       COALESCE(SUM(CASE WHEN po.poDate >= ? THEN d.poValue END), 0) AS recent,
       COALESCE(SUM(CASE WHEN po.poDate >= ? AND po.poDate < ? THEN d.poValue END), 0) AS before90,
       COALESCE(SUM(CASE WHEN po.poDate >= ? THEN d.poValue END), 0) AS last90
     ${q2.sql} GROUP BY channel, sku`, [recentFrom, beforeFrom, recentFrom, rhythmFrom, ...q2.params]);
  const q3 = posBetween(trendFrom, addDays(thisMonth, -1), CH);
  const byMonth = await AppDataSource.query<Raw[]>(
    `SELECT ${SKU} AS sku, ${SKU_NAME} AS name, DATE_FORMAT(po.poDate, '%Y-%m') AS month, COALESCE(SUM(d.poValue), 0) AS value
     ${q3.sql} GROUP BY sku, month`, q3.params);
  const q4 = posBetween(monthStart(asOf, N.RUN_RATE_MONTHS), asOf, CH);
  const chMonth = await AppDataSource.query<Raw[]>(
    `SELECT COALESCE(po.channel, '') AS channel, DATE_FORMAT(po.poDate, '%Y-%m') AS month, COALESCE(SUM(d.poValue), 0) AS value
     ${q4.sql} GROUP BY channel, month`, q4.params);

  const days = byDay.map((r) => ({ channel: text(r.channel), day: dayOf(r.day) ?? '', pos: num(r.pos), value: num(r.value) }));
  const rhythm = [...groupBy(days, (d) => d.channel)].map(([channel, g]) => {
    const ds = [...g].sort((a, b) => a.day.localeCompare(b.day));
    const pos = ds.reduce((t, d) => t + d.pos, 0);
    const value = ds.reduce((t, d) => t + d.value, 0);
    const first = ds[0].day;
    const last = ds[ds.length - 1].day;
    const usualGapDays = ds.length > 1 ? Math.round((diffDays(first, last) / (ds.length - 1)) * 10) / 10 : null;
    const daysSince = diffDays(last, asOf);
    const quiet = usualGapDays !== null && daysSince > Math.max(N.MIN_QUIET_DAYS, N.QUIET_GAPS * usualGapDays);
    return { channel, pos, value: round(value), avgPoValue: pos ? round(value / pos) : 0, posPerWeek: Math.round((pos / (N.RHYTHM_DAYS / 7)) * 10) / 10, orderDays: ds.length, usualGapDays, lastPo: last, daysSince, quiet };
  }).filter((r) => r.value >= N.MIN_CHANNEL_VALUE || r.quiet).sort((a, b) => b.value - a.value);
  const weekdays = Array.from({ length: 7 }, (_, day) => {
    const ds = days.filter((d) => new Date(`${d.day}T00:00:00Z`).getUTCDay() === day);
    return { day, pos: ds.reduce((t, d) => t + d.pos, 0), value: round(ds.reduce((t, d) => t + d.value, 0)) };
  });

  const rows = bySku.map((r) => ({ channel: text(r.channel), sku: text(r.sku), name: (r.name as string | null) ?? null, recent: num(r.recent), before: num(r.before90), last90: num(r.last90) }))
    .filter((r) => r.sku);
  const big = new Set(rhythm.filter((r) => r.value >= N.MIN_CHANNEL_VALUE).map((r) => r.channel));
  const sref = (r: { sku: string; name: string | null }, value: number): SkuRef => ({ sku: r.sku, name: r.name, value: round(value) });
  const newLost = [...big].map((channel) => {
    const rs = rows.filter((r) => r.channel === channel);
    const fresh = rs.filter((r) => r.recent > 0 && r.before === 0).sort((a, b) => b.recent - a.recent);
    const lost = rs.filter((r) => r.before > 0 && r.recent === 0).sort((a, b) => b.before - a.before);
    return {
      channel, newCount: fresh.length, lostCount: lost.length, newValue: round(fresh.reduce((t, r) => t + r.recent, 0)), lostValue: round(lost.reduce((t, r) => t + r.before, 0)),
      newSkus: fresh.slice(0, N.PER_CHANNEL).map((r) => sref(r, r.recent)), lostSkus: lost.slice(0, N.PER_CHANNEL).map((r) => sref(r, r.before)),
    };
  }).filter((c) => c.newCount || c.lostCount).sort((a, b) => b.lostValue - a.lostValue);
  const skuTotal = new Map<string, SkuRef>();
  for (const r of rows) {
    if (!r.last90) continue;
    const s = skuTotal.get(r.sku) ?? { sku: r.sku, name: r.name, value: 0 };
    s.value += r.last90;
    skuTotal.set(r.sku, s);
  }
  const topSkus = [...skuTotal.values()].sort((a, b) => b.value - a.value).slice(0, N.WHITESPACE_TOP_SKUS).map((s) => ({ ...s, value: round(s.value) }));
  const whitespace = {
    topSkus,
    channels: [...big].map((channel) => {
      const has = new Set(rows.filter((r) => r.channel === channel && r.last90 > 0).map((r) => r.sku));
      return { channel, missing: topSkus.filter((s) => !has.has(s.sku)) };
    }).filter((c) => c.missing.length).sort((a, b) => b.missing.length - a.missing.length),
  };
  const concentration = [...big].map((channel) => {
    const rs = rows.filter((r) => r.channel === channel && r.last90 > 0).sort((a, b) => b.last90 - a.last90);
    const value = rs.reduce((t, r) => t + r.last90, 0);
    const top = rs.slice(0, N.CONCENTRATION_TOP);
    return { channel, value: round(value), skus: rs.length, top: top.map((r) => sref(r, r.last90)), topShare: pct1(top.reduce((t, r) => t + r.last90, 0), value) };
  }).sort((a, b) => b.topShare - a.topShare);

  const skuMonths = new Map<string, { name: string | null; m: Map<string, number> }>();
  for (const r of byMonth) {
    const sku = text(r.sku);
    if (!sku) continue;
    const s = skuMonths.get(sku) ?? { name: (r.name as string | null) ?? null, m: new Map<string, number>() };
    s.m.set(text(r.month), num(r.value));
    skuMonths.set(sku, s);
  }
  const series = [...skuMonths].map(([sku, s]) => ({ sku, name: s.name, months: trendMonths.map((m) => round(s.m.get(m) ?? 0)) }));
  const tail = (ms: number[]) => ms.slice(-(N.STEADY_MONTHS + 1));
  const rising = (ms: number[]) => tail(ms).every((v, i, a) => i === 0 || v > a[i - 1]);
  const falling = (ms: number[]) => tail(ms).every((v, i, a) => i === 0 || v < a[i - 1]);
  const swing = (ms: number[]) => Math.abs(ms[ms.length - 1] - tail(ms)[0]);
  const steady = {
    growers: series.filter((s) => rising(s.months) && s.months[s.months.length - 1] >= N.MIN_SKU_MONTH_VALUE).sort((a, b) => swing(b.months) - swing(a.months)).slice(0, N.LIST),
    fallers: series.filter((s) => falling(s.months) && tail(s.months)[0] >= N.MIN_SKU_MONTH_VALUE).sort((a, b) => swing(b.months) - swing(a.months)).slice(0, N.LIST),
  };

  const elapsed = diffDays(thisMonth, asOf) + 1;
  const dim = daysInMonth(asOf);
  const rrDays = runRateMonths.reduce((t, m) => t + daysInMonth(`${m}-01`), 0);
  const runRate = [...groupBy(chMonth, (r) => text(r.channel))].map(([channel, rs]) => {
    const past = rs.filter((r) => runRateMonths.includes(text(r.month))).reduce((t, r) => t + num(r.value), 0);
    const soFar = rs.filter((r) => text(r.month) === asOf.slice(0, 7)).reduce((t, r) => t + num(r.value), 0);
    const usualMonth = rrDays ? (past / rrDays) * dim : 0;
    const projected = elapsed ? (soFar / elapsed) * dim : 0;
    return { channel, usualMonth: round(usualMonth), soFar: round(soFar), projected: round(projected), pct: usualMonth ? pct1(projected - usualMonth, usualMonth) : null };
  }).filter((r) => r.usualMonth >= N.MIN_CHANNEL_VALUE || r.soFar >= N.MIN_CHANNEL_VALUE).sort((a, b) => b.usualMonth - a.usualMonth);

  return { windows: { rhythmFrom, recentFrom, beforeFrom, trendMonths, runRateMonths, month: asOf.slice(0, 7) }, rhythm, weekdays, newLost, whitespace, concentration, steady, runRate };
};

export const computeNightInsights = async (asOf: string): Promise<NightInsights> => {
  const t0 = Date.now();
  const journeyFrom = addDays(asOf, -(N.JOURNEY_DAYS - 1));
  const teamFrom = addDays(asOf, -(N.TEAM_DAYS - 1));
  // one after the other: never several heavy reads at once
  const pos = await loadPos(journeyFrom, asOf);
  const changes = await AppDataSource.query<Raw[]>(
    `SELECT l.shipment_uid AS uid, COUNT(*) AS n FROM ${TABLES.SHIPMENT_LOGS} l
     WHERE l.field_name = 'currentAppointmentDate' AND l.old_value IS NOT NULL AND l.old_value <> '' AND l.created_at >= ? GROUP BY l.shipment_uid`,
    [new Date(Date.parse(`${journeyFrom}T00:00:00Z`) - IST_OFFSET_MS)]);
  const activity = sectionPoActivity(pos, asOf, new Map(changes.map((r) => [num(r.uid), num(r.n)])));
  const team = await sectionTeam(teamFrom, asOf);
  const ch = await sectionChannels(asOf);
  return {
    asOf, ranAt: new Date().toISOString(), ms: Date.now() - t0,
    windows: { journeyFrom, teamFrom, ...ch.windows },
    ...activity,
    rhythm: ch.rhythm, weekdays: ch.weekdays, newLost: ch.newLost, whitespace: ch.whitespace, concentration: ch.concentration, steady: ch.steady, runRate: ch.runRate,
    team,
  };
};

/** Yesterday in IST: the night run covers whole days only. */
export const nightAsOf = (now = new Date()) => new Date(now.getTime() + IST_OFFSET_MS - DAY_MS).toISOString().slice(0, 10);

type Stored = { lastDate?: string | null; data?: NightInsights | null; error?: string | null };
type NightAnswer = { data: NightInsights | null; lastDate: string | null; error: string | null };
/** Kept in memory for the whole IST day (one DB read per server per day); a new night run replaces it at once. */
let memo: { day: string; answer: NightAnswer } | null = null;
export const readNightInsights = async (): Promise<NightAnswer> => {
  const day = istClock(new Date()).date;
  if (memo?.day === day) return memo.answer;
  const v = await readKey<Stored>(N.KEY);
  const answer = { data: v.data ?? null, lastDate: v.lastDate ?? null, error: v.error ?? null };
  memo = { day, answer };
  return answer;
};

let running = false;
/** Computes and saves (the nightly timer and `npm run analytics:night -- --apply`). Never two at once. */
export const runNightInsights = async (asOf = nightAsOf()): Promise<NightInsights | null> => {
  if (running) return null;
  running = true;
  try {
    const data = await computeNightInsights(asOf);
    const prev = await readKey<Stored>(N.KEY);
    await saveKey(N.KEY, { lastDate: prev.lastDate ?? null, data, error: null });
    memo = null;
    log.info(LOG_SOURCE.APP, `[analytics-night] saved the deep dive up to ${asOf} in ${data.ms} ms`);
    return data;
  } catch (err) {
    logError(LOG_SOURCE.APP, '[analytics-night] the deep dive failed (the page keeps the last good one)', err, { asOf });
    const prev = await readKey<Stored>(N.KEY).catch(() => ({}));
    await saveKey(N.KEY, { ...prev, error: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
    memo = null;
    return null;
  } finally {
    running = false;
  }
};

/** Due = switch on, 02:00-07:00 IST, not done this IST day. The day is marked first (no re-run loop after a crash). */
export const runNightIfDue = async (now = new Date()): Promise<NightInsights | null> => {
  if (!env.analyticsNight.enabled || running) return null;
  const c = istClock(now);
  const from = N.START_IST.HOUR * 60 + N.START_IST.MINUTE;
  if (c.minutes < from || c.minutes >= N.END_HOUR_IST * 60) return null;
  const prev = await readKey<Stored>(N.KEY);
  if (prev.lastDate === c.date) return null;
  await saveKey(N.KEY, { ...prev, lastDate: c.date });
  return runNightInsights(nightAsOf(now));
};

let timer: NodeJS.Timeout | null = null;
export const startAnalyticsNightTimer = () => {
  if (timer) return;
  const tick = () => void runNightIfDue().catch((err: unknown) => logError(LOG_SOURCE.APP, '[analytics-night] check failed', err));
  timer = setInterval(tick, N.CHECK_MS);
  timer.unref();
};
