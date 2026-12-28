import 'reflect-metadata';
import app from './app';
import { AppDataSource } from './config/data-source';
import { env } from './config/env';
import { startEmailListener } from './modules/email-intake/pubsub.listener';
import { queueExtractPo } from './modules/ocr/extract-po.service';
import { migrateFlatInputs } from './modules/intransit/input-store';
import { startFacilityCheck, stopFacilityCheck } from './modules/intransit/facility-check.service';
import { startPeriodKeeper, stopPeriodKeeper } from './modules/intransit/s3/periods';
import { startQueue, stopQueue } from './modules/intransit/s3/queue';
import { clearJobs } from './modules/intransit/s3/run-store';
import { storageOn, storageProblems, writeScope } from './modules/intransit/s3/scope';
import { expireStaleRuns, recoverRuns } from './modules/intransit/runs.service';
import { applyResume, planResume } from './modules/po-pipeline/resume.service';
import { startChannelApis } from './modules/channel-api/scheduler';
import { startRobotSchedule } from './modules/channel-api/flipkart/consignments.service';
import { startOpenSaleMail } from './modules/d2c-transfers/open-sale/runner';
import { startInvoiceAttach } from './modules/d2c-transfers/uniware-docs/attach.service';
import { startUniwareKeepAlive } from './modules/d2c-transfers/uniware-docs/keep-alive';
import { startD2cSync } from './modules/d2c-transfers/sync.service';
import { startPoUniwareSync } from './modules/po-uniware-sync/sync.service';
import { startUniwareOutside } from './modules/uniware-outside/outside.service';
import { startOpwStockCheck } from './modules/po-working/opw-stock';
import { startPlanningTimer } from './modules/po-working/opw-planning';
import { startUniwareCreate } from './modules/uniware-create/create.service';
import { startSoCancel } from './modules/so-actions/so-cancel.service';
import { startSoReminders } from './modules/so-actions/so-approval.service';
import { startDataSyncTimer } from './modules/pepims-sync/sync-runner';
import { startUniwareSkuSyncTimer } from './modules/uniware-sku-sync/runner';
import { startAnalyticsNightTimer } from './modules/analytics/night';
import { startD2cRepunchCopyTimer } from './modules/d2c-repunch/copy.service';
import { closeInterruptedRuns } from './modules/d2c-repunch/engine';
import { resumeManualQueue } from './modules/manual-upload/manual-upload.service';
import { recheckInReview } from './modules/po-review/recheck.service';
import { holdForIntake, kickRelease } from './modules/po-intake-control/intake-release.service';
import { runLocalCleanup } from './modules/email-intake/local-cleanup.service';
import { usesSqs } from './modules/po-jobs/po-jobs.queue';
import { startPoWorker } from './modules/po-jobs/po-jobs.worker';
import { LOCAL_CLEANUP, PO_INTAKE, REVIEW_RECHECK } from './constants';
import { LOG_SOURCE } from './constants/logging';
import { logError } from './utils/classify-error';
import { runJob } from './utils/log-call';
import { log, logEvent } from './utils/logger';
import { startCache, stopCache } from './modules/cache/cache.service';
import { logCrashes, startProcessMonitor } from './utils/process-monitor';
import { startDiskCheck } from './modules/admin/server-health.service';
import { startNoticeMailer } from './modules/notices/notices.service';
import { startFailureAlerts } from './modules/failure-alerts/failure-alerts.service';

