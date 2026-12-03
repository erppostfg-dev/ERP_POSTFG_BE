import { describe, expect, it } from 'vitest';
import { GuardInputs, guardReason } from '../qc/portals/guard';

const LIVE: GuardInputs = {
  laptopMode: false, nodeEnv: 'production', test: false, dbName: 'mcaff_postfg_prod', enabled: true,
  hostId: 'postfg-prod', robotsHost: 'postfg-prod', storage: true, db: true,
};

describe('guardReason (portal robots only on the live server, 2026-12-03)', () => {
  it('the live server with everything set may run them', () => {
    expect(guardReason(LIVE)).toBeNull();
    expect(guardReason({ ...LIVE, storage: null, db: null })).toBeNull();
  });
  it('the laptop: laptop mode, or NODE_ENV development with the dev database (INTRANSIT_TEST=false in its .env)', () => {
    expect(guardReason({ ...LIVE, laptopMode: true })).toMatch(/laptop/);
    expect(guardReason({ ...LIVE, nodeEnv: 'development', dbName: 'mcaff_postfg_dev' })).toMatch(/not a production server/);
  });
  it('the dev server (production, live scope, flag on, dev database) may not', () => {
    expect(guardReason({ ...LIVE, dbName: 'mcaff_postfg_dev' })).toMatch(/not the live database/);
  });
  it('test scope, flag off, host not pinned or not the robots host, no storage, no database', () => {
    expect(guardReason({ ...LIVE, test: true })).toMatch(/test reports/);
    expect(guardReason({ ...LIVE, enabled: false })).toMatch(/QC_ROBOTS_ENABLED/);
    expect(guardReason({ ...LIVE, hostId: '' })).toMatch(/INTRANSIT_HOST_ID/);
    expect(guardReason({ ...LIVE, robotsHost: 'other' })).toMatch(/QC_ROBOTS_HOST/);
    expect(guardReason({ ...LIVE, storage: false })).toMatch(/S3/);
    expect(guardReason({ ...LIVE, db: false })).toMatch(/database is not connected/);
  });
});
