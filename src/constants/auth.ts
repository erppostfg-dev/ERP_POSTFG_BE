import { ACCESS_LEVEL, AccessLevel } from './db';

/*
 * Login and page access (2026-10-09), the same model as prefg (ERP-Prefg-Tool lib/roles.ts, lib/pages.ts,
 * lib/permissions.ts): a role's only power is its page grants; nothing in the code branches on a role name.
 */

/** Roles for now (user: only developer and admin; more later as data). Keys are what user_roles.role stores. */
export const ROLES = {
  DEVELOPER: 'developer',
  ADMIN: 'admin',
} as const;
export type RoleKey = (typeof ROLES)[keyof typeof ROLES];

export const ROLE_LABELS: Record<RoleKey, string> = {
  [ROLES.DEVELOPER]: 'Developer',
  [ROLES.ADMIN]: 'Admin',
};

export const ROLE_KEYS = Object.values(ROLES) as RoleKey[];

export interface PageEntry {
  /**
   * Stored in page_permissions.page_slug. A page without its own grant for a role = NONE (hidden) for that role
   * (2026-12-02, user: "a new tab: hidden to everyone, only the developer gets it"); it no longer borrows its section's.
   */
  slug: string;
  /** The ONE name of the page: the POST_FG sidebar and Users & Roles > Roles both show it (GET /auth/me pages). */
  label: string;
  section: string;
}

/**
 * Every permission page = one sidebar item (the UI of 2026-10-09), its section the parent, IN SIDEBAR ORDER.
 * The single list of page names (2026-12-02, user: "if I change the names tomorrow I need them in Roles too"): the
 * sidebar takes its names from here (GET /auth/me pages), so a rename is one line here. A NEW page: add one line here
 * (under its section) -> it shows in Users & Roles > Roles by itself, Hidden for every role, Developer always Editor
 * (FULL_ACCESS_ROLES); no migration. A sidebar page missing here is hidden for everyone (and Roles warns developers).
 */
