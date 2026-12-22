/*
 * Long jobs (2026-12-22, user: big lists must not hit the 60 s load balancer cut-off; "use this for big work in
 * future"): a request that may take more than a few seconds starts a job in the server and answers 202 { jobId } at
 * once; the screen asks GET .../:jobId every LONG_JOB.POLL_MS for progress and the result. Kept in server memory only
 * (one server today): a finished job stays KEEP_MS, a restart loses running ones (the screen says "run it again").
 */
export const LONG_JOB = {
  /** Finished jobs kept this long for the screen to read the result. */
  KEEP_MS: 30 * 60_000,
  /** Jobs running at once on the server (all kinds); one more = 503 LONG_JOB_BUSY. */
  MAX_RUNNING: 10,
  /** Jobs running at once per person and kind; one more = the older one keeps running, the new one is refused. */
  MAX_PER_PERSON: 2,
  /** What the screens use between two progress reads. */
  POLL_MS: 1500,
} as const;

export const LONG_JOB_STATUS = { RUNNING: 'running', DONE: 'done', FAILED: 'failed' } as const;
export type LongJobStatus = (typeof LONG_JOB_STATUS)[keyof typeof LONG_JOB_STATUS];

export const LONG_JOB_KIND = { D2C_REPUNCH_CHECK: 'd2c-repunch-check', D2C_REPUNCH_RAPID_CHECK: 'd2c-repunch-rapid-check' } as const;
export type LongJobKind = (typeof LONG_JOB_KIND)[keyof typeof LONG_JOB_KIND];
