import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PAGES } from '../../src/constants';
import { RolePagesExplicit1797500000000 } from '../../src/migrations/1797500000000-RolePagesExplicit';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, db, insert, resetDb, rows } from '../helpers/db';

/*
 * Page names + new pages in Users & Roles > Roles (2026-12-02, user: "if I change the names tomorrow I need them in the
 * roles section also; a new tab: hidden to everyone, only the developer gets the access"):
 *   - ONE list of page names (PAGES): GET /auth/me sends it (the sidebar shows it) and the Roles tab lists the same;
 *   - a page with no row for a role = Hidden (it no longer borrows its section's level); developer = Editor everywhere;
 *   - Admin is editable (else a new page could never reach it), its /admin row survives a save;
 *   - migration RolePagesExplicit wrote every borrowed level as the page's own row (nobody changed on the day).
 */

const V = '/api/v1/admin';
let admin: TestLogin;

beforeEach(async () => {
  await resetDb();
  admin = await loginAs('admin');
});
afterAll(closeDb);

const meOf = async (who: TestLogin) => (await api().get('/api/v1/auth/me').set('Cookie', who.cookie).expect(200)).body.data as {
  access: Record<string, string>;
  pages: { slug: string; label: string; section: string }[];
};

describe('one list of page names', () => {
  it('GET /auth/me sends every page with its name in sidebar order; Roles lists the same names', async () => {
    const me = await meOf(admin);
    expect(me.pages.filter((p) => p.slug !== '/feedback')).toEqual(PAGES.map((p) => ({ slug: p.slug, label: p.label, section: p.section })));
    expect(me.pages).toContainEqual({ slug: '/operations/amazon-inbound', label: 'Channel Pulls', section: 'B2B/B2C Operations' });
    const ops = me.pages.filter((p) => p.section === 'B2B/B2C Operations').map((p) => p.label);
    expect(ops.indexOf('PO Processing & Review')).toBeLessThan(ops.indexOf('PO Overview (PEP IMS)'));

    const rolePages = (await api().get(`${V}/roles/pages`).set('Cookie', admin.cookie).expect(200)).body.data as { slug: string; label: string }[];
    expect(rolePages.find((p) => p.slug === '/operations/amazon-inbound')?.label).toBe('Channel Pulls');
  });
});

describe('a page with no row = Hidden, developer = Editor everywhere', () => {
  it("a role with Editor on the section but no row for a page gets nothing there (no borrowing)", async () => {
    await rows("DELETE FROM page_permissions WHERE role = 'operations-manager' AND page_slug = '/operations/d2c-transfers'");
    expect(await count('page_permissions', "role = 'operations-manager' AND page_slug = '/operations' AND access_level = 'editor'")).toBe(1);
    const mgr = await loginAs('operations-manager');
    const me = await meOf(mgr);
    expect(me.access['/operations/d2c-transfers']).toBe('none');
    expect(me.access['/operations/po-review']).toBe('editor');

    const roles = (await api().get(`${V}/roles`).set('Cookie', admin.cookie).expect(200)).body.data as { key: string; grants: Record<string, string> }[];
    expect(roles.find((r) => r.key === 'operations-manager')?.grants['/operations/d2c-transfers']).toBe('none');
  });

  it('the developer is Editor on every page even with no rows at all, and is locked in Roles', async () => {
    await rows("DELETE FROM page_permissions WHERE role = 'developer'");
    const dev = await loginAs('developer');
    const me = await meOf(dev);
    for (const p of PAGES) expect(me.access[p.slug]).toBe('editor');

    const roles = (await api().get(`${V}/roles`).set('Cookie', admin.cookie).expect(200)).body.data as { key: string; locked: boolean; capabilitiesAlwaysOn: boolean; grants: Record<string, string> }[];
    const d = roles.find((r) => r.key === 'developer')!;
    expect(d.locked).toBe(true);
    expect(Object.values(d.grants).every((l) => l === 'editor')).toBe(true);
    const a = roles.find((r) => r.key === 'admin')!;
    expect(a).toMatchObject({ locked: false, capabilitiesAlwaysOn: true });
    expect(roles.find((r) => r.key === 'viewer')).toMatchObject({ locked: false, capabilitiesAlwaysOn: false });
  });
});

describe('Admin is editable', () => {
  it('saving Admin changes its pages at once and keeps its Users & Roles row', async () => {
    const other = await loginAs('admin');
    await api().patch(`${V}/roles/admin`).set('Cookie', admin.cookie).send({ grants: { '/masters': 'editor', '/masters/pep-skus': 'viewer' } }).expect(200);
    const me = await meOf(other);
    expect(me.access['/masters/pep-skus']).toBe('viewer');
    expect(me.access['/operations/po-review']).toBe('none');
    expect(me.access['/admin']).toBe('editor');
    await api().get(`${V}/users`).set('Cookie', other.cookie).expect(200);
    expect(await count('page_permissions', "role = 'admin' AND page_slug = '/admin' AND access_level = 'editor'")).toBe(1);
  });
});

describe('migration RolePagesExplicit', () => {
  const run = async () => {
    const runner = (await db()).createQueryRunner();
    try {
      await new RolePagesExplicit1797500000000().up(runner);
    } finally {
      await runner.release();
    }
  };

  it("writes a role's section level on its pages without a row, keeps own rows, adds nothing twice", async () => {
    await rows("DELETE FROM page_permissions WHERE role = 'demand-planner' AND page_slug IN ('/planning/drr-aging', '/masters/pep-skus')");
    await rows("UPDATE page_permissions SET access_level = 'none' WHERE role = 'demand-planner' AND page_slug = '/planning/inventory'");
    await run();
    await run();
    const level = async (slug: string) => (await rows<{ access_level: string }>("SELECT access_level FROM page_permissions WHERE role = 'demand-planner' AND page_slug = ?", [slug])).map((r) => r.access_level);
    expect(await level('/planning/drr-aging')).toEqual(['editor']);
    expect(await level('/masters/pep-skus')).toEqual(['viewer']);
    expect(await level('/planning/inventory')).toEqual(['none']);
  });

  it("copies a person's own section level only where neither they nor their roles have a row for the page", async () => {
    const plain = await loginAs(null);
    const exec = await loginAs('operations-executive');
    await insert('user_page_permissions', { user_id: plain.userId, page_slug: '/planning', access_level: 'viewer' });
    await insert('user_page_permissions', { user_id: exec.userId, page_slug: '/operations', access_level: 'editor' });
    await run();
    await run();
    const own = async (userId: number, slug: string) => (await rows<{ access_level: string }>('SELECT access_level FROM user_page_permissions WHERE user_id = ? AND page_slug = ?', [userId, slug])).map((r) => r.access_level);
    expect(await own(plain.userId, '/planning/inventory')).toEqual(['viewer']);
    // the role has its own row for every Operations page: the role decided before, so nothing is copied
    expect(await own(exec.userId, '/operations/po-review')).toEqual([]);
  });
});
