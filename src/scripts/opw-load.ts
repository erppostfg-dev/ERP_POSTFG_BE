/*
 * Open PO Working: ONE-TIME load of the planners' Excel sheet "Channel TAT" (modules/po-working/opw-load.ts). DRY RUN by
 * default: prints the plan and writes it as CSV files to --out (matched, skipped names, conflicts, our channels missing).
 *
 *   npm run opw:load -- --file "<xlsx>" [--sheet "Channel TAT"] [--out <folder>] [--apply --by <email>]
 * Only our own channels; only EMPTY fields filled; re-runs change nothing. --apply needs the user's OK (and on prod the
 * PROD_CHECKLIST backup first).
 */
import 'reflect-metadata';
import fs from 'fs';
import path from 'path';
import { AppDataSource } from '../config/data-source';
import { OPW_EXCEL } from '../constants';
import { User } from '../entities';
import { readXlsxSheet, toCsv } from '../modules/intransit/sources/files';
import { excelRowsOf, loadChannelTat } from '../modules/po-working/opw-load';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes('--apply');
const USAGE = 'usage: npm run opw:load -- --file "<xlsx>" [--sheet "Channel TAT"] [--out <folder>] [--apply --by <email>]';

const main = async () => {
  const file = arg('file');
  if (!file || !fs.existsSync(file)) throw new Error(USAGE);
  const sheet = arg('sheet') ?? OPW_EXCEL.SHEET;
  const grid = readXlsxSheet(new Uint8Array(fs.readFileSync(file)), sheet);
  if (!grid?.length) throw new Error(`sheet "${sheet}" not found or empty in ${file}`);
  const rows = excelRowsOf(grid);

  await AppDataSource.initialize();
  const email = arg('by');
  if (APPLY && !email) throw new Error(`--apply needs --by <email> (who loaded it, for the History)\n${USAGE}`);
  const user = email ? await AppDataSource.getRepository(User).findOneBy({ email }) : null;
  if (email && !user) throw new Error(`no user ${email}`);
  const plan = await loadChannelTat(rows, APPLY, { id: user?.id ?? 0, email: email ?? '' });

  console.log(`${APPLY ? 'APPLIED' : 'DRY RUN'} on ${String(AppDataSource.options.database)}: sheet "${sheet}" ${plan.sheetRows} rows`);
  console.log(`  our channels matched: ${plan.matched.length}`);
  for (const m of plan.matched) console.log(`    ${m.channel.padEnd(24)} <- ${m.excelNames.join(' | ')}  | ${m.fills.length ? m.fills.join(', ') : 'nothing to fill'}`);
  console.log(`  conflicts (Excel spellings disagree, skipped): ${plan.conflicts.length}`);
  for (const c of plan.conflicts) console.log(`    ${c.channel}: ${c.rows.map((r) => `${r.channel} = ${r.group} / ${r.tat}`).join('; ')}`);
  console.log(`  skipped (not our channels): ${plan.skipped.length}`);
  console.log(`  our active channels NOT in the Excel: ${plan.ourChannelsNotInExcel.length}: ${plan.ourChannelsNotInExcel.join(', ')}`);
  if (plan.tableMissing) console.log('  NOTE: the opw tables are not on this DB yet (migration not run): names matched only; the write check runs after the migration.');
  if (plan.result) console.log(`  rows to write: ${JSON.stringify(plan.result.counts)}`);
  for (const r of plan.result?.rows.filter((x) => x.status === 'error') ?? []) console.log(`    ERROR ${r.key}: ${r.problems.map((p) => p.message).join('; ')}`);

  const out = arg('out');
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    const write = (name: string, rows: string[][]) => fs.writeFileSync(path.join(out, name), toCsv(rows));
    write('opw-load-matched.csv', [['Our channel', 'Excel names', 'Group', 'Closing TAT', 'PO type (suggested)', 'Filled now'],
      ...plan.matched.map((m) => [m.channel, m.excelNames.join(' | '), m.group, m.tat === null ? '' : String(m.tat), m.poType ?? '', m.fills.join(', ')])]);
    write('opw-load-skipped-names.csv', [['Excel channel name', 'Group', 'Closing TAT'], ...plan.skipped.map((r) => [r.channel, r.group, r.tat])]);
    write('opw-load-conflicts.csv', [['Our channel', 'Excel name', 'Group', 'Closing TAT'], ...plan.conflicts.flatMap((c) => c.rows.map((r) => [c.channel, r.channel, r.group, r.tat]))]);
    write('opw-load-our-channels-not-in-excel.csv', [['Our channel'], ...plan.ourChannelsNotInExcel.map((c) => [c])]);
    console.log(`  files written to ${out}`);
  }
  if (!APPLY) console.log('Nothing written to the DB. Add --apply --by <email> to load (user OK first).');
  await AppDataSource.destroy();
};

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
