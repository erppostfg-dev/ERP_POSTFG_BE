import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { checkCopyHealth } from '../../src/modules/d2c-repunch/health';
import { closeDb, insert, resetDb } from '../helpers/db';

/*
 * Night-copy checks (2026-12-17, his verify_snapshot.py): padded codes, a stray source value, no-AWB share, delivered
 * rate only judged from enough closed repunches, missing refunds / courier groups.
 */

const row = (i: number, extra: Record<string, unknown> = {}) => ({
  sale_order_code: `${4000 + i}_1`, display_order_code: String(4000 + i), channel: 'MCAFFEINE_D2C', created_at: '2026-11-05 10:00:00',
  origin: 'sale_orders', source: 'pipeline', rp_awb: `AWB${i}`, rp_status: 'Delivered', rp_courier_group: `G${i % 9}`, orig_courier_group: 'G1', ...extra,
});

beforeEach(resetDb);
afterAll(closeDb);

describe('copy health', () => {
  it('an empty copy fails the volume checks', async () => {
    const h = await checkCopyHealth();
    expect(h.ok).toBe(false);
    expect(h.checks.find((c) => c.key === 'volume')?.ok).toBe(false);
  });

  it('flags padded codes, a third source value and too many missing AWBs; delivered rate waits for enough rows', async () => {
    for (let i = 0; i < 9; i++) await insert('d2c_repunch_orders', row(i));
    await insert('d2c_repunch_orders', row(20, { display_order_code: ' 4020', source: 'sheet', rp_awb: null }));
    await insert('d2c_repunch_tracking', { awb: 'A1', display_order_code: '4000', sale_order_code: '4000_1', channel: 'MCAFFEINE_D2C' });
    await insert('d2c_repunch_refunds', { lookup_key: '4000', platform_order_number: '4000', status: 'processed' });
    const h = await checkCopyHealth();
    const by = Object.fromEntries(h.checks.map((c) => [c.key, c.ok]));
    expect(by).toMatchObject({ volume: true, tracking: true, refunds: true, padded: false, source: false, no_awb: false, groups: true });
    expect(by.delivered).toBeUndefined();
    expect(h.notes.join(' ')).toMatch(/not judged yet/);
  });
});
