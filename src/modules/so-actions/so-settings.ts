import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { ERROR_CODES, LOG_SOURCE, SO_ACTION, SO_SETTINGS, SoAction, SoSettingKey, SoSettings } from '../../constants';
import { AppState } from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';

/*
 * Sale order cancel / re-punch switches (2026-12-16, user: "enable / disable + approval or not, in Settings"): one app_state
 * row (no migration), for B2B and bulk alike. Off = the button is hidden and the server refuses the request; approval
 * off = COPT / admin / developer act at once (others still ask: Approvals). Nothing missing = the defaults (all on).
 */

type Stored = Partial<Record<SoSettingKey, boolean>> & { updatedBy?: string | null; updatedAt?: string | null; createReason?: string | null; history?: SoSettings['history'] };

export const getSoSettings = async (): Promise<SoSettings> => {
  const row = await AppDataSource.getRepository(AppState).findOneBy({ key: SO_SETTINGS.KEY });
  const v = (row?.value ?? {}) as Stored;
  const out = { ...SO_SETTINGS.DEFAULTS } as Record<SoSettingKey, boolean>;
  for (const k of SO_SETTINGS.FIELDS) if (typeof v[k] === 'boolean') out[k] = v[k];
  return {
    ...out, updatedBy: v.updatedBy ?? null, updatedAt: v.updatedAt ?? null, createReason: out.createEnabled ? null : v.createReason ?? null,
    createOnServer: env.uniwareCreate.enabled, history: (v.history ?? []).slice(0, SO_SETTINGS.HISTORY_MAX),
  };
};

/** PUT: only the switches given change; each change is kept in the row's own short history (who, when, what). */
export const saveSoSettings = async (patch: Partial<Record<SoSettingKey, boolean>>, by: { email: string }, reason: string | null = null): Promise<SoSettings> => {
  const now = await getSoSettings();
  const changes = SO_SETTINGS.FIELDS.filter((k) => typeof patch[k] === 'boolean' && patch[k] !== now[k]).map((k) => ({ field: k, to: patch[k]! }));
  // a new reason while Create in Uniware stays off is kept too
  const newReason = !!reason && !now.createEnabled && patch.createEnabled !== true && reason !== now.createReason;
  if (!changes.length && !newReason) return now;
  const at = new Date().toISOString();
  const next: Stored = {};
  for (const k of SO_SETTINGS.FIELDS) next[k] = changes.find((c) => c.field === k)?.to ?? now[k];
  next.updatedBy = by.email;
  next.updatedAt = at;
  next.createReason = next.createEnabled ? null : reason ?? now.createReason;
  next.history = [...changes.map((c) => ({ ...c, by: by.email, at, ...(c.field === 'createEnabled' && !c.to && reason ? { reason } : {}) })), ...now.history].slice(0, SO_SETTINGS.HISTORY_MAX);
  await AppDataSource.getRepository(AppState).save({ key: SO_SETTINGS.KEY, value: next, updatedAt: new Date() });
  log.info(LOG_SOURCE.APP, `[so-settings] ${by.email}: ${changes.map((c) => `${c.field}=${c.to}`).join(', ')}${reason ? ` (${reason})` : ''}`);
  return getSoSettings();
};

/** May Create in Uniware send now: the server's own lock, then the switch in Settings. */
export const assertCreateOn = async (): Promise<void> => {
  if (!env.uniwareCreate.enabled) throw appError(ERROR_CODES.UNIWARE_CREATE_OFF);
  const s = await getSoSettings();
  if (!s.createEnabled) throw appError(ERROR_CODES.UNIWARE_CREATE_PAUSED, s.createReason);
};

/** Refuses a request whose action is switched off. */
export const assertSoActionOn = (s: SoSettings, action: SoAction): void => {
  if (action === SO_ACTION.REPUNCH ? !s.repunchEnabled : !s.cancelEnabled) throw appError(ERROR_CODES.SO_ACTION_OFF, SO_SETTINGS.LABEL[action]);
};

/** Approval needed for this action (the switch). */
export const soApprovalNeeded = (s: SoSettings, action: SoAction): boolean => (action === SO_ACTION.REPUNCH ? s.repunchApproval : s.cancelApproval);
