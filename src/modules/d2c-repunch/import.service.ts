import { AppDataSource } from '../../config/data-source';
import { TABLES } from '../../constants/db';
import { REPUNCH_ROW_ORIGIN } from '../../constants/d2c-repunch';
import { readSheetRows } from './copy-rows';
import { reflattenOrders } from './copy.service';

/*
 * D2C Repunching history import (2026-12-17, user: import past history once). Two sources, each re-runnable (a re-run
 * replaces what the last import brought, never our own rows):
 *  1. the Google Sheet "Repunch Order Backup" (exported as CSV / Excel): every attempt of the Apps Script days, incl. the
 *     skipped ones Uniware never saw -> d2c_repunch_sheet_log; fills missing reasons / requesters on the copied orders.
 *  2. his console's repunch_log.db (tables repunch_log + runs, exported as CSV with their own column names) at
 *     switch-over -> d2c_repunch_log / d2c_repunch_runs with origin 'console'.
 * Dry run = parse + count, nothing written.
 */

const chunk = <T>(a: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const BATCH = 1000;
const cut = (v: string | undefined, max: number) => { const t = (v ?? '').trim(); return t ? t.slice(0, max) : null; };
const int = (v: string | undefined) => { const t = (v ?? '').trim(); return t === '' || Number.isNaN(Number(t)) ? null : Math.trunc(Number(t)); };
/** His console wrote "YYYY-MM-DD HH:MM:SS" (local); anything else = NULL. */
const when = (v: string | undefined) => { const t = (v ?? '').trim(); return /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(t) ? t : null; };

export interface SheetImport { apply: boolean; rows: number; codes: number; byOutcome: Record<string, number>; undated: number; flattened: number }

export const importSheet = async (table: string[][], apply: boolean): Promise<SheetImport> => {
  const entries = readSheetRows(table);
  const byOutcome: Record<string, number> = {};
  entries.forEach((e) => { const k = e.outcome ?? '(none)'; byOutcome[k] = (byOutcome[k] ?? 0) + 1; });
  const codes = [...new Set(entries.map((e) => e.displayOrderCode))];
  const r: SheetImport = { apply, rows: entries.length, codes: codes.length, byOutcome, undated: entries.filter((e) => !e.requestedOn).length, flattened: 0 };
  if (!apply) return r;
  await AppDataSource.transaction(async (m) => {
    await m.query(`DELETE FROM ${TABLES.D2C_REPUNCH_SHEET_LOG}`);
    for (const b of chunk(entries, BATCH)) {
      await m.query(`INSERT INTO ${TABLES.D2C_REPUNCH_SHEET_LOG} (display_order_code, reason, requested_by, refund_already, outcome, status_detail, requested_on, raw_date) VALUES ?`,
        [b.map((e) => [e.displayOrderCode.slice(0, 80), e.reason?.slice(0, 100) ?? null, e.requestedBy?.slice(0, 150) ?? null, e.refundAlready?.slice(0, 100) ?? null,
          e.outcome?.slice(0, 40) ?? null, e.statusDetail?.slice(0, 1000) ?? null, e.requestedOn, e.rawDate?.slice(0, 40) ?? null])]);
    }
  });
  r.flattened = await reflattenOrders(codes);
  return r;
};

/** A CSV with a header row -> objects by (lower-case) column name. */
const byHeader = (table: string[][]) => {
  const hdr = (table[0] ?? []).map((h) => h.trim().toLowerCase());
  return table.slice(1).map((row) => Object.fromEntries(hdr.map((h, i) => [h, row[i] ?? ''])) as Record<string, string>);
};

export interface ConsoleImport { apply: boolean; runs: number; attempts: number; skipped: number; byOutcome: Record<string, number>; flattened: number }

export const importConsoleLog = async (logTable: string[][], runsTable: string[][] | null, apply: boolean): Promise<ConsoleImport> => {
  const attempts = byHeader(logTable);
  const runs = runsTable ? byHeader(runsTable) : [];
  const byOutcome: Record<string, number> = {};
  const good = attempts.filter((a) => a.run_id?.trim() && a.display_order_code?.trim() && a.outcome?.trim() && when(a.requested_at));
  good.forEach((a) => { byOutcome[a.outcome.trim()] = (byOutcome[a.outcome.trim()] ?? 0) + 1; });
  const okRuns = runs.filter((x) => x.run_id?.trim() && when(x.started_at));
  const r: ConsoleImport = { apply, runs: okRuns.length, attempts: good.length, skipped: attempts.length - good.length, byOutcome, flattened: 0 };
  if (!apply) return r;
  await AppDataSource.transaction(async (m) => {
    await m.query(`DELETE FROM ${TABLES.D2C_REPUNCH_LOG} WHERE origin = ?`, [REPUNCH_ROW_ORIGIN.CONSOLE]);
    await m.query(`DELETE FROM ${TABLES.D2C_REPUNCH_RUNS} WHERE origin = ?`, [REPUNCH_ROW_ORIGIN.CONSOLE]);
    for (const b of chunk(okRuns, BATCH)) {
      await m.query(`INSERT IGNORE INTO ${TABLES.D2C_REPUNCH_RUNS} (run_id, requested_by, reason, started_at, finished_at, state, total, done, succeeded, skipped, failed, note, codes, origin) VALUES ?`,
        [b.map((x) => [x.run_id.trim().slice(0, 32), cut(x.requested_by, 150) ?? '?', cut(x.reason, 100), when(x.started_at), when(x.finished_at), cut(x.state, 12) ?? 'done',
          int(x.total) ?? 0, int(x.done) ?? 0, int(x.succeeded) ?? 0, int(x.skipped) ?? 0, int(x.failed) ?? 0, cut(x.note, 1000), x.codes?.trim() || null, REPUNCH_ROW_ORIGIN.CONSOLE])]);
    }
    // IGNORE: a new sale order code already recorded (unique) is never recorded twice.
    for (const b of chunk(good, BATCH)) {
      await m.query(`INSERT IGNORE INTO ${TABLES.D2C_REPUNCH_LOG} (run_id, display_order_code, original_so_code, attempted_so_code, new_so_code, suffix, channel_from, channel_to, reason, requested_by, source, outcome, outcome_detail, evidence, requested_at, completed_at, origin) VALUES ?`,
        [b.map((a) => [a.run_id.trim().slice(0, 32), a.display_order_code.trim().slice(0, 80), cut(a.original_so_code, 80), cut(a.attempted_so_code, 80), cut(a.new_so_code, 80),
          int(a.suffix), cut(a.channel_from, 40), cut(a.channel_to, 40), cut(a.reason, 100), cut(a.requested_by, 150) ?? '?', cut(a.source, 16) ?? 'web', a.outcome.trim().slice(0, 30),
          cut(a.outcome_detail, 1000), cut(a.evidence, 1000), when(a.requested_at), when(a.completed_at), REPUNCH_ROW_ORIGIN.CONSOLE])]);
    }
  });
  r.flattened = await reflattenOrders([...new Set(good.map((a) => a.display_order_code.trim()))]);
  return r;
};
