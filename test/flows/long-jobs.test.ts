import { afterEach, describe, expect, it } from 'vitest';
import { LONG_JOB, LONG_JOB_KIND } from '../../src/constants/long-jobs';
import { clearLongJobs, getLongJob, startLongJob } from '../../src/modules/long-jobs/long-jobs';
import { appError } from '../../src/utils/AppError';

/* Long jobs (2026-12-22): progress, result, failure as a plain error, owner only, per-person and server limits. */

const K = LONG_JOB_KIND.D2C_REPUNCH_CHECK;
const wait = async (id: string, owner: number) => {
  for (let i = 0; i < 100; i++) {
    const j = getLongJob<number>(K, id, owner);
    if (j.status !== 'running') return j;
    await new Promise((ok) => setTimeout(ok, 5));
  }
  throw new Error('job did not finish');
};

afterEach(clearLongJobs);

describe('long jobs', () => {
  it('reports progress, then the result; only its owner reads it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const job = startLongJob(K, 1, 3, async (progress) => { progress(2); await gate; return 42; });
    await new Promise((ok) => setTimeout(ok, 5));
    expect(getLongJob(K, job.jobId, 1)).toMatchObject({ status: 'running', done: 2, total: 3 });
    expect(() => getLongJob(K, job.jobId, 2)).toThrow(/no longer on the server/);
    expect(() => getLongJob(LONG_JOB_KIND.D2C_REPUNCH_RAPID_CHECK, job.jobId, 1)).toThrow(/no longer on the server/);
    release();
    expect(await wait(job.jobId, 1)).toMatchObject({ status: 'done', done: 3, result: 42 });
  });

  it('a failure keeps the error code and message', async () => {
    const job = startLongJob(K, 1, 1, async () => { throw appError('D2C_REPUNCH_NO_LOGIN'); });
    expect((await wait(job.jobId, 1)).error).toEqual({ code: 'D2C_REPUNCH_NO_LOGIN', message: 'The Uniware login for repunching is not set' });
  });

  it('refuses a third job of the same person and kind, and more than the server limit', () => {
    const never = () => new Promise<number>(() => undefined);
    for (let i = 0; i < LONG_JOB.MAX_PER_PERSON; i++) startLongJob(K, 1, 1, never);
    expect(() => startLongJob(K, 1, 1, never)).toThrow(/already have big checks running/);
    for (let o = 2; LONG_JOB.MAX_PER_PERSON + o - 2 < LONG_JOB.MAX_RUNNING; o++) startLongJob(K, o, 1, never);
    expect(() => startLongJob(K, 99, 1, never)).toThrow(/many big checks/);
  });
});
