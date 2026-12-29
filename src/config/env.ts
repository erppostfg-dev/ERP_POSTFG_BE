import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CACHE } from '../constants/cache';
import { D2C_REPUNCH_COPY } from '../constants/d2c-repunch';
import { PEPIMS_DATABASE } from '../constants/db';
import { ERROR_CODES } from '../constants/errors';
import { GMAIL_PACE, GMAIL_SAFETY } from '../constants/gmail-intake';
import { LOG_DEFAULTS, LOG_FORMAT, LOG_LEVEL_RANK, type LogFormat, type LogLevel } from '../constants/logging';
import { PO_JOBS, QUEUE_MODE, type QueueMode } from '../constants/po-jobs';
import { REVIEW_RECHECK } from '../constants/po-review';
import { UNIWARE_SKU_SYNC_MODE } from '../constants/uniware-sku-sync';
import { appError } from '../utils/AppError';

dotenv.config();

/**
 * Laptop mode (user, 2026-10-27): the laptop and the dev EC2 share mcaff_postfg_dev, so `npm run dev` (src/dev.ts sets
 * LAPTOP_MODE=true) never does background work on it: no Gmail / Pub/Sub intake, OCR, OCR backlog, resume, channel API
 * polling, local cleanup, SQS worker, and no timed re-check; server.ts also skips the intake release and the
 * manual-upload queue resume. .env keeps its own values for `npm run dev:full` / EC2.
 */
const laptopMode = process.env.LAPTOP_MODE === 'true';
export const LAPTOP_MODE_OFF = {
  PUBSUB_ENABLED: 'false', OCR_ENABLED: 'false', OCR_BACKLOG: 'false', PIPELINE_RESUME: 'false', CHANNEL_API_ENABLED: 'false',
  LOCAL_CLEANUP_ENABLED: 'false', WORKER_IN_SERVER: 'false', QUEUE_MODE: 'local', RECHECK_MINUTES: '0', D2C_SYNC_ENABLED: 'false', PO_UNIWARE_SYNC_ENABLED: 'false', UNIWARE_CREATE_ENABLED: 'false', UNIWARE_CANCEL_ENABLED: 'false', UNIWARE_SWITCH_FACILITY_ENABLED: 'false', OPW_PICKLIST_ENABLED: 'false', OPW_ALLOCATE_ENABLED: 'false', UNIWARE_OUTSIDE_ENABLED: 'false', QC_ROBOTS_ENABLED: 'false', UNIWARE_SKU_SYNC_ENABLED: 'false', UNIWARE_SKU_SYNC_APPLY_DB: '',
  // not an off switch: laptop mode is D2C local test mode (env.d2c.testOnly), whatever .env says, unless
  // D2C_ALL_FACILITIES=true (d2cAllFacilities)
  D2C_TEST_ONLY: 'true',
  // the D2C jobs that act by themselves (2026-12-09): never from a laptop
  D2C_OPEN_SALE_MAIL_ENABLED: 'false',
  D2C_OPEN_SALE_MAIL_LIVE: 'false',
  D2C_AUTO_INWARD_LIVE: 'false',
  D2C_INVOICE_ATTACH_LIVE: 'false',
  D2C_VENDOR_ITEMS_LIVE: 'false',
} as const;

/**
 * D2C_ALL_FACILITIES=true (user, 2026-11-16: "allow in the d2c transfers to use all live facilities even in the dev branch
 * for testing"): D2C transfers of every facility on the dev server and the laptop, Uniware writes (sale orders, inward
 * POs) included, whatever D2C_TEST_ONLY, D2C_UNIWARE_WRITES and d2c:settings.live say. Never on the prod database.
 */
export const PROD_DATABASE = 'mcaff_postfg_prod';
const d2cAllFacilities = process.env.D2C_ALL_FACILITIES === 'true' && (process.env.DB_NAME ?? '').trim() !== PROD_DATABASE;
if (laptopMode) Object.assign(process.env, LAPTOP_MODE_OFF, d2cAllFacilities ? { D2C_TEST_ONLY: 'false' } : {});

/**
 * A list setting: "A,B,C" or "[A, B, C]". A bracketed list may also run over several lines of .env, as the Python
 * in-transit tool's .env allowed (user, 2026-10-16):
 *   UNIWARE_FACILITY=[A ,
 *    B ,
 *    C]
 * dotenv keeps only the first line of such a value, so the following lines are read from .env here, up to the "]"
 * (stopping at the next KEY= line if the "]" is missing).
 */
const list = (key: string): string[] => {
  let value = process.env[key] ?? '';
  if (value.trim().startsWith('[') && !value.includes(']')) {
    try {
      const lines = fs.readFileSync(path.resolve(process.cwd(), '.env'), 'utf8').split(/\r?\n/);
      const start = lines.findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
      for (let i = start + 1; start >= 0 && i < lines.length && !value.includes(']'); i++) {
        if (/^\s*[A-Za-z_][A-Za-z0-9_]*\s*=/.test(lines[i])) break;
        value += `,${lines[i]}`;
      }
    } catch {
      // no readable .env (variables set by the host): keep what the environment gave
    }
  }
  return value.replace(/[[\]]/g, '').split(',').map((v) => v.trim()).filter(Boolean);
};

const required = (key: string, fallback?: string): string => {
  const value = process.env[key] ?? fallback;
  if (value === undefined) {
    throw appError(ERROR_CODES.ENV_MISSING, key);
  }
  return value;
};

const flag = (key: string, fallback = 'false'): boolean => (process.env[key] ?? fallback) === 'true';
/**
 * Uniware TEST MODE (DEV ONLY, branch dev-uniware-test, 2026-12-22; never on prod: prod SSM has no UNIWARE_TEST_*):
 * every Create in Uniware goes to the test facility + test channel with code TEST-<code>-<n>, nothing of the PO is
 * touched, and every other Uniware write (cancel, picklists, D2C transfers, D2C repunch create) is OFF while it is on.
 */
