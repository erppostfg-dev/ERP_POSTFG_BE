import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppDataSource } from '../../../config/data-source';
import { env } from '../../../config/env';
import { DASH_ISSUE_SHEETS, DASH_TREND } from '../../../constants';
import { IntransitRun } from '../../../entities';
import {
  b2bDay, b2bPoint, b2cDay, b2cPoint, channelIntransit, dashDay, dashTrend, issuesOf, qcDashFiles, shapeTrend, trendDays,
} from '../dashboard/service';
import type { RunHead } from '../dashboard/final-run';
import type { QcChannelRow } from '../qc/summary';
import { runRecord } from '../run-record';
import { useS3 } from '../s3/store';
import type { WhSummaryRow } from '../stages/wh-summary';
import { S3Fake } from './s3-fake';

/*
 * The Dashboard's day totals (2026-12-13, plan v2 2c): B2C = Σ of the stored WH rows (= the mail), B2B = the stored
 * channel table in its three shapes (before 2026-12-10, 2026-12-10, layout 2 from 2026-12-11; flow only for layout 2),
 * gaps for days with no final build, ?days= 1..90, the day falling back to the newest earlier final build. The
 * database is faked (AppDataSource.query): only narrow columns are asked for.
 */

const wh = (w: string, units: number, gmv: number, cogs: number): WhSummaryRow => ({ wh: w as WhSummaryRow['wh'], units, gmv, cogs, cogsSplit: 0 });
const L2: QcChannelRow = {
  channel: 'Zepto', sohUnits: 10, intransitUnits: 16, statusUnits: { 'Unallocated (Uniware)': 5, Working: 2, 'Working Hold': 1, RTS: 3, Dispatched: 4, 'Manual Check': 6 },
  totalIntransitUnits: 9, manualCheckPos: 1, openPoUnits: 5, units: 31, gmv: 3100, cogs: 620, cogsSplit: 1, unpricedUnits: 0, layout: 2,
};
const D1210: QcChannelRow = {
  channel: 'Blinkit', sohUnits: 1, intransitUnits: 9, statusUnits: { Working: 4, 'Working Hold': 0, RTS: 0, Intransit: 5, 'Manual Check': 0 },
  openPoUnits: 3, units: 13, gmv: 100, cogs: 20, cogsSplit: 0, unpricedUnits: 0,
};
const OLD: QcChannelRow = { channel: 'Nykaa', sohUnits: 2, intransitUnits: 7, statusUnits: undefined as unknown as Record<string, number>, openPoUnits: 0, units: 9, gmv: 90, cogs: 18, cogsSplit: 0, unpricedUnits: 0 };

describe('trendDays', () => {
  it('default 30; a whole number 1..90; else 400 VALIDATION_FAILED on days', () => {
    expect(trendDays(undefined)).toBe(DASH_TREND.DAYS_DEFAULT);
    expect(trendDays('')).toBe(30);
    expect(trendDays('1')).toBe(1);
    expect(trendDays('90')).toBe(90);
    for (const bad of ['0', '91', 'x', '1.5', '-3', ['3']]) {
      try {
        trendDays(bad);
        expect.unreachable();
      } catch (err) {
        expect(err).toMatchObject({ code: 'VALIDATION_FAILED', statusCode: 400 });
        expect((err as { details: { field: string }[] }).details[0].field).toBe('days');
      }
    }
  });
});

