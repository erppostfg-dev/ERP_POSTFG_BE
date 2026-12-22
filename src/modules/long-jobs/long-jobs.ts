import { randomUUID } from 'node:crypto';
import { ERROR_CODES } from '../../constants/errors';
import { LOG_SOURCE } from '../../constants/logging';
import { LONG_JOB, LONG_JOB_STATUS, LongJobKind, LongJobStatus } from '../../constants/long-jobs';
import { AppError, appError } from '../../utils/AppError';
import { log } from '../../utils/logger';

/**
 * Long jobs (constants/long-jobs.ts): start slow work in the background and let the screen read progress + the result.
 * Use for anything that can take more than ~20 s (the load balancer cuts a request at 60 s):
 *   const job = startLongJob(kind, userId, total, (progress) => doWork(..., progress));  -> res.status(202) { jobId }
 *   getLongJob(kind, jobId, userId)                                                         -> { status, done, total, result | error }
 * Only the person who started a job reads it. Memory only: never used for work that must survive a restart.
 */
export interface LongJobView<T> {
  jobId: string; kind: LongJobKind; status: LongJobStatus; done: number; total: number;
  startedAt: string; finishedAt: string | null; result: T | null; error: { code: string; message: string } | null;
}
interface Job<T> extends LongJobView<T> { owner: number }

const jobs = new Map<string, Job<unknown>>();

const sweep = () => {
  const cut = Date.now() - LONG_JOB.KEEP_MS;
  for (const [id, j] of jobs) if (j.finishedAt && Date.parse(j.finishedAt) < cut) jobs.delete(id);
};

const view = <T>(j: Job<T>): LongJobView<T> => {
  const { owner: _owner, ...rest } = j;
  return { ...rest };
};

export const startLongJob = <T>(kind: LongJobKind, owner: number, total: number, work: (progress: (done: number) => void) => Promise<T>): LongJobView<T> => {
  sweep();
  const running = [...jobs.values()].filter((j) => j.status === LONG_JOB_STATUS.RUNNING);
  if (running.length >= LONG_JOB.MAX_RUNNING) throw appError(ERROR_CODES.LONG_JOB_BUSY);
  if (running.filter((j) => j.owner === owner && j.kind === kind).length >= LONG_JOB.MAX_PER_PERSON) throw appError(ERROR_CODES.LONG_JOB_ONE_AT_A_TIME);
  const job: Job<T> = {
    jobId: randomUUID(), kind, owner, status: LONG_JOB_STATUS.RUNNING, done: 0, total,
    startedAt: new Date().toISOString(), finishedAt: null, result: null, error: null,
  };
  jobs.set(job.jobId, job);
  const startedMs = Date.now();
  void (async () => {
    try {
      job.result = await work((done) => { job.done = Math.min(done, job.total); });
      job.done = job.total;
      job.status = LONG_JOB_STATUS.DONE;
    } catch (e) {
      job.status = LONG_JOB_STATUS.FAILED;
      job.error = e instanceof AppError ? { code: e.code, message: e.message } : { code: ERROR_CODES.INTERNAL, message: e instanceof Error ? e.message.slice(0, 300) : String(e) };
      log.warn(LOG_SOURCE.APP, `[long-job] ${kind} ${job.jobId} failed`, { owner, error: job.error.message });
    } finally {
      job.finishedAt = new Date().toISOString();
      log.info(LOG_SOURCE.APP, `[long-job] ${kind} ${job.jobId} ${job.status}`, { owner, total, ms: Date.now() - startedMs });
    }
  })();
  return view(job);
};

/** The job for its owner only; unknown, someone else's or swept = 404 LONG_JOB_NOT_FOUND. */
export const getLongJob = <T>(kind: LongJobKind, jobId: string, owner: number): LongJobView<T> => {
  sweep();
  const j = jobs.get(jobId) as Job<T> | undefined;
  if (!j || j.kind !== kind || j.owner !== owner) throw appError(ERROR_CODES.LONG_JOB_NOT_FOUND);
  return view(j);
};

/** Tests only. */
export const clearLongJobs = () => jobs.clear();