const uniwareTestFacility = (process.env.UNIWARE_TEST_FACILITY ?? '').trim();
const uniwareTestChannel = (process.env.UNIWARE_TEST_CHANNEL ?? '').trim();
/** Safety lock (2026-12-28): test mode can never be on where the database is prod's, whatever its settings say. */
export const uniwareTestAllowed = (dbName: string | undefined): boolean => !/prod/i.test(dbName ?? '');
const uniwareTestOn = !laptopMode && !!uniwareTestFacility && !!uniwareTestChannel && uniwareTestAllowed(process.env.DB_NAME);

const num = (key: string, fallback: number): number => {
  const v = Number(process.env[key]);
  return process.env[key] !== undefined && process.env[key] !== '' && Number.isFinite(v) ? v : fallback;
};
const logLevel = (process.env.LOG_LEVEL ?? LOG_DEFAULTS.LEVEL).toLowerCase() as LogLevel;
const logFormat = (process.env.LOG_FORMAT ?? LOG_DEFAULTS.FORMAT).toLowerCase() as LogFormat;

const port = Number(required('PORT', '3000'));
const apiPrefix = required('API_PREFIX', '/api/v1');

export const env = {
  nodeEnv: required('NODE_ENV', 'development'),
  laptopMode,
  port,
  apiPrefix,
  db: {
    // Off until MySQL is set up; the server then starts without a DB connection.
    enabled: flag('DB_ENABLED'),
    host: required('DB_HOST', 'localhost'),
    port: Number(required('DB_PORT', '3306')),
    username: required('DB_USERNAME'),
    password: required('DB_PASSWORD', ''),
    name: required('DB_NAME'),
    synchronize: flag('DB_SYNCHRONIZE'),
    logging: flag('DB_LOGGING'),
    // connections in the pool (the in-transit store holds one briefly per upload lock, 2026-10-25)
    poolSize: Number(process.env.DB_POOL_SIZE ?? 20),
    // Nothing waits forever (2026-10-27): MySQL stops a SELECT after this (0 = off), a write waiting on a row lock
    // gives up after DB_LOCK_WAIT_S, at most DB_QUEUE_LIMIT requests wait for a free connection (0 = no limit),
    // and /health reports the DB down when SELECT 1 takes longer than DB_HEALTH_TIMEOUT_MS.
    queryTimeoutMs: Number(process.env.DB_QUERY_TIMEOUT_MS ?? 30_000),
    lockWaitS: Number(process.env.DB_LOCK_WAIT_S ?? 20),
    queueLimit: Number(process.env.DB_QUEUE_LIMIT ?? 200),
    healthTimeoutMs: Number(process.env.DB_HEALTH_TIMEOUT_MS ?? 3_000),
  },
  // Optional at startup; checked when the Gmail client is created.
  gmail: {
    mailbox: process.env.GMAIL_MAILBOX ?? 'erp.postfg@mcaffeine.com',
    authMode: (process.env.GMAIL_AUTH_MODE ?? 'service_account') as 'service_account' | 'oauth',
    serviceAccountKeyFile: process.env.GMAIL_SERVICE_ACCOUNT_KEY_FILE,
    oauthClientId: process.env.GMAIL_OAUTH_CLIENT_ID,
    oauthClientSecret: process.env.GMAIL_OAUTH_CLIENT_SECRET,
    oauthRefreshToken: process.env.GMAIL_OAUTH_REFRESH_TOKEN,
    // one outgoing email (welcome) gives up after this; its retries then take over (2026-10-27)
    sendTimeoutMs: Number(process.env.MAIL_SEND_TIMEOUT_MS ?? 30_000),
    // our share of the mailbox's Gmail quota (6,000 units / min per user), all intake calls together (2026-10-29)
    unitsPerMinute: Number(process.env.GMAIL_UNITS_PER_MINUTE ?? GMAIL_PACE.UNITS_PER_MINUTE),
    // first wait after a rate-limited Gmail call (then doubled); tests set it tiny
    retryFirstWaitMs: Number(process.env.GMAIL_RETRY_FIRST_WAIT_MS ?? GMAIL_PACE.FIRST_WAIT_MS),
    // safety net for missed Pub/Sub notifications (2026-11-23); 0 = off
    quietCheckMinutes: Number(process.env.GMAIL_QUIET_CHECK_MINUTES ?? GMAIL_SAFETY.QUIET_CHECK_MINUTES),
    labelCheckHours: Number(process.env.GMAIL_LABEL_CHECK_HOURS ?? GMAIL_SAFETY.LABEL_CHECK_HOURS),
  },
  // Gmail watch -> Pub/Sub topic -> pull subscription read by this server.
  pubsub: {
    enabled: flag('PUBSUB_ENABLED'),
    projectId: process.env.GCP_PROJECT_ID,
    topic: process.env.PUBSUB_TOPIC, // topic id, e.g. po-intake-gmail
    subscription: process.env.PUBSUB_SUBSCRIPTION, // subscription id, e.g. po-intake-gmail-sub
    // Optional service account key; when empty the Gmail login above is reused.
    keyFile: process.env.PUBSUB_KEY_FILE || undefined,
  },
  intake: {
    // Where label routes send emails; relative endpoints are joined to this.
    baseUrl: process.env.INTAKE_BASE_URL ?? `http://localhost:${port}${apiPrefix}`,
    webhookSecret: process.env.WEBHOOK_SECRET,
  },
  // Python OCR (ocr-service/, a git submodule), run as a child process by extractPo().
  // Admin > Monitor (2026-11-05): what the server reads from CloudWatch with its OWN role. Dev values by default;
  // prod sets MONITOR_LOG_GROUP=/mcaffeine-erp-post-fg/prod/api (PROD_CHECKLIST). The instance id comes from the
  // instance metadata; MONITOR_INSTANCE_ID only overrides it.
  monitor: {
    logGroup: process.env.MONITOR_LOG_GROUP || '/mcaffeine-erp-post-fg/dev/api',
    instanceId: process.env.MONITOR_INSTANCE_ID || '',
    rdsInstance: process.env.MONITOR_RDS_INSTANCE || 'mcaff-dwh',
    region: process.env.AWS_REGION || 'ap-south-1',
  },
  ocr: {
    // true: every newly stored email goes to extractPo() straight away (testing; later a BullMQ worker does this).
    enabled: flag('OCR_ENABLED'),
    // true: the OCR reads its input files from the S3 copy (s3://<S3_BUCKET>/...) instead of the local folder. Needs S3_ENABLED.
    inputFromS3: flag('OCR_INPUT_FROM_S3'),
    // true: at startup, stored POs that have no ocr-result.json yet are queued too (oldest first).
    backlog: flag('OCR_BACKLOG'),
    // Most OCR runs per server start (new + backlog); 0 = no limit. Emails over the limit keep no result,
    // so the next start's backlog picks them up.
    runLimit: Number(process.env.OCR_RUN_LIMIT ?? 0),
    pythonBin: process.env.PYTHON_BIN ?? 'python',
    script: process.env.OCR_SCRIPT ?? 'ocr-service/dev/scripts/run_po.py',
    // an empty OCR_TIMEOUT_MS is the default too (Number('') = 0 killed every OCR run at once; 2026-11-05)
    timeoutMs: num('OCR_TIMEOUT_MS', 10 * 60 * 1000),
    concurrency: Number(process.env.OCR_CONCURRENCY ?? 2),
  },
  // Login: Google sign-in for the website (a Web application OAuth client; not the Gmail client above).
  auth: {
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    // Signs the session cookie (JWT, HS256).
    secret: process.env.AUTH_SECRET,
    // Google sends the user back here; must be an Authorized redirect URI on the OAuth client.
    callbackUrl: process.env.AUTH_CALLBACK_URL ?? `http://localhost:${port}${apiPrefix}/auth/google/callback`,
    // Where the browser goes after login (?error=<CODE> when refused).
    redirectUrl: process.env.AUTH_REDIRECT_URL ?? `http://localhost:${port}${apiPrefix}/auth/me`,
    // The frontend's origin: CORS with credentials is allowed only for it.
    frontendOrigin: process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173',
    // Bulk Orders portal (2026-11-11): its own frontend. A sign-in started there (/auth/google?app=bulk) comes back here;
    // its origin is allowed by CORS too (deployed on the same domain as POST_FG: <domain>/bulk-orders/).
    bulkPortalUrl: process.env.BULK_PORTAL_URL || 'http://localhost:5174',
    allowedEmailDomain: (process.env.ALLOWED_EMAIL_DOMAIN ?? 'mcaffeine.com').toLowerCase(),
    sessionDays: Number(process.env.SESSION_DAYS ?? 7),
    // Seconds a session check and a person's page access are kept in memory (2026-10-27; 0 = always read the DB).
    // Logout and every change in Users & Roles clear them at once; a change made by another server waits this long.
    cacheSeconds: Number(process.env.AUTH_CACHE_SECONDS ?? 30),
    cookieSecure: flag('COOKIE_SECURE'),
  },
  // The chain after intake (po_uploads -> OCR -> processed.json -> validation -> DB -> Uniware CSV).
  // PO jobs queue (2026-10-26, constants/po-jobs.ts): local = in-process as before; sqs = SQS queue + worker.
  queue: {
    mode: (process.env.QUEUE_MODE === QUEUE_MODE.SQS ? QUEUE_MODE.SQS : QUEUE_MODE.LOCAL) as QueueMode,
    jobsArn: process.env.SQS_PO_JOBS_ARN ?? '',
    dlqArn: process.env.SQS_PO_JOBS_DLQ_ARN ?? '',
    /** POs worked on at the same time by one worker process (1 = one after another). */
    concurrency: Math.max(1, num('WORKER_CONCURRENCY', PO_JOBS.DEFAULT_CONCURRENCY)),
    /** Pause after each job, so a burst becomes a steady line (0 = none). */
    pauseMs: Math.max(0, num('WORKER_PAUSE_MS', PO_JOBS.DEFAULT_PAUSE_MS)),
    /** true: the API server also runs the worker (local dev, one process). On EC2: a separate `npm run worker` (pm2). */
    workerInServer: flag('WORKER_IN_SERVER'),
  },
  pipeline: {
    // Most emails taken into the chain per process start (new intake + resume); 0 = no limit (production).
    // Emails over the limit are only stored as files (no po_uploads row, no OCR); po:pipeline / po:one take them later.
    limit: Number(process.env.PIPELINE_LIMIT ?? 0),
    // true: at server start, unfinished po_uploads rows are resumed (queued / extracting / processing).
    resumeOnStart: flag('PIPELINE_RESUME'),
  },
  // Demand Planning > In-transit Stock (TypeScript port of the Python tool). Runs in a child process, one at a time.
  intransit: {
    // inputs/ (the 19 CSVs + template), runs/<id>/ (each report), exports/ (connector downloads), cache/
    dir: process.env.INTRANSIT_DIR ?? 'storage/intransit',
    runTimeoutMs: Number(process.env.INTRANSIT_RUN_TIMEOUT_MS ?? 15 * 60 * 1000),
    // Connectors wait on Uniware export jobs (up to an hour each) and Amazon's pacing.
    connectorTimeoutMs: Number(process.env.INTRANSIT_CONNECTOR_TIMEOUT_MS ?? 2 * 60 * 60 * 1000),
    // Heap of the child process that builds the report (~100 MB of CSVs in, ~40 MB workbook out; a build fits in
    // ~350 MB since 2026-10-27). Default: half the machine's memory, at most 3 GB - a fixed 3 GB let a build push the
    // 1 GB dev server into swap until it hung (user, 2026-10-27). Past it the job fails cleanly ("heap out of memory").
    workerMaxMemoryMb: Number(process.env.INTRANSIT_WORKER_MAX_MEMORY_MB ?? Math.min(3072, Math.max(256, Math.floor(os.totalmem() / 1048576 / 2)))),
    // Child processes (builds + fetches) at a time; the others wait their turn. 1 keeps a small server safe.
    maxWorkers: Math.max(1, Number(process.env.INTRANSIT_MAX_WORKERS ?? 1) || 1),
    // Priority of those child processes and what they start (the robots' Chromium, Xvfb): 0 = as the API, 19 = lowest.
    // 10 by default: a build or robot takes only spare CPU, so the ERP's pages stay quick on a small server (2026-10-29).
    /** The weekly Uniware facility check (Mondays; live scope only). false = off on this server. */
    facilityCheck: flag('INTRANSIT_FACILITY_CHECK', 'true'),
    workerNice: Math.min(19, Math.max(0, Number(process.env.INTRANSIT_WORKER_NICE ?? 10) || 0)),
    // Default start date of a report: shipments with an earlier Entry Date are left out. "2026-08-01" (fixed),
    // "79" (the last 79 days before as-of; the team's choice, 2026-10-21) or blank (all). A run can override it.
    // Open Uniware POs are never cut by it (stage combined_intransit).
    fromDate: process.env.INTRANSIT_FROM_DATE ?? '',
    // Shipment_Status / PO_Format: 'pepims' = read from PEPIMS at each build for today; anything else = uploaded
    poSource: (process.env.INTRANSIT_PO_SOURCE ?? 'upload').trim().toLowerCase() === 'pepims' ? 'pepims' : 'upload',
    // The 7 masters + Channel SKU Mapping: 'db' = written from the database into each build's snapshot; else the files
    mastersSource: (process.env.INTRANSIT_MASTERS_SOURCE ?? 'files').trim().toLowerCase() === 'db' ? 'db' : 'files',
    // A paused build (new SKUs / mapping issues to answer, a failed fetch to upload by hand) waits this long, then stops
    // (user, 2026-11-02).
    skuWaitMs: Number(process.env.INTRANSIT_SKU_WAIT_MS ?? 30 * 60 * 1000),
    // QC / B2B report (2026-12-02): delivered more than this many days ago with no GRN = received (blank = 10, the
    // user's choice; 0 = never)
    qcDeliveredDays: /^\d+$/.test((process.env.QC_DELIVERED_DAYS ?? '').trim()) ? Number(process.env.QC_DELIVERED_DAYS) : null,
    // B2B portal robots (R2 2026-12-03, R3 2026-12-08): Zepto SOH + GRN, Purplle GRN, Instamart SOH, Nykaa SOH + GRN, Blinkit SOH fetched at a build for today. They
    // run ONLY on the live server: QC_ROBOTS_ENABLED=true AND the prod database AND INTRANSIT_HOST_ID set and equal to
    // QC_ROBOTS_HOST (qc/portals/guard.ts). Laptop mode always turns them off. Logins: the lab .env's names.
    qcRobots: {
      enabled: flag('QC_ROBOTS_ENABLED'),
      host: (process.env.QC_ROBOTS_HOST ?? '').trim(),
      /** INTRANSIT_HOST_ID as written (hostId falls back to the machine name, which changes at every deploy). */
      hostIdSet: (process.env.INTRANSIT_HOST_ID ?? '').trim(),
      /** Log in and look at the report lists, never press Request / Export / Bulk Download (the first live check). */
      lookOnly: flag('QC_ROBOTS_LOOK_ONLY'),
      /** 'new' = Chrome's new headless (the full browser, hidden); else the headless shell. */
      browser: (process.env.QC_ROBOT_BROWSER ?? '').trim().toLowerCase() === 'new' ? 'new' as const : 'shell' as const,
      /** Lighter browser (no images / fonts); off until checked on each portal. */
      light: flag('QC_ROBOT_LIGHT'),
      grnRequestDays: num('QC_GRN_REQUEST_DAYS', 30),
      /** One portal job's time limit. */
      timeoutMin: num('QC_PORTAL_TIMEOUT_MIN', 8),
      /** How long a job looks for a ready report row after asking. */
      lookS: num('QC_PORTAL_LOOK_S', 90),
      /** The one wait (no worker held) before collecting what was not ready (user 2026-12-03: once, after 5 min). */
      recheckMin: num('QC_PORTAL_RECHECK_MIN', 5),
      /** The whole fetch step of a build: no new portal job after this. */
      budgetMin: num('QC_PORTAL_BUDGET_MIN', 20),
      /** A request with no report row this long after the click is given up for the day. */
      giveupMin: num('QC_PORTAL_GIVEUP_MIN', 30),
      zepto: { user: (process.env.ZEPTO_USER ?? '').trim(), password: process.env.ZEPTO_PASSWORD ?? '' },
      purplle: { pan: (process.env.PURPLLE_PAN ?? '').trim(), user: (process.env.PURPLLE_USER ?? '').trim() },
      instamart: { user: (process.env.INSTAMART_USER ?? '').trim() },
      // R3 (2026-12-08): Nykaa (robot-only login, user 2026-12-01) and Blinkit PartnersBiz
      nykaa: { user: (process.env.NYKAA_USER ?? '').trim() },
      blinkit: { user: (process.env.BLINKIT_USER ?? '').trim() },
      /** Nykaa shows an image CAPTCHA after ~5 logins a day: at most this many logins with a mailed code per IST day. */
      nykaaMaxLogins: num('QC_NYKAA_MAX_LOGINS_PER_DAY', 1),
      /** Nykaa cannot log in again to collect later, so its job looks this long for its reports (minutes). */
      nykaaLookMin: num('QC_NYKAA_LOOK_MIN', 10),
      /** The portals the robots open (comma list; blank = all). E.g. drop blinkit while Cloudflare blocks the server. */
      portals: (process.env.QC_ROBOTS_PORTALS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
    },
    // The upload page warns when the daily inputs were saved more than this many hours apart.
    inputSpreadWarnHours: Number(process.env.INTRANSIT_INPUT_SPREAD_WARN_HOURS ?? 6),
    amazon: {
      clientId: process.env.SPAPI_CLIENT_ID,
      clientSecret: process.env.SPAPI_CLIENT_SECRET,
      refreshToken: process.env.SPAPI_REFRESH_TOKEN,
    },
    flipkart: {
      appId: process.env.FLIPKART_APP_ID,
      appSecret: process.env.FLIPKART_APP_SECRET,
      // Seller Hub robot (user, 2026-10-28): when set, FK_SOH + FK_GRN come from Seller Hub instead of the Seller API;
      // the login OTP is read from the intake mailbox (GMAIL_*). FLIPKART_SELLER_HEADLESS=false shows the browser.
      sellerHub: {
        user: process.env.FLIPKART_SELLER_USER,
        password: process.env.FLIPKART_SELLER_PASSWORD,
        headless: (process.env.FLIPKART_SELLER_HEADLESS ?? 'true').trim().toLowerCase() !== 'false',
      },
    },
    // Myntra Partner Portal robot (user, 2026-10-28): Myntra_SOH + Myntra_GRN. Email + password, no OTP. The browser is
    // never shown unless MYNTRA_PARTNER_HEADLESS=false (it runs on a private Xvfb screen on the server).
    myntra: {
      user: process.env.MYNTRA_PARTNER_USER,
      password: process.env.MYNTRA_PARTNER_PASSWORD,
      headless: (process.env.MYNTRA_PARTNER_HEADLESS ?? 'true').trim().toLowerCase() !== 'false',
    },
    uniware: {
      // tenant name, or the address copied from the browser (https://<tenant>.unicommerce.com/...)
      tenant: process.env.UNIWARE_TENANT,
      username: process.env.UNIWARE_USERNAME,
      password: process.env.UNIWARE_PASSWORD,
      // OLD, optional: the facilities to export now come from master_facilities.uniware_export (2026-10-26). This list
      // ("A,B,C" or "[A, B, C]", may span lines) is used only where the database has no such column or none is connected.
      facilities: list('UNIWARE_FACILITY'),
      // export jobs at a time (10 measured fine on 19-Oct: 58 jobs in 44 s, no throttling)
      parallel: Number(process.env.UNIWARE_PARALLEL ?? 10),
    },
    // This machine's name in the shared database: its runs carry it, so a restart only closes its own runs.
    hostId: (process.env.INTRANSIT_HOST_ID ?? '').trim() || os.hostname(),
    // Every in-transit file is kept in S3 (user, 2026-10-26; bucket S3_BUCKET): the live server under inventory/, test
    // machines under inventory-test/ (reading inventory/ too). Off = the disk store under INTRANSIT_DIR, as before.
    s3Enabled: flag('INTRANSIT_S3_ENABLED'),
    // A test machine (user, 2026-10-26: one shared test folder): INTRANSIT_TEST=true, or unset on a machine that is
    // not NODE_ENV=production - a laptop that forgot the flag never writes the live reports.
    test: (process.env.INTRANSIT_TEST ?? '').trim()
      ? flag('INTRANSIT_TEST')
      : (process.env.NODE_ENV ?? 'development') !== 'production',
    // Files waiting on this server while S3 cannot be reached (and kept job folders): past this, new work is refused.
    spoolMaxMb: Number(process.env.INTRANSIT_SPOOL_MAX_MB ?? 5000),
  },
  // PO verification (2026-10-22): the Uniware CSV of a processed PO stays locked until a person verifies it against the
  // original PO (constants/po-verify.ts). On unless PO_VERIFY_REQUIRED=false (the switch to drop the step later).
  poVerify: {
    required: flag('PO_VERIFY_REQUIRED', 'true'),
  },
  // D2C internal transfers (plan 2.11): Uniware writes (create SO, cancel, close short) only when this AND
  // d2c:settings.live are true; otherwise only for d2c:settings.testFacilities. Default off.
  // The Uniware SO status sync timer (phase 6): on by default on a server, off in laptop mode (LAPTOP_MODE_OFF).
  // testOnly = local TEST ONLY mode (user, 2026-11-03: "while on local host everything is made in test facility"): only
  // transfers whose sender AND receiving facility are test facilities (TEST_FACILITY + d2c:settings.testFacilities) may be
  // created / imported / edited / sent to Uniware, the sync timer never starts, Sync now reads test transfers only and
  // the in-transit feed is written empty. D2C_TEST_ONLY=true|false wins; unset = on unless NODE_ENV=production (the
  // Docker image sets NODE_ENV=production, so the dev / prod EC2 are not in test mode unless their .env says so).
  // Laptop mode (npm run dev) always forces it on (LAPTOP_MODE_OFF).
  // Uniware sale order status of channel POs (2026-11-06, modules/po-uniware-sync): the timer (read-only on Uniware);
  // off on a laptop; Sync now on PO Overview works either way.
  // tenantFallback (2026-11-25): our read-only Uniware client (PO sync + outside check) also takes UNIWARE_BASE_URL when
  // UNIWARE_TENANT is empty (the laptop .env names it so); in-transit / D2C clients are unchanged.
  poUniwareSync: { enabled: flag('PO_UNIWARE_SYNC_ENABLED', 'true'), tenantFallback: (process.env.UNIWARE_BASE_URL ?? '').trim() },
  // A request with no answer after this many ms gets 503 REQUEST_TIMEOUT (2026-12-01, A17); 0 = off.
  http: {
    requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS ?? 180_000),
    // gzip of API answers (2026-12-09: ~80% of the data sent was uncompressed JSON lists); COMPRESSION_ENABLED=false = off
    compression: process.env.COMPRESSION_ENABLED !== 'false',
  },
  // POs punched in Uniware outside POST_FG (2026-11-25, constants/uniware-outside.ts): the timed read-only search; off on
  // a laptop or with UNIWARE_OUTSIDE_ENABLED=false (Check now works either way).
  uniwareOutside: { enabled: flag('UNIWARE_OUTSIDE_ENABLED', 'true') },
  // Create in Uniware (2026-11-09, constants/uniware-create.ts): the ONE write to Uniware (sale order create). OFF unless
  // UNIWARE_CREATE_ENABLED=true; always off on a laptop. orderPhone = the phone on the sale order address (required by the API).
  uniwareCreate: { enabled: flag('UNIWARE_CREATE_ENABLED') || uniwareTestOn, orderPhone: (process.env.UNIWARE_ORDER_PHONE ?? '').trim() },
  uniwareTest: {
    on: uniwareTestOn, facility: uniwareTestFacility, channel: uniwareTestChannel,
    /** empty = the order's own customer code */
    customerCode: (process.env.UNIWARE_TEST_CUSTOMER_CODE ?? '').trim(),
    /** '' = as prod (bulk one row per unit, channel POs SKU + qty); 'quantity' / 'perUnit' = every order that way */
    shape: (['quantity', 'perUnit'].includes((process.env.UNIWARE_TEST_SHAPE ?? '').trim()) ? (process.env.UNIWARE_TEST_SHAPE ?? '').trim() : '') as '' | 'quantity' | 'perUnit',
  },
  /** Open PO Working item 9 (2026-12-17): shipping packages + picklists created in Uniware. OFF unless 'true'; never on a laptop. */
  // test mode (dev only, 2026-12-24): picklists stay on, but only for the test facility (refused elsewhere in opw-picklist.ts)
  // allocateEnabled: own switch; in test mode it is on by itself (dev only, 2026-12-29: which Uniware call allocates?)
  opwPicklist: { enabled: flag('OPW_PICKLIST_ENABLED') && !laptopMode, allocateEnabled: flag('OPW_PICKLIST_ENABLED') && (flag('OPW_ALLOCATE_ENABLED') || uniwareTestOn) && !laptopMode },
  // Cancel a sale order in Uniware from the cancel / re-punch flow (2026-12-16): off until the Uniware admin confirms the
  // permission; off = the team cancels it in Uniware by hand. Always off on a laptop.
  uniwareCancel: { enabled: flag('UNIWARE_CANCEL_ENABLED') && !uniwareTestOn },
  // Re-punch v2 step 3 (2026-12-24): move a still-CREATED sale order to the right warehouse (same code) instead of a
  // re-punch. OFF until tried on TEST_FACILITY; never on a laptop.
  uniwareSwitch: { enabled: flag('UNIWARE_SWITCH_FACILITY_ENABLED') && !laptopMode && !uniwareTestOn },
  d2c: {
    uniwareWrites: (d2cAllFacilities || flag('D2C_UNIWARE_WRITES')) && !uniwareTestOn,
    syncEnabled: flag('D2C_SYNC_ENABLED', 'true'),
    testOnly: d2cAllFacilities ? false : (process.env.D2C_TEST_ONLY ?? '').trim()
      ? (process.env.D2C_TEST_ONLY ?? '').trim().toLowerCase() !== 'false'
      : laptopMode || (process.env.NODE_ENV ?? 'development') !== 'production',
    /** D2C_ALL_FACILITIES (see d2cAllFacilities): the Uniware write gate is open for every facility, d2c:settings.live ignored. */
    allFacilities: d2cAllFacilities,
    /** The Open Sale SKU Transfer mail -> drafts (2026-12-09): timer on / drafts really written (prod only, auto-mode.ts). */
    openSaleMail: { enabled: flag('D2C_OPEN_SALE_MAIL_ENABLED'), liveFlag: flag('D2C_OPEN_SALE_MAIL_LIVE') },
    /**
     * Same-city automatic inward PO at picklist (2026-12-09, auto-inward.ts): LIVE flag (prod only), the receiving
     * facility codes it may run for ('*' = all, empty = none) and the moment it was switched on (older packages are left).
     */
    autoInward: {
      liveFlag: flag('D2C_AUTO_INWARD_LIVE'),
      facilities: (process.env.D2C_AUTO_INWARD_FACILITIES ?? '').split(',').map((x) => x.trim()).filter(Boolean),
      since: (process.env.D2C_AUTO_INWARD_SINCE ?? '').trim() || null,
    },
    /**
     * Supplier lists auto-fix (2026-12-15, vendor-items.ts): LIVE flag (prod only) to add missing products to a vendor's
     * list in Uniware and retry the refused inward POs; warehouses = the auto inward list (autoInward.facilities).
     */
    vendorItems: { liveFlag: flag('D2C_VENDOR_ITEMS_LIVE') },
    /**
     * Invoice PDF onto the inward PO in Uniware (2026-12-09, uniware-docs/): LIVE flag (prod only); the key that encrypts
     * the saved Uniware web login (base64, 32 bytes); without it Connect Uniware is refused.
     */
    invoiceAttach: {
      liveFlag: flag('D2C_INVOICE_ATTACH_LIVE'),
      sessionKey: (process.env.UNIWARE_SESSION_KEY ?? '').trim() || null,
      /** The Uniware user of that login (POST_FG's own; the document host asks for it); unset = UNIWARE_USERNAME (user, 2026-12-10). */
      webUser: (process.env.UNIWARE_WEB_USERNAME ?? '').trim() || (process.env.UNIWARE_USERNAME ?? '').trim(),
      /** Receiving facility codes it runs for ('*' = all); empty = the auto inward list. */
      facilities: (process.env.D2C_INVOICE_ATTACH_FACILITIES ?? '').split(',').map((x) => x.trim()).filter(Boolean),
      /** Only inward POs requested from this ISO time on (the switch-on moment). */
      since: (process.env.D2C_INVOICE_ATTACH_SINCE ?? '').trim() || null,
    },
  },
  // Re-check of POs in review after a master fix (2026-10-22, constants/po-review REVIEW_RECHECK): minutes between
  // automatic runs; 0 = only after masters:load and on the button.
  recheck: {
    minutes: Number(process.env.RECHECK_MINUTES ?? REVIEW_RECHECK.DEFAULT_MINUTES),
  },
  // PEPIMS -> POST_FG import + sync (2026-11-16, constants/pepims-sync.ts): the database PEPIMS's POs are READ from
  // (read-only connection, same DB login). Tests point it at their own copy (postfg_test_pepims).
  pepimsSync: {
    sourceDb: (process.env.PEPIMS_SYNC_SOURCE_DB ?? '').trim() || PEPIMS_DATABASE,
    // ONE WAY only (user 2026-11-17): PEPIMS -> this database and dev -> this database; nothing is ever written into
    // PEPIMS or dev. Both jobs run only when the app's own database is this one (prod), so the dev server / the laptop
    // (database mcaff_postfg_dev) can never import into dev. Tests: their own database.
    targetDb: (process.env.DATA_SYNC_TARGET_DB ?? '').trim() || 'mcaff_postfg_prod',
    // dev -> prod copy (step 2b): the database dev's work is read from (tests: their own copy)
    devCopySourceDb: (process.env.DEV_COPY_SOURCE_DB ?? '').trim() || 'mcaff_postfg_dev',
  },
  // Uniware Item Master -> SKU sync (2026-12-02, owner; constants/uniware-sku-sync.ts). enabled: the nightly run (07:30
  // IST) and writing at all, default OFF; mode: what the nightly run and Sync now do, report (default: report only,
  // nothing written) or apply. Writes only where the app's database is DATA_SYNC_TARGET_DB (prod); elsewhere (dev) only
  // report runs. prefgDb: Pre-FG's database, READ for the "missing in Pre-FG" list (empty = no Pre-FG list).
  // D2C Repunching night copy (2026-12-17, constants/d2c-repunch.ts D2C_REPUNCH_COPY): OFF unless
  // D2C_REPUNCH_COPY_ENABLED=true (needs SELECT on the 4 warehouse tables for our DB login); never on a laptop. The source
  // tables (schema.table, same DB host + login) can be changed; tests point them at their own copy.
  d2cRepunch: {
    copyEnabled: (process.env.D2C_REPUNCH_COPY_ENABLED ?? '').trim().toLowerCase() === 'true',
    since: (process.env.D2C_REPUNCH_COPY_SINCE ?? '').trim() || D2C_REPUNCH_COPY.DEFAULT_SINCE,
    sources: {
      saleOrders: (process.env.D2C_REPUNCH_SRC_SALE_ORDERS ?? '').trim() || D2C_REPUNCH_COPY.SOURCES.SALE_ORDERS,
      tracking: (process.env.D2C_REPUNCH_SRC_TRACKING ?? '').trim() || D2C_REPUNCH_COPY.SOURCES.TRACKING,
      courierGroups: (process.env.D2C_REPUNCH_SRC_COURIER_GROUPS ?? '').trim() || D2C_REPUNCH_COPY.SOURCES.COURIER_GROUPS,
      refunds: (process.env.D2C_REPUNCH_SRC_REFUNDS ?? '').trim() || D2C_REPUNCH_COPY.SOURCES.REFUNDS,
    },
    // Engine (2026-12-17): Abhiraj's Uniware login (SSM, never in chat / logs). Reads (search / get) need only these;
    // CREATE also needs D2C_REPUNCH_CREATE_ENABLED=true and is never on a laptop (user: no real repunch from POST_FG
    // until the old console + sheet are switched off).
    uniware: {
      baseUrl: (process.env.D2C_REPUNCH_UNIWARE_BASE_URL ?? '').trim(),
      username: (process.env.D2C_REPUNCH_UNIWARE_USERNAME ?? '').trim(),
      password: process.env.D2C_REPUNCH_UNIWARE_PASSWORD ?? '',
    },
    createEnabled: !laptopMode && flag('D2C_REPUNCH_CREATE_ENABLED') && !uniwareTestOn,
  },
  // Night insights for Operations Analytics (2026-12-15): ON unless ANALYTICS_NIGHT_ENABLED=false; never on a laptop.
  analyticsNight: { enabled: (process.env.ANALYTICS_NIGHT_ENABLED ?? '').trim().toLowerCase() !== 'false' },
  uniwareSkuSync: {
    enabled: flag('UNIWARE_SKU_SYNC_ENABLED'),
    mode: ((process.env.UNIWARE_SKU_SYNC_MODE ?? '').trim().toLowerCase() === UNIWARE_SKU_SYNC_MODE.APPLY ? UNIWARE_SKU_SYNC_MODE.APPLY : UNIWARE_SKU_SYNC_MODE.REPORT),
    prefgDb: (process.env.UNIWARE_SYNC_PREFG_DB ?? '').trim(),
    // Release B (2026-12-07): one more database apply may write into besides DATA_SYNC_TARGET_DB (the dev server's
    // mcaff_postfg_dev); empty = none. Sync now only: the nightly run stays tied to DATA_SYNC_TARGET_DB. Laptop mode
    // blanks it (LAPTOP_MODE_OFF) and switches the sync off anyway.
    applyDb: (process.env.UNIWARE_SKU_SYNC_APPLY_DB ?? '').trim(),
  },
  // Channel API connectors (2026-10-16): POs pulled from channel APIs into the same chain. Off by default, like the
  // email listener; each connector also needs its own keys. Poll minutes: the connector's env value, else the constant.
  channelApi: {
    enabled: flag('CHANNEL_API_ENABLED'),
    amazon: {
      clientId: process.env.SPAPI_CLIENT_ID,
      clientSecret: process.env.SPAPI_CLIENT_SECRET,
      refreshToken: process.env.SPAPI_REFRESH_TOKEN,
      region: (process.env.SPAPI_REGION ?? 'EU').toUpperCase(),
      pollMinutes: process.env.AMAZON_POLL_MINUTES ? Number(process.env.AMAZON_POLL_MINUTES) : undefined,
    },
    // Flipkart consignments (2026-10-30): how often the connector looks at what the Seller Hub robot fetched (DB only)
    flipkart: {
      pollMinutes: process.env.FLIPKART_POLL_MINUTES ? Number(process.env.FLIPKART_POLL_MINUTES) : undefined,
    },
  },
  // Logging (2026-10-19; constants/logging.ts). EC2: LOG_FORMAT=json (the CloudWatch agent sends the pm2 log files to
  // /mcaffeine-erp-post-fg/po-api-ec2/<env>), DB_LOGGING=false. Limits in ms unless named otherwise; 0 switches one off.
  log: {
    level: (LOG_LEVEL_RANK[logLevel] ? logLevel : LOG_DEFAULTS.LEVEL) as LogLevel,
    format: (logFormat === LOG_FORMAT.JSON ? LOG_FORMAT.JSON : LOG_FORMAT.PRETTY) as LogFormat,
    dbSlowMs: num('DB_SLOW_MS', LOG_DEFAULTS.DB_SLOW_MS),
    apiSlowMs: num('API_SLOW_MS', LOG_DEFAULTS.API_SLOW_MS),
    extSlowMs: num('EXT_SLOW_MS', LOG_DEFAULTS.EXT_SLOW_MS),
    jobSlowMs: num('JOB_SLOW_MS', LOG_DEFAULTS.JOB_SLOW_MS),
    dbQueriesWarn: num('DB_QUERIES_WARN', LOG_DEFAULTS.DB_QUERIES_WARN),
    responseWarnKb: num('RESPONSE_WARN_KB', LOG_DEFAULTS.RESPONSE_WARN_KB),
    repeatWarn: num('REPEAT_WARN', LOG_DEFAULTS.REPEAT_WARN),
    eventLoopWarnMs: num('EVENT_LOOP_WARN_MS', LOG_DEFAULTS.EVENT_LOOP_WARN_MS),
    memoryWarnMb: num('MEMORY_WARN_MB', LOG_DEFAULTS.MEMORY_WARN_MB),
    monitorSeconds: num('MONITOR_SECONDS', LOG_DEFAULTS.MONITOR_SECONDS),
    heartbeatMinutes: num('MONITOR_HEARTBEAT_MINUTES', LOG_DEFAULTS.HEARTBEAT_MINUTES),
  },
  // Shared cache (2026-11-10; constants/cache.ts, modules/cache). REDIS_URL empty = this server's memory (laptop, tests).
  // AWS ElastiCache (Redis OSS / Valkey): REDIS_URL=rediss://<primary or configuration endpoint>:6379 (rediss = in-transit
  // encryption ON), the AUTH token in REDIS_PASSWORD (SSM SecureString, never in the URL), REDIS_CLUSTER=true for
  // ElastiCache Serverless or cluster mode enabled. Only the host part of the URL is ever logged.
  cache: {
    enabled: flag('CACHE_ENABLED', 'true'),
    ttlSeconds: Math.max(1, num('CACHE_TTL_SECONDS', CACHE.TTL_SECONDS)),
    keyPrefix: (process.env.CACHE_KEY_PREFIX ?? '').trim() || CACHE.KEY_PREFIX,
    redisUrl: (process.env.REDIS_URL ?? '').trim(),
    redisUsername: process.env.REDIS_USERNAME || undefined,
    redisPassword: process.env.REDIS_PASSWORD || undefined,
    // TLS: from the URL (rediss://) unless REDIS_TLS says otherwise
    redisTls: process.env.REDIS_TLS ? flag('REDIS_TLS') : (process.env.REDIS_URL ?? '').trim().startsWith('rediss://'),
    redisCluster: flag('REDIS_CLUSTER'),
    // one CACHE_STATS summary line every this many minutes (0 = never)
    statsMinutes: Math.max(0, num('CACHE_STATS_MINUTES', CACHE.STATS_EVERY_MINUTES)),
    // RAM the memory store may use for all answers (never disk)
    memoryMaxMb: Math.max(1, num('CACHE_MEMORY_MAX_MB', CACHE.MEMORY_MAX_MB)),
  },
  storage: {
    emailDir: process.env.EMAIL_STORAGE_DIR ?? 'storage/emails',
    gmailStateFile: process.env.GMAIL_STATE_FILE ?? 'storage/gmail-state.json',
    // Remove finished emails' local folders once their files are confirmed in S3 (constants LOCAL_CLEANUP; 2026-10-23).
    cleanupEnabled: flag('LOCAL_CLEANUP_ENABLED'),
  },
  // Copy of the email storage in S3: <prefix><label>/<folder>/<file>, the same layout as EMAIL_STORAGE_DIR.
  // Local storage stays; S3 is written after it. Credentials come from AWS_* (later the EC2 IAM role).
  s3: {
    enabled: flag('S3_ENABLED'),
    bucket: process.env.S3_BUCKET ?? 'mcaffeine-erp-post-fg-s3-dev',
    region: process.env.S3_REGION ?? process.env.AWS_REGION ?? 'ap-south-1',
    prefix: process.env.S3_EMAIL_PREFIX ?? '',
  },
};
