import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { AppDataSource } from '../../../config/data-source';
import { env } from '../../../config/env';
import { QC_CODE_MAP_FILE, QC_DELIVERED_DAYS, QC_GRN_FILES, QC_SOH_FILES, QC_STEP } from '../../../constants';
import { IntransitRun } from '../../../entities';
import { resolveFromDate } from '../context';
import { istToday, resolveInputs } from '../input-store';
import { DB_MASTER_FILES, exportMastersFromDb } from '../masters-export';
import { fetchInput, resolveStored } from '../s3/inputs';
import { storageOn } from '../s3/scope';
import { fetchPepimsTracker, PEPIMS_FILES } from '../sources/pepims';
import { qcCodeMapFromDb } from './code-map';
import { MailRead, readGrnMails } from './grn-mail';
import type { QcResult, QcSettings } from './pipeline';
import type { PortalReportStatus } from './portals/fetch';
import { rowsReceivedBy } from './files';
import { fetchQcFile, grnHistoryOf, QcWho, resolveQcInputs } from './store';
import { readRows, toCsv } from '../sources/files';

/*
 * A QC build on the server (2026-12-02, R1 step 2), called from runs.service.ts execute for a qc_report run:
 *   1. for today: the GRN mails into their histories (qc/grn-mail.ts); a failure is logged, the history as it is used;
 *      then the portal robots (R2, 2026-12-03, qc/portals/fetch.ts): Zepto SOH + GRN, Purplle GRN, Instamart SOH -
 *      only on the live server, each report requested once a day; a robot problem never fails the build
 *   2. the D2C report's day inputs it shares, read only: Shipment_Status / PO_Format / Export-B2B / Export-Inventory
 *      Snapshot (the day's copy or the latest earlier one) and the masters from the database. For today PEPIMS is read
 *      again into the job folder only (never saved as the D2C day's file), so the statuses are current
 *   3. the QC files: each SOH file's copy of the day (or the latest earlier one, up to 30 days), each GRN history as it
 *      was at the end of the day, QC Code Map from the database
 *   4. the pipeline in a worker (qc/pipeline.ts), the workbook written to the job folder
 * What was used goes to the run's result (inputsUsed), so the page can say which copy each file was.
 */

/** The D2C day files a QC build reads. */
const D2C_FILES = [PEPIMS_FILES.SHIPMENT_STATUS, PEPIMS_FILES.PO_FORMAT, 'Export-B2B Sale Orders.csv', 'Export-Inventory Snapshot.csv'];

export interface QcInputUsed {
  name: string;
  /** date = the day's own copy, earlier = an earlier day's, history = GRN history, pepims = read now, missing */
  from: 'date' | 'earlier' | 'history' | 'pepims' | 'missing';
  day: string | null;
  at: string | null;
}

export interface QcBuildDeps {
  run: IntransitRun;
  dir: string;
  log: (line: string) => void;
  setStep: (step: string) => Promise<void>;
  signal: AbortSignal;
  /** Run the job in a worker process (one at a time on the server). */
  worker: (settings: QcSettings) => Promise<QcResult>;
  /** The portal robots' step (for today; absent = not this build). Files go under `outDir`. */
  portals?: (outDir: string, who: QcWho) => Promise<PortalReportStatus[]>;
}

export interface QcBuildResult extends QcResult {
  inputsUsed: QcInputUsed[];
  mails: MailRead[] | null;
  /** What the portal robots did (null = not tried). */
  portals: PortalReportStatus[] | null;
}

/** The D2C day files + masters into `into`. */
const d2cInputs = async (asOf: string, into: string): Promise<QcInputUsed[]> => {
  const used: QcInputUsed[] = [];
  if (storageOn()) {
    const { files } = await resolveStored(asOf);
    for (const name of D2C_FILES) {
      const f = files.find((x) => x.name === name);
      if (!f?.key) {
        used.push({ name, from: 'missing', day: null, at: null });
        continue;
      }
      await fetchInput(f.key, path.join(into, name));
      used.push({ name, from: f.from === 'date' ? 'date' : 'earlier', day: f.date ?? null, at: f.meta?.at ?? null });
    }
    await exportMastersFromDb(into);
    return used;
  }
  const { files } = await resolveInputs(asOf);
  for (const f of files) {
    const daily = D2C_FILES.includes(f.name);
    if (!daily && !(DB_MASTER_FILES as readonly string[]).includes(f.name)) continue;
    await fsp.copyFile(f.path, path.join(into, f.name));
    if (daily) used.push({ name: f.name, from: f.from === 'date' ? 'date' : 'earlier', day: f.date ?? null, at: null });
  }
  for (const name of D2C_FILES) if (!used.some((u) => u.name === name)) used.push({ name, from: 'missing', day: null, at: null });
  if (env.intransit.mastersSource === 'db' && AppDataSource.isInitialized) await exportMastersFromDb(into);
  return used;
};

