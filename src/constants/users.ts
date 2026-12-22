import { ROLES, RoleKey } from './auth';
import { ACCESS_LEVEL, AccessLevel } from './db';

/*
 * Users & Roles admin (2026-10-15, user): admins / developers add people, give them a role (the role decides which
 * routes they may open, view or edit), a PO Overview team and facilities, and the person gets a welcome email.
 * Roles are rows of the `roles` table; their page grants are page_permissions rows.
 * FIXED LIST (user, 2026-10-16: "only a list of roles I can add; in future I can add if wanted"): roles come from
 * ROLE_CATALOG below, loaded by migrations. Nobody creates or renames a role on the screen; admins may change a
 * non-built-in role's page access (option b). A new role = a new ROLE_CATALOG entry + a migration that inserts it.
 */

/** Only these roles may add / change users and roles (user: "admin and dev can add the users"). */
export const USER_ADMIN_ROLES: readonly RoleKey[] = [ROLES.ADMIN, ROLES.DEVELOPER];

/**
 * Roles with Editor on EVERY page, new ones included, whatever their rows say (2026-12-02, user: "a new tab: hidden
 * to everyone, only the developer gets the access"). Their page access cannot be changed in the Roles tab (locked).
 * Admin is NOT here: it keeps its saved rows and a new page starts Hidden for it too; an admin / developer gives it.
 */
export const FULL_ACCESS_ROLES: readonly RoleKey[] = [ROLES.DEVELOPER];

/** Built-in roles (never deleted / renamed). Only FULL_ACCESS_ROLES are locked in the Roles tab since 2026-12-02. */
export const SYSTEM_ROLES: readonly RoleKey[] = [ROLES.DEVELOPER, ROLES.ADMIN];

/** Pages a custom role can NOT be given from the screen (managing users stays with admin / developer). */
export const ROLE_EXCLUDED_PAGES: readonly string[] = ['/admin'];

export const USER_NAME_MAX = 100;

/** Light / dark mode per person (2026-11-26, users.theme; NULL = light, what everyone had). */
export const UI_THEMES = ['light', 'dark'] as const;
export type UiTheme = (typeof UI_THEMES)[number];

const V = ACCESS_LEVEL.VIEWER;
const E = ACCESS_LEVEL.EDITOR;
const MASTERS = ['/masters', '/masters/pep-skus', '/masters/channel-skus', '/masters/channel-customers', '/masters/channel-locations', '/masters/warehouses', '/masters/transfer-routes'];
const OPERATIONS = ['/operations', '/operations/po-overview', '/operations/po-review', '/operations/po-working', '/operations/analytics', '/operations/d2c-transfers'];
const PLANNING = ['/planning', '/planning/inventory', '/planning/drr-aging', '/planning/analytics'];
/** D2C Repunching pages (2026-12-17): the whole section, incl. Rapid (a Rapid run also needs CAPABILITY.D2C_REPUNCH_RAPID). */
export const D2C_REPUNCH_PAGES = ['/d2c-repunch', '/d2c-repunch/analytics', '/d2c-repunch/explorer', '/d2c-repunch/engine', '/d2c-repunch/rapid', '/d2c-repunch/runs'];
const WAREHOUSE_ROLE_KEYS = ['warehouse-executive', 'warehouse-manager'] as const;
const WAREHOUSE_ROLE_LABEL: Record<(typeof WAREHOUSE_ROLE_KEYS)[number], string> = { 'warehouse-executive': 'Warehouse Executive', 'warehouse-manager': 'Warehouse Manager' };
const all = (pages: string[], level: AccessLevel) => Object.fromEntries(pages.map((p) => [p, level]));

export interface RoleDef {
  key: string;
  label: string;
  description: string;
  /** Built-in: full access everywhere (DEFAULT_ROLE_GRANTS), not editable on the screen. */
  isSystem: boolean;
  /** Starting page access (pages not listed = hidden). Admins may change it later on the Roles tab. */
  grants: Record<string, AccessLevel>;
}

