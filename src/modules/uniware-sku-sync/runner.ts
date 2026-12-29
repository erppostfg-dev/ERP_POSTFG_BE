import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { ERROR_CODES, UNIWARE_SKU_SYNC, UNIWARE_SKU_SYNC_MODE, UNIWARE_SKU_SYNC_STATUS, UniwareSkuSyncMode } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { UniwareSkuSyncRun } from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { uniwareCatalog, UNIWARE_KEYS } from '../intransit/sources/uniware';
import { dataSyncRunning, istClock, readKey, saveKey } from '../pepims-sync/sync-runner';
import { DetailsFetcher, uniwareDetailsFetcher } from './details';
import { ItemMasterFetcher, uniwareItemMasterFetcher } from './item-master';
import { openRun, runUniwareSkuSync, SyncRunResult } from './sync.service';

/*
 * When the Uniware SKU sync runs (2026-12-02, owner), next to Admin > Data sync (sync-runner.ts, same patterns):
 *   - nightly ~07:30 IST (after the 01:00-07:00 data sync; it waits while one runs), a server down then catches up until
 *     11:00 IST, a failed run is tried again; only with UNIWARE_SKU_SYNC_ENABLED=true and only on DATA_SYNC_TARGET_DB (prod) or
 *     UNIWARE_SKU_SYNC_APPLY_DB (dev); in the mode of UNIWARE_SKU_SYNC_MODE (report by default);
 *   - "Sync now" (admins): report mode anywhere (dev included); apply where the nightly run may apply, or on the one
 *     extra database UNIWARE_SKU_SYNC_APPLY_DB names (Release B, 2026-12-07: dev). The nightly timer runs on both.
 * One run at a time: this server's own flag, and a run row still "running" (another server, younger than
 * STALE_RUNNING_MS) also counts. The IST day of the last nightly run done is in app_state (NIGHTLY_KEY).
 */

let starting = false;
let running: number | null = null;
let timer: NodeJS.Timeout | null = null;

const where = () => {
  const database = String(AppDataSource.options.database);
  const applyDb = env.uniwareSkuSync.applyDb || null;
  return { database, targetDb: env.pepimsSync.targetDb, isTarget: database === env.pepimsSync.targetDb, applyDb };
};

/** Nightly runs on the target (prod) and on UNIWARE_SKU_SYNC_APPLY_DB (owner, 2026-12-07: dev kept in step with Uniware). */
const nightlyHere = (): boolean => {
  const w = where();
  return w.isTarget || (!!w.applyDb && w.database === w.applyDb);
};

/** Why apply may not run here (null = it may). */
const applyBlocked = (): string | null => {
  const w = where();
  if (!env.uniwareSkuSync.enabled) return 'UNIWARE_SKU_SYNC_ENABLED is not true';
  if (env.uniwareSkuSync.mode !== UNIWARE_SKU_SYNC_MODE.APPLY) return 'UNIWARE_SKU_SYNC_MODE is not apply';
  if (!(w.isTarget || (w.applyDb && w.database === w.applyDb))) {
    return `this server's database is ${w.database}; the sync writes only into ${w.targetDb}${w.applyDb ? ` or ${w.applyDb} (UNIWARE_SKU_SYNC_APPLY_DB)` : ''}`;
  }
  return null;
};

/** The live Item Master through the .env Uniware login (UNIWARE_*; password grant only). */
const liveFetchers = (): { fetcher: ItemMasterFetcher; detailsFetcher: DetailsFetcher } => {
  const u = env.intransit.uniware;
  if (!u.tenant || !u.username || !u.password) throw appError(ERROR_CODES.UNIWARE_SKU_SYNC_NO_LOGIN, UNIWARE_KEYS.join(', '));
  const api = uniwareCatalog(u);
  return { fetcher: uniwareItemMasterFetcher(api), detailsFetcher: uniwareDetailsFetcher(api) };
};

/** The run in progress (this server's, or another's row still running and not stale), or null. */
const busyRun = async (): Promise<number | null> => {
  if (running !== null) return running;
  const row = await AppDataSource.getRepository(UniwareSkuSyncRun).findOne({ where: { status: UNIWARE_SKU_SYNC_STATUS.RUNNING }, order: { id: 'DESC' } });
  return row && Date.now() - new Date(row.startedAt).getTime() < UNIWARE_SKU_SYNC.STALE_RUNNING_MS ? row.id : null;
};

