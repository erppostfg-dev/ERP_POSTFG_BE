import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { istToday } from '../../src/modules/intransit/input-store';
import { addDays } from '../../src/modules/po-working/opw-open-pos';
import { stockAgeDays, tellIfStale } from '../../src/modules/po-working/opw-stock';
import { loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';

/*
 * Open PO Working stale stock (2026-12-17): the newest Uniware daily file older than 1 day -> admin / developer hear it in
 * the bell once a day (the robot missed files on 29 Nov and 4-6 Dec and nobody noticed).
 */
const today = istToday();
let admin: TestLogin;
let viewer: TestLogin;

beforeEach(async () => {
  await resetDb();
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('stale stock', () => {
  it('works out the age in days', () => {
    expect(stockAgeDays(addDays(today, -3), today)).toBe(3);
    expect(stockAgeDays(null, today)).toBeNull();
  });
  it('fresh stock (yesterday) = no bell', async () => {
    await insert('opw_stock_loads', { data_day: addDays(today, -1), status: 'loaded', trigger_source: 'script', files: '{}' });
    expect(await tellIfStale(today)).toBe(false);
    expect(await rows('SELECT id FROM notices')).toHaveLength(0);
  });
  it('old stock = one bell to admin / developer, only once a day', async () => {
    await insert('opw_stock_loads', { data_day: addDays(today, -3), status: 'loaded', trigger_source: 'script', files: '{}' });
    expect(await tellIfStale(today)).toBe(true);
    const sent = await rows('SELECT to_user_id, text, link FROM notices');
    expect(sent.map((n) => n.to_user_id)).toEqual([admin.userId]);
    expect(sent.map((n) => n.to_user_id)).not.toContain(viewer.userId);
    expect(String(sent[0].text)).toContain('3 days ago');
    expect(await tellIfStale(today)).toBe(false);
    expect(await rows('SELECT id FROM notices')).toHaveLength(1);
  });
});

describe('DRR', () => {
  it('merges Hyphen twins and sub-channels, leaves Meesho out, nets returns, divides by the days', async () => {
    const { drrFromRows, drrChannel, coverDays } = await import('../../src/modules/po-working/opw-drr');
    expect(drrChannel('Amazon-Now-HYPHEN')).toBe('Amazon');
    expect(drrChannel('Flipkart Min')).toBe('Flipkart');
    expect(drrChannel('Meesho-HYPHEN')).toBeNull();
    const m = drrFromRows([
      { sku: 'Mcaf1', channel: 'Blinkit', units: 70 }, { sku: 'Mcaf1', channel: 'Blinkit-Hyphen', units: 7 },
      { sku: 'MCAF1', channel: 'Amazon-Now', units: 14 }, { sku: 'Mcaf1', channel: 'Amazon', units: -7 }, { sku: 'Mcaf1', channel: 'Meesho', units: 700 },
    ], 7);
    expect(m.get('mcaf1')).toMatchObject({ drr: 12, units: 84, byChannel: [{ channel: 'Blinkit', drr: 11 }, { channel: 'Amazon', drr: 1 }] });
    expect(coverDays(60, 12)).toBe(5);
    expect(coverDays(60, null)).toBeNull();
  });
});
