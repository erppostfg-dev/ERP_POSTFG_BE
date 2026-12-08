/*
 * Loads master_pincodes (2026-12-08, modules/pincodes) from the India Post "All India Pincode Directory" CSV (data.gov.in,
 * all_india_PO_list_without_APS_offices_ver2_lat_long.csv: one row per post office). DRY RUN by default.
 *
 *   npm run pincodes:load -- --file "<csv>" [--apply]
 * Insert new / update changed pincodes; nothing is deleted. Run again whenever a newer directory is published.
 */
import 'reflect-metadata';
import fs from 'fs';
import { AppDataSource } from '../config/data-source';
import { PINCODES } from '../constants/pincodes';
import { loadPincodes, pincodesFromDirectory } from '../modules/pincodes/pincodes';
import { readRows } from '../modules/intransit/sources/files';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes('--apply');

const main = async () => {
  const file = arg('file');
  if (!file || !fs.existsSync(file)) throw new Error('usage: npm run pincodes:load -- --file "<directory csv>" [--apply]');
  const grid = readRows(new Uint8Array(fs.readFileSync(file)));
  const head = (grid[0] ?? []).map((h) => h.trim());
  const at = (c: string) => head.indexOf(c);
  const [pi, di, si] = [at(PINCODES.COL.PINCODE), at(PINCODES.COL.DISTRICT), at(PINCODES.COL.STATE)];
  if (pi < 0 || di < 0 || si < 0) throw new Error(`columns ${Object.values(PINCODES.COL).join(', ')} needed in row 1 (found: ${head.join(', ')})`);
  const list = pincodesFromDirectory(grid.slice(1).map((r) => ({ pincode: r[pi] ?? '', district: r[di] ?? '', state: r[si] ?? '' })));
  const states = new Map<string, number>();
  for (const p of list) states.set(p.state, (states.get(p.state) ?? 0) + 1);
  await AppDataSource.initialize();
  const r = await loadPincodes(list, APPLY);
  console.log(`${APPLY ? 'APPLIED' : 'DRY RUN'} on ${String(AppDataSource.options.database)}: ${grid.length - 1} post offices -> ${r.total} pincodes; new ${r.added}, changed ${r.changed}, same ${r.same}`);
  console.log(`  states (${states.size}): ${[...states.entries()].sort().map(([s, n]) => `${s} ${n}`).join(', ')}`);
  if (!APPLY) console.log('Nothing written. Add --apply to load.');
  await AppDataSource.destroy();
};

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
