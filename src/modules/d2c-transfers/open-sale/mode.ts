import { env } from '../../../config/env';
import { OPEN_SALE_MODE, OpenSaleMode } from '../../../constants/d2c-open-sale';
import { currentLiveMode } from '../auto-mode';

/** Drafts are written only when the shared guard says live (prod DB + D2C_OPEN_SALE_MAIL_LIVE=true); else a dry run. */
export const currentMode = (dryRunAsked = false): { mode: OpenSaleMode; reason: string | null } => {
  const m = currentLiveMode('D2C_OPEN_SALE_MAIL_LIVE', env.d2c.openSaleMail.liveFlag, dryRunAsked);
  return { mode: m.live ? OPEN_SALE_MODE.LIVE : OPEN_SALE_MODE.DRY_RUN, reason: m.reason };
};