export const buildQc = async ({ run, dir, log, setStep, signal, worker, portals: fetchPortals }: QcBuildDeps): Promise<QcBuildResult> => {
  const asOf = run.asOf as string;
  const who = { id: run.createdBy, name: ((run.options ?? {}) as { byName?: string | null }).byName ?? null };
  const into = path.join(dir, 'input');
  await fsp.mkdir(into, { recursive: true });
  const today = asOf === istToday();

  let mails: MailRead[] | null = null;
  if (today) {
    await setStep(QC_STEP.READING_MAILS);
    log('GRN mails:');
    mails = await readGrnMails(who, log);
    signal.throwIfAborted();
  }

  let portals: PortalReportStatus[] | null = null;
  if (today && fetchPortals) {
    await setStep(QC_STEP.FETCHING_PORTALS);
    log('Portal files:');
    portals = await fetchPortals(path.join(dir, 'portals'), who).catch((err: unknown) => {
      signal.throwIfAborted();
      log(`portal robots: stopped - ${err instanceof Error ? err.message.split('\n')[0] : String(err)} - the stored files are used`);
      return null;
    });
    await fsp.rm(path.join(dir, 'portals'), { recursive: true, force: true }).catch(() => undefined);
    signal.throwIfAborted();
  }

  await setStep(QC_STEP.READING_PEPIMS);
  const used = await d2cInputs(asOf, into);
  if (today && env.intransit.poSource === 'pepims') {
    const tmp = path.join(dir, 'pepims');
    try {
      const r = await fetchPepimsTracker(env.db, tmp, asOf, log);
      for (const name of r.files) {
        await fsp.copyFile(path.join(tmp, name), path.join(into, name));
        const u = used.find((x) => x.name === name);
        if (u) Object.assign(u, { from: 'pepims', day: asOf, at: new Date().toISOString() });
      }
      log(`pepims: ${r.pos} POs, ${r.lines} lines read now (for this build only)`);
    } catch (err) {
      log(`pepims: NOT read - ${err instanceof Error ? err.message : String(err)} - the day's stored copy is used`);
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  signal.throwIfAborted();
  const missingD2c = used.filter((u) => u.from === 'missing' && u.name !== 'Export-Inventory Snapshot.csv').map((u) => u.name);
  if (missingD2c.length) throw new Error(`no copy of ${missingD2c.join(', ')} for ${asOf} (the D2C report's day files)`);

  await setStep('building');
  const soh = await resolveQcInputs(QC_SOH_FILES, asOf);
  for (const name of QC_SOH_FILES) {
    const c = soh.get(name);
    if (!c) {
      used.push({ name, from: 'missing', day: null, at: null });
      continue;
    }
    await fetchQcFile(c.key, path.join(into, name));
    used.push({ name, from: c.day === asOf ? 'date' : 'earlier', day: c.day, at: c.at });
  }
  for (const name of QC_GRN_FILES) {
    const h = await grnHistoryOf(name, asOf, istToday());
    if (!h) {
      used.push({ name, from: 'missing', day: null, at: null });
      continue;
    }
    const file = path.join(into, name);
    await fetchQcFile(h.key, file);
    if (h.cutTo) {
      // the history began after this day: only the GRNs received by then (2026-12-02)
      const rows = rowsReceivedBy(readRows(new Uint8Array(await fsp.readFile(file))), h.cutTo);
      await fsp.writeFile(file, toCsv(rows), 'utf8');
      log(`${name}: no history saved by ${asOf} - the current one, cut to the ${Math.max(0, rows.length - 1)} row(s) received by then`);
    }
    used.push({ name, from: 'history', day: h.cutTo, at: h.at });
  }
  if (AppDataSource.isInitialized) await fsp.writeFile(path.join(into, QC_CODE_MAP_FILE), await qcCodeMapFromDb());
  const missing = used.filter((u) => u.from === 'missing').map((u) => u.name);
  if (missing.length) log(`not available (left out): ${missing.join(', ')}`);
  const earlier = used.filter((u) => u.from === 'earlier').map((u) => `${u.name} (${u.day})`);
  if (earlier.length) log(`earlier copies used: ${earlier.join(', ')}`);

  const settings: QcSettings = {
    inputDir: into, templateXlsx: '', outputDir: dir, asOf, fromDate: resolveFromDate(env.intransit.fromDate, asOf),
    deliveredDays: env.intransit.qcDeliveredDays ?? QC_DELIVERED_DAYS,
  };
  const result = await worker(settings);
  if (!result.reportPath || !fs.existsSync(result.reportPath)) throw new Error('the build wrote no workbook');
  // a missing SOH / GRN file is already warned about by the build (no stock on hand / no GRN for that channel)
  const said = new Set([...QC_SOH_FILES, ...QC_GRN_FILES]);
  const warnings = [...result.warnings, ...missing.filter((n) => !said.has(n)).map((n) => `${n}: no copy - left out of this build`)];
  for (const m of mails ?? []) if (m.error) warnings.push(`${m.file}: GRN mails not read (${m.error})`);
  for (const p of portals ?? []) if (p.status === 'failed' || p.status === 'login_needed') warnings.push(`${p.file}: portal robot ${p.status === 'login_needed' ? 'could not log in' : 'failed'} (${p.message ?? ''})`);
  return { ...result, warnings, inputsUsed: used, mails, portals };
};
