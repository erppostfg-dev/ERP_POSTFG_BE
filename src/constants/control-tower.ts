import { D2C_STATE_KEY } from './d2c-transfers';
import { FACILITY_CHECK } from './intransit';
import { PO_UNIWARE_SYNC } from './po-uniware-sync';
import { UNIWARE_OUTSIDE } from './uniware-outside';

/*
 * Control tower (2026-12-07, owner; Release B of the ERP common masters merger, Desktop/ERP_Common_Merger/control-tower):
 * one JSON answer for the separate control tower app, read from what the jobs already store (nothing new is kept):
 * the data sync (PEPIMS + dev copy), the Uniware SKU sync with its last runs, the weekly facility check and the last
 * runs of the Uniware-facing syncs (app_state). Admins + developers, like Admin > Data sync's Uniware SKU sync.
 */
export const CONTROL_TOWER = {
  ROUTE: '/control-tower',
  /** app_state rows read in one query (job name in the answer -> state key). */
  STATE_KEYS: {
    facilityCheck: FACILITY_CHECK.STATE_KEY,
    d2cSync: D2C_STATE_KEY.SYNC,
    poUniwareSync: PO_UNIWARE_SYNC.STATE_KEY,
    uniwareOutside: UNIWARE_OUTSIDE.STATE_KEY,
  },
  /** Codes listed per facility check list (the counts are always exact). */
  FACILITY_CODES_LISTED: 50,
} as const;