export const PAGES: readonly PageEntry[] = [
  { slug: '/masters', label: 'Masters', section: 'Masters' },
  // Title Case like every other page name (2026-10-16). Channel Master keeps its old slug, so grants stay valid.
  { slug: '/masters/pep-skus', label: 'PEP SKU Master', section: 'Masters' },
  { slug: '/masters/channel-skus', label: 'Channel SKU Master', section: 'Masters' },
  { slug: '/masters/channel-customers', label: 'Channel Master', section: 'Masters' },
  { slug: '/masters/channel-locations', label: 'Channel Location Master', section: 'Masters' },
  { slug: '/masters/warehouses', label: 'Warehouses', section: 'Masters' },
  // its own page since 2026-11-26 (user: "add transfer routes to Roles"); was Warehouses' access. Starts as Masters' level.
  { slug: '/masters/transfer-routes', label: 'Transfer Routes', section: 'Masters' },
  // 2026-12-28 (PM POSTFG-64 item 5): Open PO Working's masters moved here; its settings stay on that page
  { slug: '/masters/po-working', label: 'PO Working Masters', section: 'Masters' },
  { slug: '/operations', label: 'B2B/B2C Operations', section: 'B2B/B2C Operations' },
  // Renamed 2026-12-01 (user): 'PO Overview (PEP IMS)', 'Open PO Working'; slugs unchanged, so every grant stays valid.
  // Sidebar order (2026-10-26): PO Processing & Review first, then PO Overview.
  { slug: '/operations/po-review', label: 'PO Processing & Review', section: 'B2B/B2C Operations' },
  { slug: '/operations/po-overview', label: 'PO Overview (PEP IMS)', section: 'B2B/B2C Operations' },
  { slug: '/operations/po-working', label: 'Open PO Working', section: 'B2B/B2C Operations' },
  // SKUs Short is a tab of Open PO Working since 2026-12-01 (user): no page of its own, it follows PO Working's access.
  // D2C internal transfers (2026-11-03): warehouse-to-warehouse transfers through Uniware (SO -> invoice -> inward PO).
  { slug: '/operations/d2c-transfers', label: 'D2C Internal Transfers', section: 'B2B/B2C Operations' },
  // Channel Pulls (2026-10-30; was 'Amazon Inbound', 2026-10-19): channels pulled by API / robot. Old slug kept (grants).
  { slug: '/operations/amazon-inbound', label: 'Channel Pulls', section: 'B2B/B2C Operations' },
  { slug: '/operations/analytics', label: 'Analytics', section: 'B2B/B2C Operations' },
  { slug: '/planning', label: 'Demand Planning', section: 'Demand Planning' },
  { slug: '/planning/inventory', label: 'Inventory Calculation', section: 'Demand Planning' },
  { slug: '/planning/intransit-stock', label: 'In-transit Stock', section: 'Demand Planning' },
  { slug: '/planning/drr-aging', label: 'DRR & Aging', section: 'Demand Planning' },
  { slug: '/planning/analytics', label: 'Analytics', section: 'Demand Planning' },
  // D2C Repunching (2026-12-17, PM Aadya): Abhiraj's Repunch Console rebuilt inside POST_FG (constants/d2c-repunch.ts).
  // Role d2c-logistics (+ admin / developer); Rapid Repunch also needs CAPABILITY.D2C_REPUNCH_RAPID.
  { slug: '/d2c-repunch', label: 'D2C Repunching', section: 'D2C Repunching' },
  { slug: '/d2c-repunch/analytics', label: 'Analytics', section: 'D2C Repunching' },
  { slug: '/d2c-repunch/explorer', label: 'Explorer & Lookup', section: 'D2C Repunching' },
  { slug: '/d2c-repunch/engine', label: 'D2C Repunch Engine', section: 'D2C Repunching' },
  { slug: '/d2c-repunch/rapid', label: 'Rapid Repunch', section: 'D2C Repunching' },
  { slug: '/d2c-repunch/runs', label: 'Run Monitor', section: 'D2C Repunching' },
  { slug: '/approvals', label: 'Approvals', section: 'General' },
  { slug: '/admin', label: 'Users & Roles', section: 'General' },
  // Bulk Orders portal (2026-11-11, constants/bulk-orders.ts): its OWN frontend, not the POST_FG sidebar. Editor on a
  // type = creates that type's orders, viewer = sees them; Approve = approves (step 2).
  { slug: '/bulk-orders', label: 'Bulk Orders', section: 'Bulk Orders' },
  { slug: '/bulk-orders/marketing', label: 'Marketing orders', section: 'Bulk Orders' },
  // 2026-12-02 (user): Head office orders get their own page + role (were on the Marketing page)
  { slug: '/bulk-orders/head-office', label: 'Head office orders', section: 'Bulk Orders' },
  { slug: '/bulk-orders/institutional', label: 'Institutional orders', section: 'Bulk Orders' },
  { slug: '/bulk-orders/approve', label: 'Approve bulk orders', section: 'Bulk Orders' },
];

/**
 * Pages every signed-in person may use whatever their roles (2026-10-29, user: Feedback "show it to all the people"):
 * always editor, not listed in the Roles tab, no grants. What a person may change INSIDE is the page's own rule.
 */
export const OPEN_PAGES: readonly PageEntry[] = [{ slug: '/feedback', label: 'Feedback', section: 'General' }];

/**
 * Special permissions (2026-10-22): on / off per role in the Roles tab, stored as page_permissions rows (editor = on,
 * none = off) under a key without "/" so it never inherits from a page (a role with PO Review editor does NOT get it).
 * Admin and developer always have every one (USER_ADMIN_ROLES).
 */
