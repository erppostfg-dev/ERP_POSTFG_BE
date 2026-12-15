import { env, PROD_DATABASE } from '../../config/env';

/*
 * One guard for everything the D2C tool does BY ITSELF (2026-12-09): the Open Sale mail drafts, the automatic inward
 * PO of same-city transfers, the invoice PDF attach. Live only on the prod database with the job's own flag on, and
 * never in laptop mode, with D2C_ALL_FACILITIES or in test-only mode: the dev EC2 runs with D2C_ALL_FACILITIES=true
 * (Uniware writes open for every facility), so the usual write gate is not enough. Anything else is a dry run that
 * writes nothing but its own record, with the reason. Manual buttons keep their usual gate (so.service.ts).
 */

export interface LiveFacts {
  /** The env flag's name, for the reason text. */
  flagName: string;
  liveFlag: boolean;
  dbName: string;
  laptopMode: boolean;
  allFacilities: boolean;
  testOnly: boolean;
  dryRunAsked: boolean;
}

export interface LiveMode { live: boolean; reason: string | null }

export const liveModeOf = (f: LiveFacts): LiveMode => {
  const db = (f.dbName ?? '').trim();
  const reason = !f.liveFlag ? `${f.flagName} is not true`
    : db !== PROD_DATABASE ? `not the prod database (${db || 'none'})`
    : f.laptopMode ? 'laptop mode'
    : f.allFacilities ? 'D2C_ALL_FACILITIES=true'
    : f.testOnly ? 'D2C test-only mode'
    : f.dryRunAsked ? 'dry run asked'
    : null;
  return { live: reason === null, reason };
};

/** The guard with this server's settings. */
export const currentLiveMode = (flagName: string, liveFlag: boolean, dryRunAsked = false): LiveMode => liveModeOf({
  flagName, liveFlag, dbName: env.db.name, laptopMode: env.laptopMode, allFacilities: env.d2c.allFacilities, testOnly: env.d2c.testOnly, dryRunAsked,
});

/** Is this receiving facility allowed ('*' = all)? The automatic inward PO and the supplier lists step (vendor-items.ts). */
export const facilityAllowed = (code: string | null, allowed: string[]): boolean =>
  !!code && (allowed.includes('*') || allowed.some((a) => a.toLowerCase() === code.toLowerCase()));