/**
 * Starts a run: 409 when one runs or apply is not allowed here. wait = resolve when it is done (nightly, tests);
 * otherwise it goes on in the background and the run id is returned at once. fetcher: tests give a fixture.
 */
export const startUniwareSkuSync = async (o: { by: string; mode?: UniwareSkuSyncMode; fetcher?: ItemMasterFetcher; detailsFetcher?: DetailsFetcher; wait?: boolean }) => {
  const mode = o.mode ?? env.uniwareSkuSync.mode;
  if (mode === UNIWARE_SKU_SYNC_MODE.APPLY) {
    const why = applyBlocked();
    if (why) throw appError(ERROR_CODES.UNIWARE_SKU_SYNC_APPLY_NOT_HERE, why);
  }
  if (starting) throw appError(ERROR_CODES.UNIWARE_SKU_SYNC_RUNNING, 0);
  starting = true;
  let runId: number;
  try {
    const busy = await busyRun();
    if (busy !== null) throw appError(ERROR_CODES.UNIWARE_SKU_SYNC_RUNNING, busy);
    // a fixture fetcher (tests) brings no details step unless detailsFetcher is given too
    const { fetcher, detailsFetcher } = o.fetcher ? { fetcher: o.fetcher, detailsFetcher: o.detailsFetcher } : liveFetchers();
    runId = await openRun(mode, o.by);
    running = runId;
    const job = runUniwareSkuSync({ runId, mode, fetcher, detailsFetcher }).finally(() => {
      running = null;
    });
    if (o.wait) return { state: 'done' as const, ...(await job) };
    void job.catch((e: unknown) => log.error(LOG_SOURCE.APP, `[uniware-sku-sync] run #${runId} failed: ${e instanceof Error ? e.message : String(e)}`, {
      fix: 'see the run in Admin > Data sync; check the Uniware login (UNIWARE_*) and that facility mCaff_Gurgaon2 can run exports',
    }));
    return { state: 'started' as const, runId, mode };
  } finally {
    starting = false;
  }
};

const runFields = { id: true, mode: true, status: true, triggeredBy: true, databaseName: true, startedAt: true, finishedAt: true, summary: true, error: true } as const;

/** GET: settings, whether apply is allowed here, the nightly state, the last runs (without their reports). */
export const uniwareSkuSyncStatus = async () => {
  const nightly = await readKey<{ lastDate: string | null }>(UNIWARE_SKU_SYNC.NIGHTLY_KEY);
  const at = `${String(UNIWARE_SKU_SYNC.NIGHTLY_IST.HOUR).padStart(2, '0')}:${String(UNIWARE_SKU_SYNC.NIGHTLY_IST.MINUTE).padStart(2, '0')}`;
  return {
    ...where(),
    enabled: env.uniwareSkuSync.enabled,
    mode: env.uniwareSkuSync.mode,
    applyBlocked: applyBlocked(),
    prefgReport: !!env.uniwareSkuSync.prefgDb,
    running: await busyRun(),
    nightly: { atIst: at, lastDate: nightly.lastDate ?? null, timerOn: timer !== null },
    runs: await AppDataSource.getRepository(UniwareSkuSyncRun).find({ select: runFields, order: { id: 'DESC' }, take: UNIWARE_SKU_SYNC.RUNS_LISTED }),
  };
};

/** GET one run with its report. */
export const uniwareSkuSyncRun = async (id: string): Promise<UniwareSkuSyncRun> => {
  const row = /^[1-9]\d{0,9}$/.test(id) ? await AppDataSource.getRepository(UniwareSkuSyncRun).findOneBy({ id: Number(id) }) : null;
  if (!row) throw appError(ERROR_CODES.UNIWARE_SKU_SYNC_RUN_NOT_FOUND, id);
  return row;
};

/** app_state NIGHTLY_KEY: lastDate = the last IST day it was done; tryDate / tries / nextAt = the tries of a day not done. */
interface NightlyState { lastDate: string | null; tryDate: string | null; tries: number; nextAt: string | null }