export const CAPABILITY = {
  /** In PO Review, change any value of a PO, not only the ones that show an error (user, 2026-10-22). */
  PO_REVIEW_EDIT_ALL: 'po-review:edit-all',
  /** D2C internal transfers (2026-11-03, decision 12): full Uniware resync, incl. closed / cancelled / erroring transfers. */
  D2C_RESYNC: 'd2c-transfers:resync',
  /**
   * Bulk Orders: verify / refuse a proof of payment or mark it not needed (2026-11-13, user: "for now admin and dev; in
   * future we add the role so they can access"): admin / developer always; any other role = switch it on in the Roles
   * tab (no code, no migration). Same rule in the portal and in POST_FG PO Processing & Review > Bulk Orders.
   */
  BULK_PAYMENT_VERIFY: 'bulk-orders:verify-payment',
  /**
   * Bulk Orders: add / change an order's payment details (a payment link, a QR image, bank details) (2026-11-24, user:
   * "we give access to the payment details, we can change this"): admin / developer always, bulk-finance (migration
   * BulkPaymentDetails), any other role = switch it on in the Roles tab.
   */
  BULK_PAYMENT_DETAILS: 'bulk-orders:payment-details',
  /**
   * Open PO Working step 10 (2026-12-07, user): change the rules + masters the engine plans with (channel rules, warehouses
   * capacity, lanes / TAT, rate cities, pincodes, cities, SKU packs, settings incl. override reasons, bulk uploads). An
   * editor of the page keeps final actions, Refresh, stock refresh, virtual stock and SKU remarks. Admin / developer always.
   */
  OPW_RULES: 'po-working:rules',
  /**
   * Open PO Working rollout item 9 (2026-12-17, user: "do the picklist part, create shipment + create picklist"): create
   * shipping packages + a picklist in Uniware for ticked POs (behind OPW_PICKLIST_ENABLED too). Admin / developer always.
   */
  OPW_PICKLIST: 'po-working:picklist',
  /**
   * D2C Repunching (2026-12-17): the Rapid Repunch page (one shared list date for a whole paste, cooldown may be lowered or
   * switched off). Only named people (PM: 2). Admin / developer always. Checked by the API on every Rapid run, not only
   * by hiding the page.
   */
  D2C_REPUNCH_RAPID: 'd2c-repunch:rapid',
  /**
   * PO verification before Uniware (2026-12-22, PM: 'Finance will verify here, then it goes to Uniware'): verify a
   * processed PO (one, many, or from the line items file) and reject it back to In Review with a remark. Role finance
   * has it (migration FinanceRole); admin / developer always; any other role = switch it on in the Roles tab.
   */
  PO_VERIFY: 'po-verify:verify',
} as const;
// v2 piece 5b (2026-11-24): the role bulk-finance has BULK_PAYMENT_VERIFY on (migration BulkFinance): invoices, payment
// links, verify payments, verify customer GSTINs.
export type Capability = (typeof CAPABILITY)[keyof typeof CAPABILITY];
export const CAPABILITIES: readonly { key: Capability; label: string; description: string }[] = [
  {
    key: CAPABILITY.PO_REVIEW_EDIT_ALL,
    label: 'PO Review: edit all fields',
    description: 'Without it, a reviewer can change only the values that show an error.',
  },
  {
    key: CAPABILITY.D2C_RESYNC,
    label: 'D2C transfers: full resync',
    description: 'Re-read every transfer from Uniware, including closed, cancelled and erroring ones.',
  },
  {
    key: CAPABILITY.BULK_PAYMENT_VERIFY,
    label: 'Bulk Orders: verify payments',
    description: 'Verify or refuse a proof of payment, or mark the payment not needed (POST_FG Bulk Orders and the portal).',
  },
  {
    key: CAPABILITY.BULK_PAYMENT_DETAILS,
    label: 'Bulk Orders: add payment details',
    description: 'Add or change the payment link, QR code and bank details the buyer pays with (POST_FG Bulk Orders and the portal).',
  },
  {
    key: CAPABILITY.OPW_RULES,
    label: 'Open PO Working: rules & masters',
    description: 'Change the channel rules, warehouse capacity, lanes / TAT and settings the recommendations are worked out with. Final actions and virtual stock need only Editor on Open PO Working.',
  },  {
    key: CAPABILITY.D2C_REPUNCH_RAPID,
    label: 'D2C Repunching: Rapid repunch',
    description: 'Use Rapid Repunch: one list date for the whole paste, and the cooldown may be lowered or switched off. Everyone else uses the D2C Repunch Engine (a date per order, fixed cooldown).',
  },
  {
    key: CAPABILITY.PO_VERIFY,
    label: 'PO verification: verify / reject',
    description: 'Verify processed POs before their sale order goes to Uniware (one, many, or from the line items file), or reject one back to In Review with a remark. Finance has it.',
  },
  {
    key: CAPABILITY.OPW_PICKLIST,
    label: 'Open PO Working: picklists in Uniware',
    description: 'Create shipping packages and a picklist in Uniware for the POs ticked on Open PO Working (only when the server switch OPW_PICKLIST_ENABLED is on). Preview needs only View.',
  },
];
export const CAPABILITY_SECTION = 'Special permissions';