const start = async (): Promise<void> => {
  logCrashes();
  if (env.db.enabled) {
    try {
      await AppDataSource.initialize();
      log.info(LOG_SOURCE.DB, `database connected: ${env.db.host}:${env.db.port}/${env.db.name}`);
    } catch (err) {
      logError(LOG_SOURCE.DB, 'could not connect to the database: the server stops (pm2 restarts it)', err, { host: env.db.host, database: env.db.name });
      process.exit(1);
    }
  } else {
    log.warn(LOG_SOURCE.DB, 'database disabled (DB_ENABLED=false)');
  }

  // In-transit inputs from the flat inputs/ folder move to masters/ and daily/<day>/ (once; later starts find nothing).
  await migrateFlatInputs()
    .then((moved) => moved.length && log.info(LOG_SOURCE.APP, `[intransit] moved ${moved.length} input(s) to masters/ and daily/: ${moved.join(', ')}`))
    .catch((err) => logError(LOG_SOURCE.APP, '[intransit] could not move the inputs', err));

  // In-transit jobs that were queued/running when the server stopped will never finish: mark them failed.
  if (AppDataSource.isInitialized) {
    await recoverRuns()
      .then((n) => n && log.info(LOG_SOURCE.APP, `[intransit] ${n} unfinished run(s) marked failed`))
      .catch((err) => logError(LOG_SOURCE.APP, '[intransit] could not check unfinished runs', err));
    // runs of another machine that stopped answering (machines share the database)
    setInterval(() => void expireStaleRuns()
      .then((n) => n && log.info(LOG_SOURCE.APP, `[intransit] ${n} run(s) of a stopped machine marked failed`))
      .catch(() => undefined), 5 * 60_000).unref();
    // nothing of a stopped job stays on the server
    await clearJobs().catch(() => undefined);
  }

  // In-transit store in S3 (INTRANSIT_S3_ENABLED): the queue of files waiting for S3, and on the live server the
  // weekly/monthly copies. Without it the page works from the disk as before.
  if (storageOn()) {
    log.info(LOG_SOURCE.S3, `[intransit-s3] on: writes ${writeScope() === 'prod' ? 'inventory/ (live)' : 'inventory-test/ (test machine)'}`);
    await startQueue().catch((err) => logError(LOG_SOURCE.S3, '[intransit-s3] queue did not start', err));
    startPeriodKeeper();
  } else log.info(LOG_SOURCE.APP, `[intransit] disk store (S3 off: ${storageProblems().join(', ')})`);
  // weekly Uniware facility check (Mondays; live scope only, not in laptop mode)
  startFacilityCheck();

  const server = app.listen(env.port);
  // The email listener posts to our own endpoint, so wait until we are listening.
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  // What is switched on (no secrets): the first line to check in CloudWatch after a deploy or restart.
  logEvent('PROCESS_START', `server running on port ${env.port}${env.apiPrefix}`, {
    nodeEnv: env.nodeEnv, laptopMode: env.laptopMode, node: process.version, pid: process.pid, database: env.db.enabled ? env.db.name : 'off',
    pubsub: env.pubsub.enabled, ocr: env.ocr.enabled, s3: env.s3.enabled, channelApi: env.channelApi.enabled,
    resume: env.pipeline.resumeOnStart, pipelineLimit: env.pipeline.limit, queue: env.queue.mode, workerInServer: env.queue.workerInServer,
    log: { level: env.log.level, format: env.log.format, dbSlowMs: env.log.dbSlowMs, apiSlowMs: env.log.apiSlowMs, extSlowMs: env.log.extSlowMs },
  });
  const monitor = startProcessMonitor();
  // shared cache: AWS ElastiCache when REDIS_URL is set, else server memory (modules/cache, 2026-11-10)
  startCache();

  // Gmail watch + Pub/Sub pull: labelled emails are sent to their route's endpoint.
  let listener: { stop: () => Promise<void> } | undefined;
  if (env.pubsub.enabled) {
    try {
      listener = await startEmailListener();
    } catch (err) {
      logError(LOG_SOURCE.PUBSUB, 'email listener did not start (restart the server after fixing)', err);
    }
  } else {
    log.info(LOG_SOURCE.PUBSUB, 'email listener disabled (PUBSUB_ENABLED=false)');
  }

  // Channel API connectors (Amazon SP-API ...): each polls on its own timer and feeds the same chain (2026-10-16).
  let channelApis: { stop: () => void } | undefined;
  if (env.channelApi.enabled && AppDataSource.isInitialized) channelApis = startChannelApis();
  else log.info(LOG_SOURCE.AMAZON, 'channel API connectors disabled (CHANNEL_API_ENABLED=false)');

  // The Flipkart consignments robot's schedule (Channel Pulls, 2026-10-30): a due run starts by itself. Not on a laptop
  // (laptop = code only; the dev EC2 owns the robots), not without a DB.
  const robotSchedule = AppDataSource.isInitialized && !env.laptopMode ? startRobotSchedule() : undefined;
  // How full the disk is, every hour (2026-11-04; warning / error in the log for CloudWatch). Not on a laptop.
  const diskCheck = !env.laptopMode ? startDiskCheck() : undefined;
  // Urgent notice emails (2026-12-09): important notices with 'also email', 15 min after, to who has not seen them. Not on a laptop.
  const noticeMailer = AppDataSource.isInitialized && !env.laptopMode ? startNoticeMailer() : undefined;
  // Failure alerts (2026-12-28): Flipkart / Myntra robots, Amazon pull, Gmail intake failing -> bell + email. Not on a laptop.
  const failureAlerts = AppDataSource.isInitialized && !env.laptopMode ? startFailureAlerts() : undefined;
  // Myntra STRs: no retry timer since 2026-11-27 (user: "don't keep on trying, it blocks the Myntra session"): waiting
  // STRs run with the next STR email, Run robot now or Connect & run only.

  // D2C internal transfers (2026-11-03, phase 6): the Uniware SO status sync every d2c:settings.syncMinutes (read-only on
  // Uniware; one server at a time through a MySQL lock). Not on a laptop, not without a DB, not with D2C_SYNC_ENABLED=false.
  const d2cSync = AppDataSource.isInitialized && !env.laptopMode ? startD2cSync() : undefined;
  // the Open Sale SKU Transfer mail -> D2C drafts (2026-12-09): off unless D2C_OPEN_SALE_MAIL_ENABLED=true; dry run off prod
  const openSaleMail = AppDataSource.isInitialized && !env.laptopMode ? startOpenSaleMail() : undefined;
  // invoice PDF onto inward POs (2026-12-09): a dry run (counts only) unless its live guard allows
  const invoiceAttach = AppDataSource.isInitialized && !env.laptopMode ? startInvoiceAttach() : undefined;
  // its saved Uniware login pinged every 15 min (2026-12-14): only where invoice PDFs are live; the stale mail while PDFs wait
  const uniwareKeepAlive = AppDataSource.isInitialized && !env.laptopMode ? startUniwareKeepAlive() : undefined;
  // Channel POs (2026-11-06): their Uniware sale order status, the same way (read-only); same rules.
  const poUniwareSync = AppDataSource.isInitialized && !env.laptopMode ? startPoUniwareSync() : undefined;
  // POs punched in Uniware outside POST_FG (2026-11-25): a read-only search every 2 h; same rules.
  const uniwareOutside = AppDataSource.isInitialized && !env.laptopMode ? startUniwareOutside() : undefined;
  // Create in Uniware (2026-11-09): the queued requests, only with UNIWARE_CREATE_ENABLED=true (never on a laptop).
  const uniwareCreate = AppDataSource.isInitialized && !env.laptopMode ? startUniwareCreate() : undefined;
  // Cancel / re-punch (2026-12-16): old codes cancelled in Uniware (API only with UNIWARE_CANCEL_ENABLED) + hand cancels read.
  const soCancel = AppDataSource.isInitialized && !env.laptopMode ? startSoCancel() : undefined;
  const soRemind = AppDataSource.isInitialized && !env.laptopMode ? startSoReminders() : undefined;
  // Open PO Working daily stock (2026-12-07): every hour, newer daily Uniware files in S3 (the robot's, read only) -> opw_* tables. Not on a laptop.
  const opwStock = AppDataSource.isInitialized && !env.laptopMode ? startOpwStockCheck() : undefined;
  // Open PO Working planning summary email (2026-12-17): looks every minute for a summary time (Settings > Open PO Working). Not on a laptop.
  const opwPlanning = AppDataSource.isInitialized && !env.laptopMode ? startPlanningTimer() : undefined;
  // Data sync (2026-11-17, Admin > Data sync): PEPIMS -> prod + dev -> prod every night 01:00 IST; only on the server
  // whose database is the target (prod), never on a laptop.
  if (AppDataSource.isInitialized && !env.laptopMode) startDataSyncTimer();
  // Uniware Item Master -> SKU sync (2026-12-02): every day ~07:30 IST, only with UNIWARE_SKU_SYNC_ENABLED=true and only
  // on the server whose database is the data sync target (prod), never on a laptop.
  if (AppDataSource.isInitialized && !env.laptopMode) startUniwareSkuSyncTimer();
  // Operations Analytics night insights (2026-12-15): ~05:30 IST, reads POs, writes one app_state row; never on a laptop.
  if (AppDataSource.isInitialized && !env.laptopMode) startAnalyticsNightTimer();
  // D2C Repunching night copy (2026-12-17): 03:00 IST, only with D2C_REPUNCH_COPY_ENABLED=true; not on a laptop.
  if (AppDataSource.isInitialized && !env.laptopMode) startD2cRepunchCopyTimer();
  // D2C repunch runs left queued / running by the last stop (the queue lives in memory). Not on a laptop: the dev
  // server's runs on the shared DB are not ours.
  if (AppDataSource.isInitialized && !env.laptopMode) void closeInterruptedRuns().catch(() => undefined);

  // PO jobs worker (2026-10-26): with QUEUE_MODE=sqs + WORKER_IN_SERVER=true this process also takes the queued jobs;
  // otherwise the separate `npm run worker` does (EC2: its own pm2 process).
  const worker = usesSqs() && env.queue.workerInServer && AppDataSource.isInitialized ? startPoWorker() : undefined;

  // Manual uploads (2026-10-22): ones queued by a Process click (or cut off while processing) continue, one at a time.
  // "uploaded" ones wait for a Process click.
  // Not in laptop mode (2026-10-27): the dev EC2 owns the shared DB's queue.
  if (AppDataSource.isInitialized && !env.laptopMode) void resumeManualQueue();

  // Re-check of POs in review after master fixes (2026-10-22): every RECHECK_MINUTES (0 = off), first one a minute after
  // start. A run never overlaps the previous one.
  let recheckTimer: NodeJS.Timeout | undefined;
  if (env.recheck.minutes > 0 && AppDataSource.isInitialized) {
    let running = false;
    const tick = () => {
      if (running) return;
      running = true;
      void runJob('recheck', () => recheckInReview({ trigger: REVIEW_RECHECK.TRIGGER.TIMER })).catch(() => undefined).finally(() => { running = false; });
    };
    setTimeout(tick, REVIEW_RECHECK.FIRST_DELAY_MS);
    recheckTimer = setInterval(tick, env.recheck.minutes * 60_000);
  }

  // PO intake per channel (2026-10-23): held POs of channels that are ON with room today go on, one by one; a new day
  // frees the limit, so this looks again every RELEASE_EVERY_MINUTES.
  let releaseTimer: NodeJS.Timeout | undefined;
  // Not in laptop mode (2026-10-27): 529 held POs sit in the shared DB; only the dev EC2 releases them.
  if (AppDataSource.isInitialized && !env.laptopMode) {
    setTimeout(kickRelease, PO_INTAKE.RELEASE_FIRST_DELAY_MS);
    releaseTimer = setInterval(kickRelease, PO_INTAKE.RELEASE_EVERY_MINUTES * 60_000);
  }

  // Local disk = working area (2026-10-23): finished emails' folders go once their files are confirmed in S3.
  let cleanupTimer: NodeJS.Timeout | undefined;
  if (env.storage.cleanupEnabled && AppDataSource.isInitialized) {
    const clean = () => void runJob('local-cleanup', () => runLocalCleanup({ apply: true })).catch(() => undefined);
    setTimeout(clean, LOCAL_CLEANUP.FIRST_DELAY_MS);
    cleanupTimer = setInterval(clean, LOCAL_CLEANUP.EVERY_HOURS * 3_600_000);
  }

  // Resume unfinished POs from po_uploads (PIPELINE_RESUME=true, database connected), within PIPELINE_LIMIT.
  // The OCR is queued only when OCR_ENABLED; otherwise those emails stay queued for the next start.
  if (env.pipeline.resumeOnStart && AppDataSource.isInitialized) {
    void runJob('resume', async () => {
      const items = await planResume(AppDataSource);
      log.info(LOG_SOURCE.APP, `[resume] ${items.length} unfinished email(s) in po_uploads`);
      await applyResume(AppDataSource, items, {
        // OCR work waits for the admin's PO intake switch + limit (held -> released one by one), not .env alone.
        holdOcr: holdForIntake,
        runOcr: async (folder) => {
          if (env.ocr.enabled) queueExtractPo(folder);
          else log.info(LOG_SOURCE.OCR, `[resume] OCR_ENABLED=false: ${folder} stays queued`);
        },
      });
      kickRelease();
    }).catch(() => undefined); // JOB_FAILED is logged by runJob; the next start resumes again
  }

  const shutdown = async (signal: string): Promise<void> => {
    logEvent('PROCESS_STOP', `${signal} received, shutting down`, { uptimeMin: Math.round(process.uptime() / 60) });
    monitor.stop();
    await listener?.stop();
    channelApis?.stop();
    robotSchedule?.stop();
    poUniwareSync?.stop();
    uniwareOutside?.stop();
    uniwareCreate?.stop();
    soCancel?.stop();
    soRemind?.stop();
    opwStock?.stop();
    opwPlanning?.stop();
    d2cSync?.stop();
    openSaleMail?.stop();
    invoiceAttach?.stop();
    uniwareKeepAlive?.stop();
    diskCheck?.stop();
    if (noticeMailer) clearInterval(noticeMailer);
    failureAlerts?.stop();
    await worker?.stop();
    if (recheckTimer) clearInterval(recheckTimer);
    if (releaseTimer) clearInterval(releaseTimer);
    if (cleanupTimer) clearInterval(cleanupTimer);
    stopPeriodKeeper();
    stopFacilityCheck();
    await stopQueue().catch(() => undefined); // in-transit files still waiting for S3 are sent at the next start
    await stopCache().catch(() => undefined);
    server.close(async () => {
      if (AppDataSource.isInitialized) await AppDataSource.destroy();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
};

void start();
