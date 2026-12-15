/*
 * Open PO Working: load logistics' TAT file (tat_master.xlsx) into rate cities + pincodes + lanes
 * (modules/po-working/opw-load-tat.ts). DRY RUN by default (checked in a transaction that is rolled back; before the
 * migration: the file only): prints the plan and writes it as CSV files to --out.
 *
 *   npm run opw:load-tat -- --file "<xlsx>" [--out <folder>] [--apply --by <email>]
 * --apply needs the user's OK (and on prod the PROD_CHECKLIST backup first).
 */
import 'reflect-metadata';
import fs from 'fs';
import path from 'path';
import { AppDataSource } from '../config/data-source';
import { User } from '../entities';
import { readXlsxRows, toCsv } from '../modules/intransit/sources/files';
import { loadTat } from '../modules/po-working/opw-load-tat';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes('--apply');
const USAGE = 'usage: npm run opw:load-tat -- --file "<xlsx>" [--out <folder>] [--apply --by <email>]';

const main = async () => {
  const file = arg('file');
  if (!file || !fs.existsSync(file)) throw new Error(USAGE);
  const grid = readXlsxRows(new Uint8Array(fs.readFileSync(file)));
  if (!grid.length) throw new Error(`no rows in ${file}`);

  await AppDataSource.initialize();
  const email = arg('by');
  if (APPLY && !email) throw new Error(`--apply needs --by <email> (who loaded it, for the History)\n${USAGE}`);
  const user = email ? await AppDataSource.getRepository(User).findOneBy({ email }) : null;
  if (email && !user) throw new Error(`no user ${email}`);
  const plan = await loadTat(grid, APPLY, { id: user?.id ?? 0, email: email ?? '' });

  console.log(`${APPLY ? 'APPLIED' : 'DRY RUN'} on ${String(AppDataSource.options.database)}: ${plan.fileRows} file rows`);
  console.log(`  rate cities ${plan.rateCities.length}, pincodes ${plan.pincodes.length}, lanes ${plan.lanes.length} (copied for the same building: ${plan.lanes.filter((l) => l.copiedFrom).length})`);
  console.log(`  pincodes under two rate cities (left out): ${plan.pincodeConflicts.map((p) => `${p.pincode} = ${p.rateCities.join(' / ')}`).join('; ') || 'none'}`);
  console.log(`  lanes with different days by pincode (slowest loaded): ${plan.laneDayConflicts.length}`);
  for (const c of plan.laneDayConflicts) console.log(`    ${c.warehouse} -> ${c.rateCity} ${c.mode}: ${c.values.join(' / ')}`);
  console.log(`  rows not read: ${plan.badRows.length}`);
  for (const b of plan.badRows.slice(0, 20)) console.log(`    row ${b.row}: ${b.problem}`);
  if (plan.tableMissing) console.log('  NOTE: the opw tables are not on this DB yet (migration not run): file read only; the write check runs after the migration.');
  for (const [type, r] of Object.entries(plan.results)) {
    console.log(`  ${type}: ${JSON.stringify(r!.counts)}`);
    for (const x of r!.rows.filter((y) => y.status === 'error').slice(0, 20)) console.log(`    ERROR row ${x.row} ${x.key}: ${x.problems.map((p) => p.message).join('; ')}`);
  }

  const out = arg('out');
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    const write = (name: string, rows: string[][]) => fs.writeFileSync(path.join(out, name), toCsv(rows));
    const d = (v: number | null) => (v === null ? '' : String(v));
    write('tat-rate-cities.csv', [['Rate city'], ...plan.rateCities.map((c) => [c])]);
    write('tat-pincodes.csv', [['Pincode', 'Rate city'], ...plan.pincodes.map((p) => [p.pincode, p.rateCity])]);
    write('tat-lanes.csv', [['Warehouse', 'Rate city', 'PTL days', 'FTL days', 'Train days', 'Air days', 'Copied from'],
      ...plan.lanes.map((l) => [l.warehouse, l.rateCity, d(l.ptlDays), d(l.ftlDays), d(l.trainDays), d(l.airDays), l.copiedFrom ?? ''])]);
    write('tat-for-logistics-pincode-two-cities.csv', [['Pincode', 'Rate cities in the file'], ...plan.pincodeConflicts.map((p) => [p.pincode, p.rateCities.join(' / ')])]);
    write('tat-for-logistics-lane-days-differ.csv', [['Warehouse', 'Rate city', 'Mode', 'Days in the file (slowest loaded)'],
      ...plan.laneDayConflicts.map((c) => [c.warehouse, c.rateCity, c.mode, c.values.join(' / ')])]);
    write('tat-rows-not-read.csv', [['File row', 'Problem'], ...plan.badRows.map((b) => [String(b.row), b.problem])]);
    console.log(`  files written to ${out}`);
  }
  if (!APPLY) console.log('Nothing kept in the DB. Add --apply --by <email> to load (user OK first).');
  await AppDataSource.destroy();
};

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