describe('the day totals of a build', () => {
  it('B2C: Σ of the stored (rounded) WH rows = the mail; unsynced units; issue counts', () => {
    const p = b2cPoint('5', [wh('DarkStore', 10, 1000, 200), wh('B2C (Amazon/FK/Myntra)', 5, 500, 100)], [wh('DarkStore', 3, 0, 0)], { Missing_Items_Report: 4, 'Final SKU Not Mapped': 0, WH_Summary: 9 });
    expect(p).toEqual({
      runId: '5', units: 15, gmv: 1500, cogs: 300,
      byWh: [{ wh: 'DarkStore', units: 10, gmv: 1000, cogs: 200 }, { wh: 'B2C (Amazon/FK/Myntra)', units: 5, gmv: 500, cogs: 100 }],
      unsyncedUnits: 3, issues: { Missing_Items_Report: 4, 'Final SKU Not Mapped': 0 },
    });
    expect(b2cPoint('6', null, null, null)).toMatchObject({ units: 0, byWh: [], unsyncedUnits: null, issues: {} });
  });

  it('B2B layout 2: flow summed per Stock Type; Total In-transit = Working + RTS + Dispatched', () => {
    const p = b2bPoint('7', [L2, { ...L2, channel: 'Instamart' }], { 'PO_Not_Found_in_Export_B2B': 2 });
    expect(p.flow).toEqual({ 'Unallocated (Uniware)': 10, Working: 4, 'Working Hold': 2, RTS: 6, Dispatched: 8, 'Manual Check': 12 });
    expect(p).toMatchObject({ units: 62, gmv: 6200, cogs: 1240, soh: 20, totalIntransit: 18, issues: { PO_Not_Found_in_Export_B2B: 2 } });
    expect(p.byChannel[0]).toEqual({ channel: 'Zepto', units: 31, gmv: 3100, cogs: 620, soh: 10, totalIntransit: 9 });
  });

  it('B2B of 2026-12-10 and older: flow null; Total In-transit from the statuses, or the in-transit units', () => {
    expect(channelIntransit(D1210)).toBe(9);
    expect(channelIntransit(OLD)).toBe(7);
    const p = b2bPoint('8', [D1210, OLD], null);
    expect(p.flow).toBeNull();
    expect(p).toMatchObject({ units: 22, soh: 3, totalIntransit: 16, issues: {} });
    // one layout-2 row among older ones is not a flow
    expect(b2bPoint('9', [L2, D1210], null).flow).toBeNull();
    expect(b2bPoint('10', [], null)).toMatchObject({ flow: null, units: 0, byChannel: [] });
  });

  it('issuesOf: only the issue sheets the build has', () => {
    expect(issuesOf({ 'SKU not available in Split1': 3, Sheet35: 1 }, 'qc_report')).toEqual({ 'SKU not available in Split1': 3 });
    expect(Object.keys(issuesOf(Object.fromEntries(DASH_ISSUE_SHEETS.report.map((s) => [s, 1])), 'report'))).toEqual([...DASH_ISSUE_SHEETS.report]);
  });

  it('shapeTrend: every day from..to (a gap = null), markers inside the range only', () => {
    const t = shapeTrend('2026-12-09', '2026-12-11', new Map([['2026-12-10', b2cPoint('1', [], null, null)]]), new Map());
    expect(t.days.map((d) => [d.day, d.b2c?.runId ?? null, d.b2b])).toEqual([['2026-12-09', null, null], ['2026-12-10', '1', null], ['2026-12-11', null, null]]);
    expect(t.markers.map((m) => m.day)).toEqual(['2026-12-10', '2026-12-11']);
  });
});

describe('the picked day (pure)', () => {
  const head: RunHead = { id: '11', kind: 'report', asOf: '2026-12-12', status: 'succeeded', scope: 'prod', folder: 'f', deletedAt: null };
  it('B2C: an earlier day shown = latestMissing; fetch errors only; JSON as text read too', () => {
    const d = b2cDay('2026-12-13', head, {
      finished_at: new Date('2026-12-12T05:00:00Z'), summary: '[{"Final Status":"Intransit","Total Units":5}]', sheet_rows: { WH_Summary: 9 },
      wh: [wh('DarkStore', 1, 2, 3)], unsynced: null, warnings: ['w1'], earlier: [{ name: 'FK_SOH.csv', date: '2026-12-11' }],
      fetched: [{ source: 'amazon', error: null }, { source: 'flipkart', error: 'timed out' }],
    });
    expect(d).toEqual({
      shown: { day: '2026-12-12', runId: '11', finishedAt: '2026-12-12T05:00:00.000Z' }, latestMissing: true,
      summary: [{ 'Final Status': 'Intransit', 'Total Units': 5 }], whSummary: [wh('DarkStore', 1, 2, 3)], whSummaryUnsynced: null, sheetRows: { WH_Summary: 9 },
      warnings: ['w1'], inputsEarlier: [{ name: 'FK_SOH.csv', date: '2026-12-11' }], fetchedErrors: [{ source: 'flipkart', error: 'timed out' }],
    });
    expect(b2cDay('2026-12-13', null, null)).toMatchObject({ shown: null, latestMissing: true, whSummary: [], fetchedErrors: [] });
  });

  it('B2B: channels, portals { portal, report, status }, files', () => {
    const f = [{ name: 'Sheet35(2)', key: 'k', etag: 'e', size: 1 }];
    const d = b2bDay('2026-12-12', { ...head, kind: 'qc_report' }, {
      finished_at: null, summary: [L2], sheet_rows: {}, inputs: [{ name: 'Zepto_SOH.csv', from: 'date', day: '2026-12-12', at: null }],
      portals: [{ portal: 'zepto', report: 'soh', file: 'Zepto_SOH.csv', status: 'downloaded', rows: 3 }], warnings: null,
    }, f);
    expect(d).toMatchObject({ shown: { day: '2026-12-12', runId: '11', finishedAt: null }, latestMissing: false, channels: [L2], portals: [{ portal: 'zepto', report: 'soh', status: 'downloaded' }], warnings: [], files: f });
    expect(b2bDay('2026-12-12', null, null)).toMatchObject({ shown: null, channels: [], files: [] });
  });
});

