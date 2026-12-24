import { env } from '../../config/env';
import { LOG_SOURCE, SO_SETTINGS } from '../../constants';
import { log } from '../../utils/logger';
import { CreateActor, queueCreates } from '../uniware-create/create.service';
import { getSoSettings } from './so-settings';

/*
 * PRD piece 7 (2026-12-24): once the OLD code of a re-punch is confirmed cancelled in Uniware (or was never there), the
 * NEW code is sent to Create in Uniware by itself, behind Settings > Sale orders 'Create re-punched orders in Uniware
 * automatically' (OFF by default) AND the Create in Uniware switch. The same checks as the Create button apply
 * (verified, not marked uploaded, nothing open): a refused one stays for the team (CSV or the Create button), logged.
 */
export const autoCreateRepunched = async (uploadId: string, newCode: string | null, by: CreateActor): Promise<void> => {
  if (!newCode) return;
  try {
    if (!env.uniwareCreate.enabled || !(await getSoSettings()).autoCreateRepunch) return;
    const r = await queueCreates([uploadId], { id: by.id, email: `${by.email} (${SO_SETTINGS.AUTO_CREATE_BY})` });
    for (const x of r.refused) log.info(LOG_SOURCE.APP, `[so-auto-create] ${newCode} (upload ${uploadId}) not created automatically: ${x.reason}`);
  } catch (err) {
    log.warn(LOG_SOURCE.APP, `[so-auto-create] ${newCode} (upload ${uploadId}): ${err instanceof Error ? err.message : String(err)}`);
  }
};
