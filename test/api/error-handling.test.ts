import express from 'express';
import supertest from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import '../../src/utils/async-routes';
import { env } from '../../src/config/env';
import { errorHandler } from '../../src/middlewares/errorHandler';
import { requestLog } from '../../src/middlewares/request-log';
import { requestTimeout } from '../../src/middlewares/request-timeout';
import { PROCESS_SAFETY, rejectionFlood } from '../../src/utils/process-monitor';
import { appError } from '../../src/utils/AppError';
import { ERROR_CODES } from '../../src/constants';

/*
 * Keep the app up (2026-12-01, backlog A17 steps 2-3): an async route without its own try / catch still answers the
 * usual JSON error; a request that never answers gets 503 REQUEST_TIMEOUT (live streams and uploads left out); an
 * answer after that is dropped quietly; unhandled promise failures restart the server only when they flood.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timeoutBefore = env.http.requestTimeoutMs;
afterEach(() => { env.http.requestTimeoutMs = timeoutBefore; });

const appWith = (setup: (a: express.Express) => void) => {
  const a = express();
  a.use(requestLog);
  a.use(requestTimeout);
  setup(a);
  a.use(errorHandler);
  return a;
};

describe('async route errors', () => {
  it('a rejected async handler (no try / catch) answers the usual JSON error with a requestId', async () => {
    const a = appWith((x) => {
      x.get('/boom', async () => { await sleep(1); throw new Error('database said no'); });
      x.get('/known', async () => { await sleep(1); throw appError(ERROR_CODES.ROUTE_NOT_FOUND, 'GET', '/known'); });
      x.get('/ok', async (_req, res) => { await sleep(1); res.json({ data: 1 }); });
    });
    const boom = await supertest(a).get('/boom').expect(500);
    expect(boom.body.error).toMatchObject({ code: 'INTERNAL', message: 'Internal server error', requestId: expect.any(String) });
    expect(JSON.stringify(boom.body)).not.toContain('database said no'); // a 500 never shows internals
    expect((await supertest(a).get('/known').expect(404)).body.error.code).toBe('ROUTE_NOT_FOUND');
    expect((await supertest(a).get('/ok').expect(200)).body).toEqual({ data: 1 });
  });

  it('a handler that already catches and calls next(err) works as before (one answer)', async () => {
    const a = appWith((x) => x.get('/caught', async (_req, _res, next) => { try { await sleep(1); throw new Error('x'); } catch (err) { next(err); } }));
    expect((await supertest(a).get('/caught').expect(500)).body.error.code).toBe('INTERNAL');
  });
});

describe('request timeout', () => {
  it('no answer in time -> 503 REQUEST_TIMEOUT; the late answer is dropped and the server keeps answering', async () => {
    env.http.requestTimeoutMs = 80;
    const a = appWith((x) => {
      x.get('/slow', async (_req, res) => { await sleep(250); res.json({ data: 'late' }); });
      x.get('/fast', (_req, res) => { res.json({ data: 'fast' }); });
    });
    const slow = await supertest(a).get('/slow').expect(503);
    expect(slow.body.error).toMatchObject({ code: 'REQUEST_TIMEOUT', requestId: expect.any(String) });
    await sleep(250); // the late res.json throws "headers already sent": caught, logged, nothing breaks
    expect((await supertest(a).get('/fast').expect(200)).body.data).toBe('fast');
  });

  it('live streams and uploads are never cut; 0 = off', async () => {
    env.http.requestTimeoutMs = 50;
    const a = appWith((x) => {
      x.get('/stream', async (_req, res) => { await sleep(150); res.json({ data: 'stream' }); });
      x.post('/upload', async (_req, res) => { await sleep(150); res.json({ data: 'upload' }); });
    });
    expect((await supertest(a).get('/stream').set('Accept', 'text/event-stream').expect(200)).body.data).toBe('stream');
    expect((await supertest(a).post('/upload').set('Content-Type', 'multipart/form-data; boundary=x').send('--x--').expect(200)).body.data).toBe('upload');
    env.http.requestTimeoutMs = 0;
    expect((await supertest(a).get('/stream').expect(200)).body.data).toBe('stream');
  });
});

describe('unhandled promise failures', () => {
  it('logged and kept running; only more than REJECTIONS_MAX within the window restarts', () => {
    const t0 = 1_000_000_000_000;
    for (let i = 0; i < PROCESS_SAFETY.REJECTIONS_MAX; i++) expect(rejectionFlood(t0 + i)).toBe(false);
    expect(rejectionFlood(t0 + 100)).toBe(true);
    // after the window, old ones no longer count
    expect(rejectionFlood(t0 + PROCESS_SAFETY.REJECTIONS_WINDOW_MS + 1_000)).toBe(false);
  });
});
