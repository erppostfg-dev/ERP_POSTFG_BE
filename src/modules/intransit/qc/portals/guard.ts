import { env, PROD_DATABASE } from '../../../../config/env';

/*
 * The B2B portal robots run ONLY on the live server (user 2026-12-01, plan R2 section 2). Every rule must hold; the
 * first that does not is said in plain words. A laptop .env with INTRANSIT_TEST=false writes to the live store, and the
 * dev server runs as production, so neither the write scope nor NODE_ENV is enough: the prod database and a pinned host
 * name are required too. Checked by the main process before any job and again by the worker before a browser opens.
 */

export interface GuardInputs {
  laptopMode: boolean;
  nodeEnv: string;
  test: boolean;
  dbName: string;
  enabled: boolean;
  /** INTRANSIT_HOST_ID as written ('' = not set). */
  hostId: string;
  /** QC_ROBOTS_HOST. */
  robotsHost: string;
  /** null = not checked (the worker has no storage / database). */
  storage: boolean | null;
  db: boolean | null;
}

/** Why the robots may not run here, or null when they may. */
export const guardReason = (g: GuardInputs): string | null => {
  if (g.laptopMode) return 'this is a laptop (LAPTOP_MODE)';
  if (g.nodeEnv !== 'production') return `this is not a production server (NODE_ENV=${g.nodeEnv || 'unset'})`;
  if (g.test) return 'this server writes the test reports (INTRANSIT_TEST)';
  if (g.dbName.trim() !== PROD_DATABASE) return `this is not the live database (${g.dbName.trim() || 'unset'})`;
  if (!g.enabled) return 'QC_ROBOTS_ENABLED is not true';
  if (!g.hostId) return 'INTRANSIT_HOST_ID is not set';
  if (g.hostId !== g.robotsHost) return 'this server is not QC_ROBOTS_HOST';
  if (g.storage === false) return 'S3 storage is off';
  if (g.db === false) return 'the database is not connected';
  return null;
};

/** This process's inputs; the main process adds storage and database (the worker has neither). */
export const guardInputs = (parent?: { storage: boolean; db: boolean }): GuardInputs => ({
  laptopMode: env.laptopMode,
  nodeEnv: env.nodeEnv,
  test: env.intransit.test,
  dbName: env.db.name,
  enabled: env.intransit.qcRobots.enabled,
  hostId: env.intransit.qcRobots.hostIdSet,
  robotsHost: env.intransit.qcRobots.host,
  storage: parent ? parent.storage : null,
  db: parent ? parent.db : null,
});

export const robotsAllowed = (parent?: { storage: boolean; db: boolean }): { ok: boolean; reason: string | null } => {
  const reason = guardReason(guardInputs(parent));
  return { ok: reason === null, reason };
};
