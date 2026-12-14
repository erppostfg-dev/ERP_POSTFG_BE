import fs from 'fs';
import os from 'os';
import path from 'path';
import { gunzipSync } from 'zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppDataSource } from '../../../config/data-source';
import { env } from '../../../config/env';
import { IntransitRun } from '../../../entities';
import { Context } from '../context';
import { reportSheetBlob } from '../file-preview.service';
import { Frame } from '../frame';
import { writeQcReport } from '../qc/excel';
import { qcSheetsOrWarning, writeQcSheets } from '../qc/sheets';
import { publishQcSheets } from '../qc/store';
import { openSnapshotFile } from '../s3/snapshot';
import { useS3 } from '../s3/store';
import { S3Fake } from './s3-fake';

// file-preview's run lookup without a database: the run row comes from the repository spy below
vi.mock('../runs.service', () => ({
  getRun: vi.fn(async () => ({})), getReportFile: vi.fn(), reportDownloadName: vi.fn(), runFilePath: vi.fn(),
}));

/*
 * A B2B build's dashboard sheets (2026-12-13, plan v2 P3): Sheet35(2), Code_Mapping and PO_Not_Found_in_Export_B2B as
 * sheets/<sheet>.csv.gz (as the workbook shows them), published beside the workbook, served by the sheet routes and
 * /snapshot/file (only those sheets of the QC Report folders), never failing the build; the workbook is unchanged.
 */

const settings = { inputDir: '', templateXlsx: '', outputDir: '', asOf: '2026-12-13' };
const ctxWith = (): Context => {
  const ctx = new Context(settings);
  ctx.qcSummary = [];
  ctx.set('df_sheet35', Frame.fromRows(['SKU Code', 'Stock Type', 'Final Status', 'Final Units'], [['A1', 'Dispatched', 'Intransit', '5'], ['B2', 'SOH', '', '3,000']]));
  ctx.set('df_qc_code_mapping', Frame.fromRows(['Channel', 'Code', 'SKU Code'], [['Zepto', 'Z1', 'A1']]));
  ctx.set('df_po_not_found', Frame.fromRows(['PO Number', 'SKU Code', 'Final Status'], [['P1', 'A1', 'Intransit']]));
  ctx.set('df_final_sheet35', Frame.fromRows(['SKU Code'], [['A1']]));
  return ctx;
};
const gz = (file: string): string => gunzipSync(fs.readFileSync(file)).toString('utf8');

let root = '';
let fake: S3Fake;
const saved = { dir: '', s3: false, test: false };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-dash-'));
  fake = new S3Fake();
  useS3(fake.client());
  Object.assign(saved, { dir: env.intransit.dir, s3: env.intransit.s3Enabled, test: env.intransit.test });
  Object.assign(env.intransit, { dir: root, s3Enabled: true, test: false });
  Object.defineProperty(AppDataSource, 'isInitialized', { value: true, configurable: true, writable: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  useS3(null);
  Object.assign(env.intransit, { dir: saved.dir, s3Enabled: saved.s3, test: saved.test });
  Object.defineProperty(AppDataSource, 'isInitialized', { value: false, configurable: true, writable: true });
  fs.rmSync(root, { recursive: true, force: true });
});

describe('writeQcSheets', () => {
  it('the three sheets as gzipped CSV, Final Status Intransit named Dispatched as in the workbook', async () => {
    const written = await writeQcSheets(ctxWith(), root);
    expect(written).toEqual(['Sheet35(2)', 'Code_Mapping', 'PO_Not_Found_in_Export_B2B']);
    expect(fs.readdirSync(path.join(root, 'sheets')).sort()).toEqual(['Code_Mapping.csv.gz', 'PO_Not_Found_in_Export_B2B.csv.gz', 'Sheet35(2).csv.gz']);
    expect(gz(path.join(root, 'sheets', 'Sheet35(2).csv.gz'))).toBe('SKU Code,Stock Type,Final Status,Final Units\nA1,Dispatched,Dispatched,5\nB2,SOH,,"3,000"\n');
    expect(gz(path.join(root, 'sheets', 'PO_Not_Found_in_Export_B2B.csv.gz'))).toContain('P1,A1,Dispatched');
  });

  it('a sheet the build does not have is left out', async () => {
    const ctx = new Context(settings);
    ctx.set('df_sheet35', Frame.fromRows(['SKU Code'], [['A1']]));
    expect(await writeQcSheets(ctx, root)).toEqual(['Sheet35(2)']);
  });

  it('the workbook is byte for byte the same with the sheets written', async () => {
    const ctx = ctxWith();
    const a = path.join(root, 'a.xlsx');
    const b = path.join(root, 'b.xlsx');
    // the zip carries the time it was written: the same clock for both
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-13T06:00:00Z'));
      await writeQcReport(ctx, a, 10);
      await writeQcSheets(ctx, root);
      vi.setSystemTime(new Date('2026-12-13T06:00:00Z'));
      await writeQcReport(ctx, b, 10);
    } finally {
      vi.useRealTimers();
    }
    expect(fs.readFileSync(b).equals(fs.readFileSync(a))).toBe(true);
    // and the frames kept their own Final Status (the stages / D2C name)
    expect(ctx.get('df_sheet35').get('Final Status')[0]).toBe('Intransit');
  });

  it('a failure is a warning on the result, no half-written folder, never a throw', async () => {
    const ctx = ctxWith();
    vi.spyOn(ctx, 'get').mockImplementation(() => {
      throw new Error('disk full');
    });
    const lines: string[] = [];
    const r = await qcSheetsOrWarning(ctx, { warnings: ['w0'], channels: [] }, root, (l) => lines.push(l));
    expect(r.warnings).toEqual(['w0', 'The dashboard sheets were not saved: disk full']);
    expect(fs.existsSync(path.join(root, 'sheets'))).toBe(false);
    expect(lines.join('\n')).toMatch(/NOT saved/);
    const ok = await qcSheetsOrWarning(ctxWith(), { warnings: [] }, root, () => undefined);
    expect(ok.warnings).toEqual([]);
  });
});

