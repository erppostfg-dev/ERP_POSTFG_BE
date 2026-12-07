import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTROL_TOWER } from '../../src/constants';
import { api, loginAs } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { covers } from '../helpers/routes';

/*
 * Control tower (2026-12-07, Release B): GET /admin/control-tower = the data sync + Uniware SKU sync status, the weekly
 * facility check and the last runs of the Uniware-facing syncs, in one read-only answer. Admins + developers only.
 */
covers(['GET /admin/control-tower']);

const P = '/api/v1/admin/control-tower';
const state = (key: string, value: unknown) => insert('app_state', { state_key: key, value: JSON.stringify(value), updated_at: new Date() });

beforeEach(resetDb);
afterAll(closeDb);

describe('control tower', () => {
  it('admins and developers only', async () => {
    await api().get(P).expect(401);
    const viewer = await loginAs('viewer');
    expect((await api().get(P).set('Cookie', viewer.cookie)).status).toBe(403);
    const dev = await loginAs('developer');
    await api().get(P).set('Cookie', dev.cookie).expect(200);
  });

  it('nothing ran yet: every part answers, the jobs are null', async () => {
    const admin = await loginAs('admin');
    const d = (await api().get(P).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(d.database).toBe('mcaff_postfg_test');
    expect(d.dataSync).toMatchObject({ database: 'mcaff_postfg_test', pepims: { ok: null }, devCopy: { ok: null } });
    expect(d.uniwareSkuSync).toMatchObject({ database: 'mcaff_postfg_test', enabled: false, runs: [], applyDb: null });
    expect(d.facilityCheck).toMatchObject({ checkedAt: null, newFacilities: { count: 0, codes: [] }, disabled: { count: 0, codes: [] } });
    expect(d.jobs).toEqual({ d2cSync: null, poUniwareSync: null, uniwareOutside: null });
  });

  it('reads the facility check, the sync records and the Uniware SKU runs', async () => {
    const admin = await loginAs('admin');
    const k = CONTROL_TOWER.STATE_KEYS;
    await state(k.facilityCheck, {
      checkedAt: '2026-12-07T04:00:00.000Z', attemptedAt: '2026-12-07T04:00:00.000Z', error: null,
      newFacilities: [{ code: 'NEW_WH', name: 'New' }], disabled: [{ code: 'OLD_WH' }, { code: 'OLD_WH2' }], ignored: ['X'],
    });
    await state(k.d2cSync, { lastStartedAt: '2026-12-07T05:00:00.000Z', lastEndedAt: '2026-12-07T05:01:00.000Z', lastOkAt: '2026-12-07T05:01:00.000Z', lastError: null, counts: { read: 3 }, trigger: 'timer' });
    await state(k.uniwareOutside, { lastStartedAt: null, lastEndedAt: '2026-12-07T06:00:00.000Z', lastOkAt: null, lastError: 'Uniware down', trigger: 'button', counts: { calls: 1 } });
    await insert('uniware_sku_sync_runs', { mode: 'report', status: 'succeeded', triggered_by: 'nightly', database_name: 'mcaff_postfg_test', started_at: new Date(), finished_at: new Date() });
    const d = (await api().get(P).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(d.facilityCheck).toMatchObject({ checkedAt: '2026-12-07T04:00:00.000Z', error: null, newFacilities: { count: 1, codes: ['NEW_WH'] }, disabled: { count: 2, codes: ['OLD_WH', 'OLD_WH2'] }, ignored: 1 });
    expect(d.jobs.d2cSync).toMatchObject({ lastOkAt: '2026-12-07T05:01:00.000Z', lastError: null, trigger: 'timer', counts: { read: 3 } });
    expect(d.jobs.poUniwareSync).toBeNull();
    expect(d.jobs.uniwareOutside).toMatchObject({ lastOkAt: null, lastError: 'Uniware down', trigger: 'button' });
    expect(d.uniwareSkuSync.runs).toEqual([expect.objectContaining({ mode: 'report', status: 'succeeded', triggeredBy: 'nightly' })]);
  });
});
