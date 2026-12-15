/*
 * Operations Analytics night insights by hand (modules/analytics/night.ts). DRY RUN by default: reads the POs and prints
 * what the page would show, writes nothing. --apply also saves it (one app_state row, as the nightly run does).
 *
 *   npm run analytics:night -- [--as-of YYYY-MM-DD] [--apply]
 */
import 'reflect-metadata';
import { AppDataSource } from '../config/data-source';
import { computeNightInsights, nightAsOf, runNightInsights } from '../modules/analytics/night';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const main = async () => {
  const asOf = arg('as-of') ?? nightAsOf();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error('usage: npm run analytics:night -- [--as-of YYYY-MM-DD] [--apply]');
  await AppDataSource.initialize();
  const apply = process.argv.includes('--apply');
  const r = apply ? await runNightInsights(asOf) : await computeNightInsights(asOf);
  if (!r) throw new Error('not computed (see the log)');
  console.log(`${apply ? 'SAVED' : 'DRY RUN (nothing saved)'} up to ${r.asOf} in ${r.ms} ms`);
  console.log(`groups: ${r.groups.map((g) => `${g.group} ${g.pos} POs open ${g.open} on-time ${g.onTimePct ?? '-'}%`).join(' | ')}`);
  console.log(`journey (median days): PO->RTS ${r.journey.overall.poToRts}, RTS->dispatch ${r.journey.overall.rtsToDispatch}, dispatch->invoice ${r.journey.overall.dispatchToInvoice}, PO->dispatch ${r.journey.overall.poToDispatch}`);
  console.log(`deadlines: on time ${r.deadlines.onTimePct}% of ${r.deadlines.checked}, late value ${r.deadlines.lateValue}, open past expiry ${r.deadlines.pastExpiryOpen} (${r.deadlines.pastExpiryValue})`);
  console.log(`appointments: ${r.appointments.pos} POs, rescheduled ${r.appointments.rescheduled}, pushed median ${r.appointments.medianDaysPushed} d`);
  console.log(`open: ${r.open.pos} POs ${r.open.value}; buckets ${r.open.buckets.map((b) => `${b.label}:${b.pos}`).join(' ')}; stages ${r.open.byStage.map((s) => `${s.stage}:${s.pos}`).join(' ')}`);
  console.log(`money: invoiced ${r.money.invoicedPct}% (short ${r.money.shortValue}), fill ${r.money.fill.pct ?? '-'}% on ${r.money.fill.pos} POs, PO->invoice ${r.money.poToInvoiceDays} d, cancelled ${r.money.cancelled.share}%`);
  console.log(`team: ${r.team.total} updates (${r.team.people} people), ${r.team.byTeam.map((t) => `${t.label} ${t.people}/${t.system}`).join(', ')}; late entry ${r.team.lateEntry.map((l) => `${l.label} ${l.medianLagDays}d ${l.latePct}%`).join(', ')}`);
  console.log(`gaps: ${r.gaps.map((g) => `${g.type} ${g.pos}`).join(' | ')}`);
  console.log(`rhythm ${r.rhythm.length} channels, quiet: ${r.rhythm.filter((x) => x.quiet).map((x) => `${x.channel} (${x.daysSince} d)`).join(', ') || 'none'}`);
  console.log(`new / lost SKUs: ${r.newLost.slice(0, 5).map((c) => `${c.channel} +${c.newCount} / -${c.lostCount}`).join(', ')}`);
  console.log(`top SKUs missing: ${r.whitespace.channels.slice(0, 5).map((c) => `${c.channel} ${c.missing.length}`).join(', ')}`);
  console.log(`concentration: ${r.concentration.slice(0, 5).map((c) => `${c.channel} ${c.topShare}%`).join(', ')}`);
  console.log(`steady growers ${r.steady.growers.length}, fallers ${r.steady.fallers.length}`);
  console.log(`run rate: ${r.runRate.slice(0, 5).map((c) => `${c.channel} ${c.pct ?? '-'}%`).join(', ')}`);
  console.log(`weekdays (Sun..Sat POs): ${r.weekdays.map((w) => w.pos).join(' ')}`);
  console.log(`answer size ${Math.round(JSON.stringify(r).length / 1024)} KB`);
  await AppDataSource.destroy();
};

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