/** The roles people can be given (user, 2026-10-16). Pages not listed are hidden for that role. */
export const ROLE_CATALOG: readonly RoleDef[] = [
  { key: ROLES.ADMIN, label: 'Admin', description: 'Full access, incl. Users & Roles and approving PO reviews', isSystem: true, grants: {} },
  { key: ROLES.DEVELOPER, label: 'Developer', description: 'Full access, incl. Users & Roles and approving PO reviews', isSystem: true, grants: {} },
  {
    key: 'operations-manager', label: 'Operations Manager', description: 'Edits all of Operations; sees Masters, Planning and Approvals', isSystem: false,
    grants: { ...all(OPERATIONS, E), ...all(MASTERS, V), ...all(PLANNING, V), '/approvals': V },
  },
  {
    key: 'operations-executive', label: 'Operations Executive', description: 'Works on PO Overview, PO Review and PO Working; sees Masters', isSystem: false,
    grants: {
      '/operations': V, '/operations/po-overview': E, '/operations/po-review': E, '/operations/po-working': E,
      '/operations/analytics': V, '/operations/d2c-transfers': E, ...all(MASTERS, V),
    },
  },
  {
    key: 'demand-planner', label: 'Demand Planner', description: 'Edits Demand Planning; sees Operations and Masters', isSystem: false,
    grants: { ...all(PLANNING, E), ...all(OPERATIONS, V), ...all(MASTERS, V) },
  },
  {
    key: 'viewer', label: 'Viewer', description: 'Sees every page except Users & Roles; changes nothing', isSystem: false,
    grants: { ...all(MASTERS, V), ...all(OPERATIONS, V), ...all(PLANNING, V), '/approvals': V },
  },
  // Warehouse people (2026-12-01, user): only PO Overview (PEP IMS), EDIT (user, same day: "they can edit also"; which
  // columns / POs = the person's Team + facilities, as for everyone); both roles the same today (they
  // may differ later). Every other Operations page is set to none explicitly, so the open /operations section gives
  // them nothing else. Admins can change it on the Roles tab (e.g. Open PO Working later). Migrations WarehouseRoles +
  // WarehouseRolesEdit.
  ...WAREHOUSE_ROLE_KEYS.map((key): RoleDef => ({
    key, label: WAREHOUSE_ROLE_LABEL[key], description: 'Edits PO Overview (PEP IMS) only (columns / POs by Team + warehouses)', isSystem: false,
    grants: { ...all(OPERATIONS, ACCESS_LEVEL.NONE), '/operations/amazon-inbound': ACCESS_LEVEL.NONE, '/operations': V, '/operations/po-overview': E },
  })),
  // Bulk Orders portal (2026-11-11, constants/bulk-orders.ts): each opens ONLY the portal (no POST_FG page); independent
  // of each other (user: "they all are independent"). Migration BulkOrders inserts them.
  {
    key: 'bulk-marketing', label: 'Bulk Orders: Marketing', description: 'Creates and sees Marketing bulk orders in the Bulk Orders portal only', isSystem: false,
    grants: { '/bulk-orders/marketing': E },
  },
  // 2026-12-02 (user): Head office orders on their own (migration BulkHeadOfficePage)
  {
    key: 'bulk-head-office', label: 'Bulk Orders: Head Office', description: 'Creates and sees Head office bulk orders in the Bulk Orders portal only', isSystem: false,
    grants: { '/bulk-orders/head-office': E },
  },
  {
    key: 'bulk-institutional', label: 'Bulk Orders: Institutional', description: 'Creates and sees Institutional bulk orders in the Bulk Orders portal only', isSystem: false,
    grants: { '/bulk-orders/institutional': E },
  },
  {
    key: 'bulk-approver', label: 'Bulk Orders: Approver', description: 'Sees every bulk order and approves or rejects them in the Bulk Orders portal only', isSystem: false,
    grants: { '/bulk-orders/approve': E, '/bulk-orders/marketing': V, '/bulk-orders/head-office': V, '/bulk-orders/institutional': V },
  },
  // v2 piece 5b (2026-11-24, migration BulkFinance): + the special permission bulk-orders:verify-payment
  {
    key: 'bulk-finance', label: 'Bulk Orders: Finance', description: 'Uploads invoices and payment links, verifies payments and customer GSTINs in the Bulk Orders portal only', isSystem: false,
    grants: { '/bulk-orders/institutional': V, 'bulk-orders:verify-payment': E },
  },
  // D2C Repunching (2026-12-17, user: "a role to access that one and they only access it; admin and developers always"):
  // only the D2C Repunching section (migration D2cRepunchAccess). Special permissions are per ROLE, and Rapid is for a
  // few named people (PM: 2), so Rapid is its own role: the same pages + the Rapid page + CAPABILITY.D2C_REPUNCH_RAPID.
  {
    key: 'd2c-logistics', label: 'D2C Logistics', description: 'Uses D2C Repunching only: analytics, lookup, repunch engine, run monitor', isSystem: false,
    grants: { ...all(D2C_REPUNCH_PAGES, E), '/d2c-repunch/rapid': ACCESS_LEVEL.NONE },
  },
  {
    key: 'd2c-logistics-rapid', label: 'D2C Logistics: Rapid', description: 'D2C Logistics + Rapid Repunch (one list date for a whole paste, cooldown can be switched off)', isSystem: false,
    grants: { ...all(D2C_REPUNCH_PAGES, E), 'd2c-repunch:rapid': E },
  },
  // Finance (2026-12-22, PM: process change): verifies POs before Uniware (MRP, margin, GST; was done in Uniware) and
  // gives the final approval of margin changes (MARGIN_APPROVAL.L2_ROLES). Sees PO Processing & Review, Approvals and the
  // SKU masters; changes nothing else (migration FinanceRole).
  {
    key: 'finance', label: 'Finance', description: 'Verifies processed POs before they go to Uniware (MRP, margin, GST) and gives the final approval of margin changes', isSystem: false,
    grants: { '/operations': V, '/operations/po-review': V, '/approvals': V, '/masters': V, '/masters/pep-skus': V, '/masters/channel-skus': V, 'po-verify:verify': E },
  },
];

