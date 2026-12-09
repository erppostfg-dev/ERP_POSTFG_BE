import { request } from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../../src/app';
import { loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, resetDb } from '../helpers/db';

/*
 * gzip of API answers (2026-12-09, middlewares/compress.ts): JSON answers go gzipped when the browser asks for it;
 * live streams (SSE) never (they must reach the screen at once); x-no-compression turns it off for one request.
 * Raw http (not supertest / fetch: both unzip by themselves and hide the header).
 */
const V = '/api/v1';
let dev: TestLogin;
let port = 0;
const server = app.listen(0);

/** Status + content-encoding + content-type of one GET; the body is not waited for (streams never end). */
const head = (path: string, headers: Record<string, string>) => new Promise<{ status: number; enc: string | undefined; type: string | undefined }>((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, headers }, (res) => {
    resolve({ status: res.statusCode ?? 0, enc: res.headers['content-encoding'], type: res.headers['content-type'] });
    res.destroy();
  });
  req.on('error', (e: NodeJS.ErrnoException) => { if (e.code !== 'ECONNRESET') reject(e); });
  req.end();
});

beforeEach(async () => {
  await resetDb();
  dev = await loginAs('developer');
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => { server.close(); await closeDb(); });

describe('compression', () => {
  it('a JSON answer over 1 KB is gzipped when asked; plain without Accept-Encoding or with x-no-compression', async () => {
    const zipped = await head(`${V}/auth/me`, { Cookie: dev.cookie, 'Accept-Encoding': 'gzip' });
    expect(zipped).toMatchObject({ status: 200, enc: 'gzip' });
    expect((await head(`${V}/auth/me`, { Cookie: dev.cookie })).enc).toBeUndefined();
    expect((await head(`${V}/auth/me`, { Cookie: dev.cookie, 'Accept-Encoding': 'gzip', 'x-no-compression': '1' })).enc).toBeUndefined();
  });

  it('live streams (SSE) are never gzipped, even when the browser accepts gzip', async () => {
    for (const path of ['/po-review/events', '/po-overview/events']) {
      const r = await head(`${V}${path}`, { Cookie: dev.cookie, Accept: 'text/event-stream', 'Accept-Encoding': 'gzip' });
      expect(r.status, path).toBe(200);
      expect(r.type, path).toContain('text/event-stream');
      expect(r.enc, path).toBeUndefined();
    }
  });
});