/** Page keys the API guards name (so routes never type a slug). */
export const PAGE = {
  MASTERS: '/masters',
  PEP_SKUS: '/masters/pep-skus',
  CHANNEL_SKUS: '/masters/channel-skus',
  CHANNEL_CUSTOMERS: '/masters/channel-customers',
  CHANNEL_LOCATIONS: '/masters/channel-locations',
  WAREHOUSES: '/masters/warehouses',
  TRANSFER_ROUTES: '/masters/transfer-routes',
  OPERATIONS: '/operations',
  PO_OVERVIEW: '/operations/po-overview',
  PO_REVIEW: '/operations/po-review',
  AMAZON_INBOUND: '/operations/amazon-inbound',
  D2C_TRANSFERS: '/operations/d2c-transfers',
  PO_WORKING: '/operations/po-working',
  PO_WORKING_MASTERS: '/masters/po-working',
  OPS_ANALYTICS: '/operations/analytics',
  PLANNING: '/planning',
  INVENTORY: '/planning/inventory',
  INTRANSIT_STOCK: '/planning/intransit-stock',
  APPROVALS: '/approvals',
  ADMIN: '/admin',
  FEEDBACK: '/feedback',
  BULK_ORDERS: '/bulk-orders',
  D2C_REPUNCH: '/d2c-repunch',
  D2C_REPUNCH_ANALYTICS: '/d2c-repunch/analytics',
  D2C_REPUNCH_EXPLORER: '/d2c-repunch/explorer',
  D2C_REPUNCH_ENGINE: '/d2c-repunch/engine',
  D2C_REPUNCH_RAPID: '/d2c-repunch/rapid',
  D2C_REPUNCH_RUNS: '/d2c-repunch/runs',
} as const;

/** Grants the seed writes: both roles editor on every page (2026-12-02: each page its own row, nothing inherits). */
export const DEFAULT_ROLE_GRANTS: Record<RoleKey, { pageSlug: string; access: AccessLevel }[]> = {
  // Every page of its own (2026-12-02): a page never borrows its section's grant any more.
  [ROLES.DEVELOPER]: PAGES.map((p) => ({ pageSlug: p.slug, access: ACCESS_LEVEL.EDITOR })),
  [ROLES.ADMIN]: PAGES.map((p) => ({ pageSlug: p.slug, access: ACCESS_LEVEL.EDITOR })),
};

/** Login settings that are not secrets. */
export const AUTH = {
  /** The session cookie (httpOnly) and the short-lived cookie holding the OAuth state during sign-in. */
  SESSION_COOKIE: 'postfg_session',
  STATE_COOKIE: 'postfg_oauth_state',
  STATE_COOKIE_MINUTES: 10,
  /** Which frontend started the sign-in (2026-11-11): ?app=bulk -> back to the Bulk Orders portal, else POST_FG. */
  APP_COOKIE: 'postfg_oauth_app',
  APP_BULK: 'bulk',
  /** sessions.token: what issued the session (prefg writes the same). */
  SESSION_ISSUER: 'google-oauth-jwt',
  JWT_ISSUER: 'post-fg',
  /** Google scopes for sign-in only. */
  GOOGLE_SCOPES: ['openid', 'email', 'profile'],
} as const;