const qcRun = (more: Partial<IntransitRun> = {}): IntransitRun => ({
  id: '42', kind: 'qc_report', status: 'succeeded', asOf: '2026-12-13', createdBy: 1, options: { folder: '10-00-00_run42', byName: 'T' }, ...more,
}) as IntransitRun;
const BASE = 'inventory/QC Report/FY26-27/December/2026-12-13/10-00-00_run42/';

describe('publishQcSheets', () => {
  it('every sheets/*.csv.gz beside the workbook (this machine\'s scope)', async () => {
    await writeQcSheets(ctxWith(), root);
    expect(await publishQcSheets(qcRun(), root)).toBe(3);
    expect(fake.keys('inventory/QC Report/')).toEqual([`${BASE}sheets/Code_Mapping.csv.gz`, `${BASE}sheets/PO_Not_Found_in_Export_B2B.csv.gz`, `${BASE}sheets/Sheet35(2).csv.gz`]);
  });

  it('no sheets written = nothing; no build folder = an error (the caller makes it a warning)', async () => {
    expect(await publishQcSheets(qcRun(), root)).toBe(0);
    await expect(publishQcSheets(qcRun({ options: {} }), root)).rejects.toThrow(/no build folder/);
  });
});

describe('openSnapshotFile: what the file route may send', () => {
  const putKey = (key: string) => fake.send({ constructor: { name: 'PutObjectCommand' }, input: { Key: key, Body: Buffer.from('x') } });

  it('a QC build\'s saved sheet: yes', async () => {
    await putKey(`${BASE}sheets/Sheet35(2).csv.gz`);
    const o = await openSnapshotFile(`${BASE}sheets/Sheet35(2).csv.gz`);
    expect(o).not.toBe('not-modified');
  });

  it('the QC workbook, its run.json, other QC folders, other scopes, ..: no', async () => {
    for (const key of [
      `${BASE}QC_InTransit_SOH_Report.xlsx`, `${BASE}run.json`, `${BASE}sheets/x.csv`, `${BASE}sheets/../run.json`,
      'inventory/QC Inputs/FY26-27/December/2026-12-13/Zepto_SOH.csv/S__Zepto_SOH.csv', 'inventory/QC GRN History/a/S__a',
      `inventory-test/QC Report/FY26-27/December/2026-12-13/10-00-00_run42/sheets/Sheet35(2).csv.gz`, 'other/QC Report/x/sheets/a.csv.gz',
    ]) {
      await putKey(key);
      await expect(openSnapshotFile(key), key).rejects.toMatchObject({ code: 'INTRANSIT_FILE_NOT_FOUND' });
    }
  });

  it('a test machine reads the test copy too', async () => {
    Object.assign(env.intransit, { test: true });
    const key = `inventory-test/QC Report/FY26-27/December/2026-12-13/10-00-00_run42/sheets/Sheet35(2).csv.gz`;
    await putKey(key);
    expect(await openSnapshotFile(key)).not.toBe('not-modified');
  });

  it('the D2C Daily Snapshot / Full Report keys as before', async () => {
    const key = 'inventory/Daily Snapshot/FY26-27/December/2026-12-13/10-00-00_run1/Sheet35(2).csv';
    await putKey(key);
    expect(await openSnapshotFile(key)).not.toBe('not-modified');
  });
});

describe('reportSheetBlob of a B2B build', () => {
  const repoWith = (run: IntransitRun) => vi.spyOn(AppDataSource, 'getRepository').mockReturnValue({ findOneBy: async () => run } as never);

  it('its saved sheet, gzip, from its own scope', async () => {
    repoWith(qcRun());
    await fake.send({ constructor: { name: 'PutObjectCommand' }, input: { Key: `${BASE}sheets/Code_Mapping.csv.gz`, Body: Buffer.from('gz') } });
    const blob = await reportSheetBlob('42', 'Code_Mapping');
    expect(blob).toMatchObject({ name: 'Code_Mapping.csv', gzip: true, s3Key: `${BASE}sheets/Code_Mapping.csv.gz`, size: 2 });
  });

  it('an older build (no sheets saved) or a sheet not saved: unavailable; not a sheet at all: unknown', async () => {
    repoWith(qcRun());
    await expect(reportSheetBlob('42', 'Sheet35(2)')).rejects.toMatchObject({ code: 'INTRANSIT_SHEETS_UNAVAILABLE' });
    await expect(reportSheetBlob('42', 'Full_Shipment_Enhanced')).rejects.toMatchObject({ code: 'INTRANSIT_SHEETS_UNAVAILABLE' });
    await expect(reportSheetBlob('42', 'Nope')).rejects.toMatchObject({ code: 'INTRANSIT_SHEET_UNKNOWN' });
  });

  it('a D2C build: Code_Mapping is not its sheet; its own sheets from Full Report as before', async () => {
    repoWith({ ...qcRun(), kind: 'report' });
    await expect(reportSheetBlob('42', 'Code_Mapping')).rejects.toMatchObject({ code: 'INTRANSIT_SHEET_UNKNOWN' });
    const key = 'inventory/Full Report/FY26-27/December/2026-12-13/10-00-00_run42/sheets/Sheet35(2).csv.gz';
    await fake.send({ constructor: { name: 'PutObjectCommand' }, input: { Key: key, Body: Buffer.from('d2c') } });
    expect(await reportSheetBlob('42', 'Sheet35(2)')).toMatchObject({ s3Key: key, gzip: true });
  });
});
