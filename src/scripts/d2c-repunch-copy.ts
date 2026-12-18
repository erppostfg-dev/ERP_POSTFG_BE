/*
 * D2C Repunching night copy by hand (modules/d2c-repunch/copy.service.ts). DRY RUN by default: reads the warehouse and
 * prints what would be copied, writes nothing. --apply writes the d2c_repunch_* copies (as the 03:00 IST run does).
 * --since YYYY-MM-DD re-reads repunches from that order date (default: 3 days before the newest copied, first run 1 Jul).
 * Needs SELECT on the 4 warehouse tables for our DB login.
 *
 *   npm run d2c-repunch:copy -- [--since YYYY-MM-DD] [--apply]
 */
import 'reflect-metadata';
import { AppDataSource } from '../config/data-source';
import { runD2cRepunchCopy } from '../modules/d2c-repunch/copy.service';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const main = async () => {
  const since = arg('since');
  if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error('usage: npm run d2c-repunch:copy -- [--since YYYY-MM-DD] [--apply]');
  await AppDataSource.initialize();
  const r = await runD2cRepunchCopy({ apply: process.argv.includes('--apply'), since, log: (m) => console.log(m) });
  if (!r) throw new Error('a copy is already running');
  console.log(`${r.apply ? 'WRITTEN' : 'DRY RUN (nothing written)'} from ${r.since} in ${r.ms} ms`);
  console.log(`repunches: ${r.repunchesRead} from the sale-order export + ${r.recovered} recovered from courier tracking; reason on ${r.reasons}, requester on ${r.requesters}, ${r.invertedFixed} swapped pairs put back`);
  console.log(`courier rows: ${r.trackingRows} for ${r.trackingCodes} display codes; flattened ${r.flattened}; couriers not in the master: ${r.unmappedCouriers.join(', ') || 'none'}`);
  console.log(`refunds: ${r.refunds} -> ${r.refundKeys} lookup keys (${r.refundsBlocking} block a repunch); courier groups ${r.courierGroups}`);
  await AppDataSource.destroy();
};

main().catch(async (err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  if (AppDataSource.isInitialized) await AppDataSource.destroy();
  process.exit(1);
});
