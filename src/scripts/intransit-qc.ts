/*
 * Build the QC (quick-commerce / B2B) in-transit + SOH report from a folder of inputs, as the server will.
 *
 *   npm run intransit:qc -- --in <folder> [--date YYYY-MM-DD] [--out <folder>] [--days 10] [--from 90] [--code-map]
 *
 * The folder holds PEPIMS's Shipment_Status.csv / PO_Format.csv, Uniware's Export-B2B Sale Orders.csv and
 * Export-Inventory Snapshot.csv, the in-transit masters (Final SKU Mapping, Split1, Split2, Sheet35(2), SKU-Not To
 * Consider, Location Master, Channel SKU Mapping) and the QC files (constants/intransit-qc.ts QC_INPUT_CATALOG).
 * --code-map writes QC Code Map.csv into the folder from the database first (SELECTs only). Nothing else is touched.
 */
import 'reflect-metadata';
import fs from 'fs';
import path from 'path';
import { AppDataSource } from '../config/data-source';
import { QC_CODE_MAP_FILE } from '../constants';
import { resolveFromDate } from '../modules/intransit/context';
import { checkDate } from '../modules/intransit/input-store';
import { qcCodeMapFromDb } from '../modules/intransit/qc/code-map';
import { runQcPipeline } from '../modules/intransit/qc/pipeline';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const main = async (): Promise<void> => {
  const inputDir = arg('in');
  if (!inputDir || !fs.existsSync(inputDir)) throw new Error('--in <folder with the inputs> is needed');
  const asOf = checkDate(arg('date'));
  const outputDir = path.resolve(arg('out') ?? 'storage/intransit/manual/qc');
  const days = arg('days') !== undefined ? Number(arg('days')) : undefined;
  if (days !== undefined && (!Number.isInteger(days) || days < 0)) throw new Error('--days must be a whole number');
  if (process.argv.includes('--code-map')) {
    await AppDataSource.initialize();
    fs.writeFileSync(path.join(inputDir, QC_CODE_MAP_FILE), await qcCodeMapFromDb());
    await AppDataSource.destroy();
    console.log(`${QC_CODE_MAP_FILE} written from ${String(AppDataSource.options.database)}`);
  }
  const { result } = await runQcPipeline({
    inputDir: path.resolve(inputDir), templateXlsx: '', outputDir, asOf, fromDate: resolveFromDate(arg('from') ?? '', asOf), deliveredDays: days,
  });
  console.table(result.channels.map((c) => ({
    channel: c.channel, ...c.statusUnits, totalInTransit: c.totalIntransitUnits, manualCheckPos: c.manualCheckPos, soh: c.sohUnits, total: c.units, gmv: c.gmv, cogs: c.cogs,
  })));
  for (const w of result.warnings) console.log(`WARNING ${w}`);
  console.log(`written: ${result.reportPath}`);
};

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