/**
 * Roles that open ONLY the Bulk Orders portal (2026-11-24, gap B): a person whose roles are all of these is a portal-only
 * person: the welcome email links to the portal (BULK_PORTAL_URL) and a sign-in started on POST_FG lands on the portal.
 */
export const BULK_ONLY_ROLES: readonly string[] = ['bulk-marketing', 'bulk-head-office', 'bulk-institutional', 'bulk-approver', 'bulk-finance'];
export const isBulkOnly = (roles: readonly string[]): boolean => roles.length > 0 && roles.every((r) => BULK_ONLY_ROLES.includes(r));

/** users.id / roles.key in a URL. */
export const USER_ID_PATTERN = /^\d{1,10}$/;

/** Welcome email: tries in this process after a person is added (then the Resend button). */
export const WELCOME_EMAIL = {
  /** Waits before the 2nd and 3rd try (ms). */
  RETRY_DELAYS_MS: [30_000, 120_000],
  ERROR_MAX: 500,
  SUBJECT: 'You have been added to POST FG',
} as const;

/** Request body field names (also the `field` of a VALIDATION_FAILED detail). */
export const USER_BODY = {
  EMAIL: 'email',
  NAME: 'name',
  ROLES: 'roles',
  TEAM: 'team',
  FACILITIES: 'facilities',
  STATUS: 'status',
  SEND_EMAIL: 'sendEmail',
  LABEL: 'label',
  DESCRIPTION: 'description',
  GRANTS: 'grants',
} as const;
