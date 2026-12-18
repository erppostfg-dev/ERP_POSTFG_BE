/*
 * D2C Repunching history import (modules/d2c-repunch/import.service.ts), once. DRY RUN by default (parse + counts).
 *   --sheet <file.csv|file.xlsx>  the Google Sheet tab "Repunch Order Backup" (export that tab alone)
 *   --log <repunch_log.csv> [--runs <runs.csv>]  his console's repunch_log.db tables, exported with their column names
 *                                 (sqlite3 repunch_log.db -header -csv "SELECT * FROM repunch_log" > repunch_log.csv)
 * A re-run replaces what the last import of that kind brought; our own rows are never touched.
 *
 *   npm run d2c-repunch:import -- (--sheet <file> | --log <file> [--runs <file>]) [--apply]
 */
import 'reflect-metadata';
import fs from 'fs/promises';
import { AppDataSource } from '../config/data-source';
import { importConsoleLog, importSheet } from '../modules/d2c-repunch/import.service';
import { readXlsxRows } from '../modules/intransit/sources/files';
import { parseCsv } from '../utils/csv';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const table = async (file: string): Promise<string[][]> => {
  const raw = await fs.readFile(file);
  return /\.xlsx$/i.test(file) ? readXlsxRows(raw) : parseCsv(raw.toString('utf8'));
};

const main = async () => {
  const sheet = arg('sheet');
  const logFile = arg('log');
  if (!sheet && !logFile) throw new Error('usage: npm run d2c-repunch:import -- (--sheet <file> | --log <file> [--runs <file>]) [--apply]');
  const apply = process.argv.includes('--apply');
  await AppDataSource.initialize();
  if (sheet) {
    const r = await importSheet(await table(sheet), apply);
    console.log(`${apply ? 'IMPORTED' : 'DRY RUN (nothing written)'} sheet: ${r.rows} rows, ${r.codes} display codes, ${r.undated} with no readable date; flattened ${r.flattened}`);
    console.log(`outcomes: ${Object.entries(r.byOutcome).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  }
  if (logFile) {
    const runsFile = arg('runs');
    const r = await importConsoleLog(await table(logFile), runsFile ? await table(runsFile) : null, apply);
    console.log(`${apply ? 'IMPORTED' : 'DRY RUN (nothing written)'} console log: ${r.attempts} attempts (${r.skipped} unreadable rows left out), ${r.runs} runs; flattened ${r.flattened}`);
    console.log(`outcomes: ${Object.entries(r.byOutcome).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  }
  await AppDataSource.destroy();
};

main().catch(async (err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  if (AppDataSource.isInitialized) await AppDataSource.destroy();
  process.exit(1);
});
