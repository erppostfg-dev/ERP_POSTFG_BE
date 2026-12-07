import { AppDataSource } from '../../config/data-source';
import { CONTROL_TOWER, TABLES } from '../../constants';
import { dataSyncStatus } from '../pepims-sync/sync-runner';
import { uniwareSkuSyncStatus } from '../uniware-sku-sync/runner';

/*
 * GET /admin/control-tower (2026-12-07, owner; Release B, constants/control-tower.ts): what the control tower app shows
 * about this server's jobs, in one answer. Read only: the data sync and Uniware SKU sync status as Admin > Data sync
 * shows them, plus one app_state query for the weekly facility check and the last runs of the D2C sync, the PO
 * Uniware sync and the Uniware outside check (each job's own record; null = it never ran here).
 */

type Json = Record<string, unknown>;
type JobName = keyof typeof CONTROL_TOWER.STATE_KEYS;

/** app_state.value as an object (mysql2 gives JSON parsed, a string or a Buffer depending on the driver path). */
const objectOf = (v: unknown): Json | null => {
  let x = v;
  if (Buffer.isBuffer(x)) x = x.toString('utf8');
  if (typeof x === 'string') {
    try {
      x = JSON.parse(x) as unknown;
    } catch {
      return null;
    }
  }
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Json) : null;
};
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const codesOf = (v: unknown): string[] =>
  (Array.isArray(v) ? v : []).map((x) => str((x as Json | null)?.code) ?? '').filter(Boolean);

/** The weekly Uniware facility check: when, its error, and the facilities it asks about (codes, counts exact). */
const facilityCheckOf = (v: Json | null, updatedAt: Date | null) => {
  const fresh = codesOf(v?.newFacilities);
  const disabled = codesOf(v?.disabled);
  return {
    checkedAt: str(v?.checkedAt), attemptedAt: str(v?.attemptedAt), error: str(v?.error), updatedAt,
    newFacilities: { count: fresh.length, codes: fresh.slice(0, CONTROL_TOWER.FACILITY_CODES_LISTED) },
    disabled: { count: disabled.length, codes: disabled.slice(0, CONTROL_TOWER.FACILITY_CODES_LISTED) },
    ignored: Array.isArray(v?.ignored) ? v.ignored.length : 0,
  };
};

/** A sync's last run as its record keeps it (the D2C, PO Uniware and Uniware outside records share these fields). */
const lastRunOf = (v: Json | null, updatedAt: Date | null) => (v ? {
  lastStartedAt: str(v.lastStartedAt), lastEndedAt: str(v.lastEndedAt), lastOkAt: str(v.lastOkAt), lastError: str(v.lastError),
  trigger: str(v.trigger), counts: v.counts && typeof v.counts === 'object' ? v.counts : null, updatedAt,
} : null);

export const controlTower = async () => {
  const keys = CONTROL_TOWER.STATE_KEYS;
  const [dataSync, uniwareSkuSync, state] = await Promise.all([
    dataSyncStatus(),
    uniwareSkuSyncStatus(),
    AppDataSource.query<{ state_key: string; value: unknown; updated_at: Date | null }[]>(
      `SELECT state_key, value, updated_at FROM ${TABLES.APP_STATE} WHERE state_key IN (${Object.values(keys).map(() => '?').join(', ')})`,
      Object.values(keys),
    ),
  ]);
  const row = (job: JobName) => state.find((r) => r.state_key === keys[job]);
  const value = (job: JobName) => objectOf(row(job)?.value);
  const at = (job: JobName) => row(job)?.updated_at ?? null;
  return {
    at: new Date().toISOString(),
    database: dataSync.database,
    dataSync,
    uniwareSkuSync,
    facilityCheck: facilityCheckOf(value('facilityCheck'), at('facilityCheck')),
    jobs: {
      d2cSync: lastRunOf(value('d2cSync'), at('d2cSync')),
      poUniwareSync: lastRunOf(value('poUniwareSync'), at('poUniwareSync')),
      uniwareOutside: lastRunOf(value('uniwareOutside'), at('uniwareOutside')),
    },
  };
};