describe('dashTrend / dashDay (database faked)', () => {
  type Row = Record<string, unknown>;
  const heads: Row[] = [
    // B2C: 12-10 two builds (the later final), 12-12 one; one before B2C_START never shown
    { id: 1, kind: 'report', as_of: '2026-12-10', status: 'succeeded', scope: null, folder: 'a', deleted_at: null },
    { id: 4, kind: 'report', as_of: '2026-12-10', status: 'succeeded', scope: null, folder: 'b', deleted_at: null },
    { id: 6, kind: 'report', as_of: '2026-12-12', status: 'succeeded', scope: 'prod', folder: 'c', deleted_at: null },
    { id: 9, kind: 'report', as_of: '2026-12-12', status: 'succeeded', scope: 'prod', folder: 'd', deleted_at: '2026-12-12T09:00:00Z' },
    // B2B: 12-11 (layout 2)
    { id: 7, kind: 'qc_report', as_of: '2026-12-11', status: 'succeeded', scope: null, folder: '10-00-00_run7', deleted_at: null },
  ];
  let sql: string[] = [];
  let root = '';
  const saved = { dir: '', s3: false, test: false };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T06:00:00Z'));
    sql = [];
    Object.assign(saved, { dir: env.intransit.dir, s3: env.intransit.s3Enabled, test: env.intransit.test });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'intransit-dash-'));
    Object.assign(env.intransit, { dir: root, s3Enabled: false, test: false });
    vi.spyOn(AppDataSource, 'query').mockImplementation((async (q: string, params?: unknown[]) => {
      sql.push(q);
      if (/JSON_UNQUOTE/.test(q)) {
        const [kinds, , from, to] = params as [string[], string, string, string];
        return heads.filter((h) => kinds.includes(h.kind as string) && (h.as_of as string) >= from && (h.as_of as string) <= to);
      }
      if (/AS wh, JSON_EXTRACT\(result, '\$\.whSummaryUnsynced'\) AS unsynced\s+FROM/.test(q)) {
        return (params?.[0] as string[]).map((id) => ({ id, sheet_rows: { Missing_Items_Report: Number(id) }, wh: [wh('DarkStore', Number(id) * 10, 100, 10)], unsynced: null }));
      }
      if (/SELECT id, summary, sheet_rows FROM/.test(q)) return (params?.[0] as string[]).map((id) => ({ id, summary: [L2], sheet_rows: {} }));
      if (/inputsUsed\.earlier/.test(q)) return [{ id: params?.[0], finished_at: new Date('2026-12-12T05:00:00Z'), summary: [], sheet_rows: {}, wh: [wh('DarkStore', 60, 1, 1)], unsynced: null, warnings: [], earlier: [], fetched: [] }];
      if (/\$\.portals/.test(q)) return [{ id: params?.[0], finished_at: null, summary: [L2], sheet_rows: {}, inputs: [], portals: [], warnings: [] }];
      throw new Error(`unexpected query ${q}`);
    }) as typeof AppDataSource.query);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    useS3(null);
    Object.assign(env.intransit, { dir: saved.dir, s3Enabled: saved.s3, test: saved.test });
    Object.defineProperty(AppDataSource, 'isInitialized', { value: false, configurable: true, writable: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('trend: up to today, final per day, gaps, never the log nor the whole result', async () => {
    const t = await dashTrend(5);
    expect([t.from, t.to]).toEqual(['2026-12-09', '2026-12-13']);
    const by = Object.fromEntries(t.days.map((d) => [d.day, [d.b2c?.runId ?? null, d.b2c?.units ?? null, d.b2b?.runId ?? null]]));
    // disk store here: the deleted 9 never final; 12-12 = 6
    expect(by).toEqual({ '2026-12-09': [null, null, null], '2026-12-10': ['4', 40, null], '2026-12-11': [null, null, '7'], '2026-12-12': ['6', 60, null], '2026-12-13': [null, null, null] });
    expect(t.days.find((d) => d.day === '2026-12-11')?.b2b?.flow).not.toBeNull();
    expect(t.markers.map((m) => m.day)).toEqual(['2026-12-10', '2026-12-11']);
    for (const q of sql) {
      expect(q).not.toMatch(/\blog\b/);
      expect(q).not.toMatch(/SELECT \*|[ ,]result[ ,]/);
    }
  });

  it('trend: a report line starts at its start day (B2B before 2026-12-02 never shown)', async () => {
    heads.push({ id: 2, kind: 'qc_report', as_of: '2026-12-01', status: 'succeeded', scope: null, folder: 'x', deleted_at: null });
    const t = await dashTrend(20);
    heads.pop();
    expect(t.days.find((d) => d.day === '2026-12-01')?.b2b).toBeNull();
  });

  it('day: the asked day missing -> the newest earlier final build, said', async () => {
    const d = await dashDay('2026-12-13');
    expect(d.requested).toBe('2026-12-13');
    expect(d.b2c.shown).toEqual({ day: '2026-12-12', runId: '6', finishedAt: '2026-12-12T05:00:00.000Z' });
    expect(d.b2c.latestMissing).toBe(true);
    expect(d.b2b.shown?.runId).toBe('7');
    expect(d.b2b.files).toEqual([]);
    const e = await dashDay('2026-12-11');
    expect(e.b2c.shown?.runId).toBe('4');
    expect(e.b2b).toMatchObject({ latestMissing: false, shown: { day: '2026-12-11' } });
    await expect(dashDay('2026-13-01')).rejects.toMatchObject({ code: 'INTRANSIT_DATE_INVALID' });
  });

  it('day: the B2B build\'s saved sheets on disk (its run folder) as disk keys', async () => {
    const dir = path.join(root, 'runs', '7', 'sheets');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Sheet35(2).csv.gz'), 'x');
    const d = await dashDay('2026-12-12');
    expect(d.b2b.files).toEqual([expect.objectContaining({ name: 'Sheet35(2)', key: 'disk:7/Sheet35(2)', size: 1 })]);
  });

  it('qcDashFiles with S3: the sheets beside the B2B workbook, in the build\'s own scope', async () => {
    const fake = new S3Fake();
    useS3(fake.client());
    Object.assign(env.intransit, { s3Enabled: true });
    Object.defineProperty(AppDataSource, 'isInitialized', { value: true, configurable: true, writable: true });
    const base = 'inventory/QC Report/FY26-27/December/2026-12-11/10-00-00_run7/sheets/';
    await fake.send({ constructor: { name: 'PutObjectCommand' }, input: { Key: `${base}Sheet35(2).csv.gz`, Body: Buffer.from('ab') } });
    await fake.send({ constructor: { name: 'PutObjectCommand' }, input: { Key: `${base}Code_Mapping.csv.gz`, Body: Buffer.from('c') } });
    const files = await qcDashFiles({ id: '7', kind: 'qc_report', asOf: '2026-12-11', status: 'succeeded', scope: 'prod', folder: '10-00-00_run7', deletedAt: null });
    expect(files.map((f) => [f.name, f.key, f.size])).toEqual([['Sheet35(2)', `${base}Sheet35(2).csv.gz`, 2], ['Code_Mapping', `${base}Code_Mapping.csv.gz`, 1]]);
  });
});

describe('run.json is untouched by the dashboard (nothing new stored on a build)', () => {
  it('runRecord keeps its keys and the result as stored', () => {
    const result = { whSummary: [], warnings: [] };
    const rec = runRecord({ id: '1', kind: 'report', status: 'succeeded', asOf: '2026-12-13', options: {}, createdBy: null, createdAt: new Date(0), startedAt: null, finishedAt: null,
      error: null, timings: null, summary: null, sheetRows: null, result, reportPath: null, log: '' } as unknown as IntransitRun);
    expect(Object.keys(rec)).toEqual(['id', 'kind', 'host', 'status', 'asOf', 'options', 'createdBy', 'createdAt', 'startedAt', 'finishedAt', 'error', 'timings', 'summary', 'sheetRows', 'result', 'reportPath', 'log']);
    expect(rec.result).toBe(result);
  });
});
