import fs from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reopenLoginDay } from '../qc/portals/ledger';
import { cachesOut } from '../s3/caches';

// The one-time CAPTCHA lift (Connect Nykaa) and the saved logins' write-back after a job (2026-12-14), on a fake database.

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../../config/data-source', () => ({ AppDataSource: { isInitialized: true, query: (...a: unknown[]) => query(...a) } }));

beforeEach(() => query.mockReset());

describe('reopenLoginDay (U3: a fresh connect lifts today\'s block once)', () => {
  it('blocked and never reopened: one conditional UPDATE lifts it', async () => {
    query.mockResolvedValueOnce({ affectedRows: 1 });
    expect(await reopenLoginDay('nykaa', '2026-12-15')).toBe('lifted');
    const [sql, args] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/UPDATE[\s\S]*reopenedAt[\s\S]*JSON_TYPE\(JSON_EXTRACT\(value, '\$\.blocked'\)\) = 'STRING'/);
    expect(args[2]).toBe('qc:login:nykaa:2026-12-15');
  });
  it('lifted once already and blocked again: still blocked till tomorrow', async () => {
    query.mockResolvedValueOnce({ affectedRows: 0 }).mockResolvedValueOnce([{ value: { count: 0, blocked: 'a CAPTCHA', reopenedAt: 'x' } }]);
    expect(await reopenLoginDay('nykaa', '2026-12-15')).toBe('still-blocked');
  });
  it('not blocked today: nothing to lift', async () => {
    query.mockResolvedValueOnce({ affectedRows: 0 }).mockResolvedValueOnce([]);
    expect(await reopenLoginDay('nykaa', '2026-12-15')).toBeNull();
  });
});

describe('cachesOut: a saved login goes back only if nobody connected a newer one meanwhile', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caches-'));
  });

  it('session changed by the job: conditional UPDATE against what the job started with', async () => {
    fs.writeFileSync(path.join(dir, 'nykaa-session.json'), 'new');
    query.mockResolvedValueOnce({ affectedRows: 1 });
    await cachesOut(dir, new Map([['nykaa-session.json', 'old']]));
    const [sql, args] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/^UPDATE .* WHERE state_key = \? AND value = CAST\(\? AS JSON\)$/);
    expect(args).toEqual([JSON.stringify('new'), expect.any(Date), 'intransit:prod:nykaa-session.json', JSON.stringify('old')]);
  });

  it('someone connected meanwhile (no row matched): the newer login is kept, and said', async () => {
    fs.writeFileSync(path.join(dir, 'nykaa-session.json'), 'new');
    query.mockResolvedValueOnce({ affectedRows: 0 });
    const lines: string[] = [];
    await cachesOut(dir, new Map([['nykaa-session.json', 'old']]), (l) => lines.push(l));
    expect(lines).toEqual(['(nykaa-session.json changed meanwhile - a person connected a newer login; the newer one is kept)']);
  });

  it('no login stored when the job started: INSERT IGNORE (a newer one is never replaced)', async () => {
    fs.writeFileSync(path.join(dir, 'zepto-session.json'), 'new');
    query.mockResolvedValueOnce({ affectedRows: 1 });
    await cachesOut(dir, new Map([['zepto-session.json', '']]));
    expect(String(query.mock.calls[0][0])).toMatch(/^INSERT IGNORE/);
  });

  it('other caches: stored as before (upsert); unchanged files: nothing written', async () => {
    fs.writeFileSync(path.join(dir, 'amazon_grn_closed.csv'), 'a2');
    fs.writeFileSync(path.join(dir, 'purplle-session.json'), 'same');
    query.mockResolvedValue({ affectedRows: 1 });
    await cachesOut(dir, new Map([['amazon_grn_closed.csv', 'a1'], ['purplle-session.json', 'same']]));
    expect(query).toHaveBeenCalledTimes(1);
    expect(String(query.mock.calls[0][0])).toMatch(/ON DUPLICATE KEY UPDATE/);
  });
});
