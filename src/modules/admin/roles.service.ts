import { EntityManager, In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import {
  ACCESS_LEVEL,
  AccessLevel,
  ERROR_CODES,
  IST_OFFSET_MS,
  CAPABILITIES,
  CAPABILITY_SECTION,
  FULL_ACCESS_ROLES,
  PAGES,
  ROLE_EXCLUDED_PAGES,
  TABLES,
  USER_ADMIN_ROLES,
} from '../../constants';
import { ActivityLog, PagePermission, Role } from '../../entities';
import { appError } from '../../utils/AppError';
import { LOG_SOURCE } from '../../constants/logging';
import { log } from '../../utils/logger';
import { forgetAccess } from '../auth/access.service';

/*
 * Roles (2026-10-15, user: "based on the role he can only access a few routes"). A role = a label + page grants
 * (page_permissions): for each route none / viewer / editor. Every editable page gets its own row (so a child page can
 * be hidden even when its section is open). FIXED LIST (2026-10-16): roles come from ROLE_CATALOG via migrations; the
 * screen only changes a role's page access (no create, no rename, no delete). /admin (Users & Roles) cannot be given
 * to another role. 2026-12-02 (user: "a new tab: hidden to everyone, only the developer"): only FULL_ACCESS_ROLES
 * (developer) are locked and shown as Editor everywhere; Admin is editable like any role (else a new page could never
 * reach it); a page with no row for a role = Hidden (access.service rule 3).
 */

export type Grants = Record<string, AccessLevel>;

export interface RoleItem {
  key: string;
  label: string;
  description: string | null;
  isSystem: boolean;
  /** Page access cannot be changed here (FULL_ACCESS_ROLES: Editor on every page, new ones too). */
  locked: boolean;
  /** Every special permission is always on for this role (USER_ADMIN_ROLES), whatever its rows say. */
  capabilitiesAlwaysOn: boolean;
  users: number;
  grants: Grants;
}

/** Pages a custom role can be given, in sidebar order (section first, then its pages). */
export const rolePages = () => [
  ...PAGES.filter((p) => !ROLE_EXCLUDED_PAGES.includes(p.slug)).map((p) => ({
    slug: p.slug,
    label: p.label,
    section: p.section,
    /** A section row ("/operations") vs one of its pages ("/operations/po-overview"). */
    isSection: p.slug.split('/').length === 2,
    isCapability: false,
    description: null as string | null,
  })),
  // Special permissions (2026-10-22): on / off (editor / none), last in the list.
  ...CAPABILITIES.map((c) => ({ slug: c.key as string, label: c.label, section: CAPABILITY_SECTION, isSection: false, isCapability: true, description: c.description as string | null })),
];

const isLocked = (key: string) => (FULL_ACCESS_ROLES as readonly string[]).includes(key);

export const listRoles = async (): Promise<RoleItem[]> => {
  const [roles, grants, counts] = await Promise.all([
    AppDataSource.getRepository(Role).find({ order: { isSystem: 'DESC', label: 'ASC' } }),
    AppDataSource.getRepository(PagePermission).find(),
    AppDataSource.query(`SELECT role, COUNT(*) n FROM ${TABLES.USER_ROLES} GROUP BY role`) as Promise<{ role: string; n: string | number }[]>,
  ]);
  const pages = rolePages();
  return roles.map((r) => {
    const locked = isLocked(r.key);
    const capsOn = (USER_ADMIN_ROLES as readonly string[]).includes(r.key);
    const saved = new Map(grants.filter((g) => g.role === r.key).map((g) => [g.pageSlug, g.accessLevel]));
    return {
      key: r.key,
      label: r.label,
      description: r.description,
      isSystem: r.isSystem,
      locked,
      capabilitiesAlwaysOn: capsOn,
      users: Number(counts.find((c) => c.role === r.key)?.n ?? 0),
      // every page of the list, as access.service decides it: a page without a row = none; a locked role = editor
      grants: Object.fromEntries(pages.map((p) => [p.slug, locked || (p.isCapability && capsOn) ? ACCESS_LEVEL.EDITOR : saved.get(p.slug) ?? ACCESS_LEVEL.NONE])),
    };
  });
};

/** Only known pages, never the excluded ones, only none / viewer / editor. */
const checkGrants = (grants: Grants): Grants => {
  const known = new Set(rolePages().map((p) => p.slug));
  for (const [slug, level] of Object.entries(grants)) {
    if (!known.has(slug)) throw appError(ERROR_CODES.ROLE_PAGE_NOT_ALLOWED, slug);
    // A special permission is on (editor) or off (none), never "viewer".
    if (CAPABILITIES.some((c) => c.key === slug) && level === ACCESS_LEVEL.VIEWER) throw appError(ERROR_CODES.FIELD_NOT_ONE_OF, slug, `${ACCESS_LEVEL.NONE}, ${ACCESS_LEVEL.EDITOR}`);
    if (!(Object.values(ACCESS_LEVEL) as string[]).includes(level)) throw appError(ERROR_CODES.FIELD_NOT_ONE_OF, slug, Object.values(ACCESS_LEVEL).join(', '));
  }
  return grants;
};

/**
 * Writes one row per editable page: the given level, else none. Only the editable pages' rows are replaced: rows the
 * screen never shows (Admin's /admin) are kept (2026-12-02, Admin became editable).
 */
const writeGrants = async (m: EntityManager, role: string, grants: Grants) => {
  const repo = m.getRepository(PagePermission);
  const pages = rolePages();
  await repo.delete({ role, pageSlug: In(pages.map((p) => p.slug)) });
  await repo.insert(pages.map((p) => ({ role, pageSlug: p.slug, accessLevel: grants[p.slug] ?? ACCESS_LEVEL.NONE })));
};

const audit = (m: EntityManager, userId: number, what: string) =>
  m.getRepository(ActivityLog).insert({ userId, method: 'AUDIT', path: what.slice(0, 255), status: 200, durationMs: 0, createdOn: new Date(Date.now() + IST_OFFSET_MS) });

const summary = (g: Grants) => Object.entries(g).filter(([, l]) => l !== ACCESS_LEVEL.NONE).map(([s, l]) => `${s}:${l}`).join(' ') || 'none';

/** Changes a role's page access (the only thing the screen may change about a role). */
export const updateRole = async (key: string, input: { grants: Grants }, by: { id: number; email: string }): Promise<RoleItem> => {
  await AppDataSource.transaction(async (m) => {
    const repo = m.getRepository(Role);
    const role = await repo.findOne({ where: { key }, lock: { mode: 'pessimistic_write' } });
    if (!role) throw appError(ERROR_CODES.ROLE_NOT_FOUND, key);
    if (isLocked(role.key)) throw appError(ERROR_CODES.ROLE_IS_SYSTEM, role.label);
    await writeGrants(m, key, checkGrants(input.grants));
    await audit(m, by.id, `roles: page access of ${key} -> ${summary(input.grants)}`);
  });
  log.info(LOG_SOURCE.APP, `[roles] ${by.email} changed role ${key}`);
  forgetAccess(); // everyone with this role sees the new page access at once (2026-10-27)
  return (await listRoles()).find((r) => r.key === key)!;
};