/**
 * The nightly run when due (on, prod or the apply DB, 07:30-11:00 IST, not done this IST day, no data sync running). A
 * failed run (2026-12-28: "login failed, 429" four mornings in a row, never tried again) is tried again after
 * NIGHTLY_RETRY_MINUTES; safe to repeat: an apply run writes in one transaction.
 */
export const runUniwareSkuNightlyIfDue = async (now = new Date(), fetcher?: ItemMasterFetcher): Promise<SyncRunResult | null> => {
  if (!env.uniwareSkuSync.enabled || !nightlyHere() || running !== null || dataSyncRunning()) return null;
  const c = istClock(now);
  const from = UNIWARE_SKU_SYNC.NIGHTLY_IST.HOUR * 60 + UNIWARE_SKU_SYNC.NIGHTLY_IST.MINUTE;
  if (c.minutes < from || c.minutes >= UNIWARE_SKU_SYNC.NIGHTLY_IST.END_HOUR * 60) return null;
  const state = await readKey<NightlyState>(UNIWARE_SKU_SYNC.NIGHTLY_KEY);
  if (state.lastDate === c.date) return null;
  const waits = UNIWARE_SKU_SYNC.NIGHTLY_RETRY_MINUTES;
  const tries = (state.tryDate === c.date ? state.tries ?? 0 : 0) + 1;
  if (tries > waits.length + 1 || (tries > 1 && state.nextAt && now.getTime() < new Date(state.nextAt).getTime())) return null;
  // the try is counted first: a crash half-way never makes it run again and again the same day
  const wait: number | undefined = waits[tries - 1];
  await saveKey(UNIWARE_SKU_SYNC.NIGHTLY_KEY, {
    lastDate: state.lastDate ?? null, tryDate: c.date, tries, nextAt: wait === undefined ? null : new Date(now.getTime() + wait * 60_000).toISOString(),
  } satisfies NightlyState);
  log.info(LOG_SOURCE.APP, `[uniware-sku-sync] nightly run for ${c.date} (IST), mode ${env.uniwareSkuSync.mode}, try ${tries} of ${waits.length + 1}`);
  try {
    const r = await startUniwareSkuSync({ by: UNIWARE_SKU_SYNC.BY_NIGHTLY, wait: true, fetcher });
    await saveKey(UNIWARE_SKU_SYNC.NIGHTLY_KEY, { lastDate: c.date });
    return 'summary' in r ? r : null;
  } catch (e) {
    throw Object.assign(new Error(`${e instanceof Error ? e.message : String(e)} (try ${tries} of ${waits.length + 1}, ${wait === undefined ? 'given up until tomorrow: use Sync now in Admin > Data sync' : `next in ${wait} min`})`), { cause: e });
  }
};

/** Server start (not on a laptop): looks once a minute; nothing unless enabled and this is prod or the apply DB. */
export const startUniwareSkuSyncTimer = (): void => {
  if (timer) return;
  const w = where();
  if (!env.uniwareSkuSync.enabled || !nightlyHere()) {
    log.info(LOG_SOURCE.APP, `[uniware-sku-sync] nightly run off here (UNIWARE_SKU_SYNC_ENABLED=${env.uniwareSkuSync.enabled}, database ${w.database}, target ${w.targetDb}, apply db ${w.applyDb ?? '-'})`);
    return;
  }
  timer = setInterval(() => {
    runUniwareSkuNightlyIfDue().catch((e: unknown) => log.error(LOG_SOURCE.APP, `[uniware-sku-sync] nightly run failed: ${e instanceof Error ? e.message : String(e)}`));
  }, UNIWARE_SKU_SYNC.CHECK_EVERY_MS);
  timer.unref();
  log.info(LOG_SOURCE.APP, `[uniware-sku-sync] nightly run at ${UNIWARE_SKU_SYNC.NIGHTLY_IST.HOUR}:${String(UNIWARE_SKU_SYNC.NIGHTLY_IST.MINUTE).padStart(2, '0')} IST, mode ${env.uniwareSkuSync.mode}`);
};
