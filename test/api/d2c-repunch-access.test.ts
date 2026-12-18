import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, resetDb } from '../helpers/db';

/*
 * D2C Repunching access (2026-12-17, step 1: pages + roles only, no API yet). Migration D2cRepunchAccess:
 * d2c-logistics = the section without Rapid; d2c-logistics-rapid = + Rapid + the special permission; admin / developer
 * everything; every other role sees nothing of it.
 */
const SECTION = ['/d2c-repunch', '/d2c-repunch/analytics', '/d2c-repunch/explorer', '/d2c-repunch/engine', '/d2c-repunch/runs'];
const RAPID = '/d2c-repunch/rapid';
const CAP = 'd2c-repunch:rapid';

const me = async (who: TestLogin) =>
  (await api().get('/api/v1/auth/me').set('Cookie', who.cookie).expect(200)).body.data as { access: Record<string, string>; capabilities: Record<string, boolean>; pages: { slug: string }[] };

beforeEach(async () => { await resetDb(); });
afterAll(async () => { await closeDb(); });

describe('D2C Repunching access', () => {
  it('D2C Logistics: the section only, no Rapid, nothing else of POST_FG', async () => {
    const m = await me(await loginAs('d2c-logistics'));
    for (const p of SECTION) expect(m.access[p]).toBe('editor');
    expect(m.access[RAPID]).toBe('none');
    expect(m.capabilities[CAP]).toBe(false);
    expect(m.access['/operations/po-overview']).toBe('none');
    expect(m.access['/masters/pep-skus']).toBe('none');
  });

  it('D2C Logistics: Rapid = the section + Rapid + the special permission', async () => {
    const m = await me(await loginAs('d2c-logistics-rapid'));
    for (const p of [...SECTION, RAPID]) expect(m.access[p]).toBe('editor');
    expect(m.capabilities[CAP]).toBe(true);
  });

  it('admin and developer always; other roles never', async () => {
    for (const role of ['admin', 'developer']) {
      const m = await me(await loginAs(role));
      for (const p of [...SECTION, RAPID]) expect(m.access[p]).toBe('editor');
      expect(m.capabilities[CAP]).toBe(true);
    }
    for (const role of ['operations-manager', 'viewer', 'demand-planner']) {
      const m = await me(await loginAs(role));
      for (const p of [...SECTION, RAPID]) expect(m.access[p]).toBe('none');
      expect(m.capabilities[CAP]).toBe(false);
    }
  });

  it('the pages are in the page list (sidebar + Roles tab names)', async () => {
    const m = await me(await loginAs('admin'));
    const slugs = m.pages.map((p) => p.slug);
    for (const p of [...SECTION, RAPID]) expect(slugs).toContain(p);
  });
});
