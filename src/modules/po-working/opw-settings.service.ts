import { AppDataSource } from '../../config/data-source';
import {
  ERROR_CODES, errorMessage, OPW_DEFAULT_SETTINGS, OPW_LIMITS, OPW_LOG_ACTION, OPW_LOG_SOURCE, OPW_MASTER, OPW_REASONS, OPW_SETTING_RANGE, OPW_SETTINGS_KEY,
  OPW_TEXT_SETTINGS, OPW_TIE_OPTIONS, OPW_TIME_RE, OpwSettings, TABLES,
} from '../../constants';
import { appError } from '../../utils/AppError';
import { jsonOf } from '../d2c-transfers/settings';
import { historyOf, OpwActor, OpwHistoryItem, writeLog } from './opw-masters.service';

/*
 * Open PO Working settings (2026-12-02, step 1): one app_state value (OPW_SETTINGS_KEY); a missing key = its default
 * (OPW_DEFAULT_SETTINGS), so nothing has to be seeded. Every change is logged in opw_change_logs (master 'settings').
 */

const LABELS: Record<keyof OpwSettings, string> = {
  b2bMinShelfMonths: 'B2B minimum shelf life (months)', b2cReplenishDays: 'B2C replenish days (other B2C channels)', replenishDaysMwhToCwh: 'Replenish days: mother -> child warehouse',
  replenishDaysMarketplace: 'Replenish days: Amazon / Myntra / Flipkart', recallCostPerUnit: 'Recall cost per unit (Rs)',
  holdMinSavePct: 'Hold only if it saves at least (% of the PO value)', holdMinSaveValue: 'Hold only if it saves at least (Rs), the larger of the two',
  deliveryTargetDays: 'Delivery target: days from the PO date, for channels with no days of their own (0 = no target)',
  transferDays: 'Transfer days between warehouses', ftlMinKg: 'FTL minimum (kg)', dailyRunTime: 'Daily run time (IST)',
  tieOrderB2b: 'Same loss: order for B2B POs', tieOrderB2c: 'Same loss: order for B2C / D2C POs',
  overrideReasons: 'Override reasons (final action not the recommended one)',
};
const KEYS = Object.keys(OPW_DEFAULT_SETTINGS) as (keyof OpwSettings)[];
type TextKey = (typeof OPW_TEXT_SETTINGS)[number];
const isText = (k: string): k is TextKey => (OPW_TEXT_SETTINGS as readonly string[]).includes(k);

/** A tie order (step 6): every option of OPW_TIE_OPTIONS exactly once, comma-separated; null = not valid. */
export const tieOrderOf = (raw: unknown): string[] | null => {
  if (typeof raw !== 'string') return null;
  const list = raw.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const all = OPW_TIE_OPTIONS as readonly string[];
  return list.length === all.length && new Set(list).size === all.length && list.every((x) => all.includes(x)) ? list : null;
};
/** Override reasons (step 7): ';' or new-line separated, 1-15, each 1-60 characters, no repeats; null = not valid. */
export const reasonsOf = (raw: unknown): string[] | null => {
  if (typeof raw !== 'string') return null;
  const list = raw.split(/[;\n]/).map((x) => x.trim()).filter(Boolean);
  const lower = new Set(list.map((x) => x.toLowerCase()));
  return list.length >= OPW_REASONS.MIN && list.length <= OPW_REASONS.MAX && lower.size === list.length && list.every((x) => x.length <= OPW_REASONS.LEN) ? list : null;
};
/** A text setting cleaned, or null when not valid. */
const textValue = (k: TextKey, raw: unknown): string | null => {
  if (k === 'dailyRunTime') return typeof raw === 'string' && OPW_TIME_RE.test(raw.trim()) ? raw.trim() : null;
  if (k === 'overrideReasons') return reasonsOf(raw)?.join(OPW_REASONS.SEP) ?? null;
  return tieOrderOf(raw)?.join(',') ?? null;
};
const TEXT_RULE: Record<TextKey, string> = {
  dailyRunTime: 'a time as HH:MM (24 h)',
  tieOrderB2b: `each of ${OPW_TIE_OPTIONS.join(', ')} once, comma-separated`,
  tieOrderB2c: `each of ${OPW_TIE_OPTIONS.join(', ')} once, comma-separated`,
  overrideReasons: `${OPW_REASONS.MIN} to ${OPW_REASONS.MAX} different reasons, each up to ${OPW_REASONS.LEN} characters, separated by ; or a new line`,
};

export const readOpwSettings = async (): Promise<OpwSettings> => {
  const [row] = await AppDataSource.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [OPW_SETTINGS_KEY]);
  const stored = jsonOf<Partial<OpwSettings>>(row?.value, {});
  const out = { ...OPW_DEFAULT_SETTINGS } as OpwSettings;
  for (const k of KEYS) {
    const v = stored[k];
    if (isText(k)) { const t = textValue(k, v); if (t !== null) out[k] = t; continue; }
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
};

/** GET /po-working/settings -> { settings, labels, ranges }. */
export const getOpwSettings = async () => ({ settings: await readOpwSettings(), labels: LABELS, ranges: OPW_SETTING_RANGE });

/** PUT /po-working/settings { changes: { key: value }, remark? } -> { settings, changed }. Every problem at once (400). */
export const saveOpwSettings = async (body: unknown, by: OpwActor): Promise<{ settings: OpwSettings; changed: string[] }> => {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const changes = (b.changes && typeof b.changes === 'object' && !Array.isArray(b.changes) ? b.changes : {}) as Record<string, unknown>;
  const problems: { field: string; code: string; message: string }[] = [];
  const bad = (field: string, code: keyof typeof ERROR_CODES, ...args: unknown[]) =>
    problems.push({ field, code, message: (errorMessage as (c: string, ...a: unknown[]) => string)(ERROR_CODES[code], ...args) });
  const next: Partial<OpwSettings> = {};
  for (const [k, raw] of Object.entries(changes)) {
    if (!(KEYS as string[]).includes(k)) { bad(k, 'FIELD_NOT_ONE_OF', 'setting', KEYS.join(', ')); continue; }
    if (isText(k)) {
      const t = textValue(k, raw);
      if (t !== null) next[k] = t;
      else bad(k, 'FIELD_BAD_FORMAT', LABELS[k], TEXT_RULE[k]);
      continue;
    }
    const key = k as Exclude<keyof OpwSettings, TextKey>;
    const r = OPW_SETTING_RANGE[key];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN;
    if (!Number.isFinite(n) || n < r.min || n > r.max || (r.int && !Number.isInteger(n))) {
      bad(k, r.int ? 'FIELD_NOT_INT_RANGE' : 'FIELD_OUT_OF_RANGE', LABELS[key], r.min, r.max);
      continue;
    }
    next[key] = n;
  }
  if (!Object.keys(changes).length) bad('changes', 'FIELD_REQUIRED', 'changes');
  const remark = typeof b.remark === 'string' && b.remark.trim() ? b.remark.trim() : null;
  if (remark && remark.length > OPW_LIMITS.REMARK_MAX) bad('remark', 'FIELD_TOO_LONG', 'remark', OPW_LIMITS.REMARK_MAX);
  if (problems.length) throw appError(ERROR_CODES.VALIDATION_FAILED).withDetails(problems);

  return AppDataSource.transaction(async (m) => {
    // the row locked so two saves at once cannot lose one another's change
    const [row] = await m.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ? FOR UPDATE`, [OPW_SETTINGS_KEY]);
    const stored = jsonOf<Partial<OpwSettings>>(row?.value, {});
    const before = { ...OPW_DEFAULT_SETTINGS, ...stored } as OpwSettings;
    const changed = (Object.keys(next) as (keyof OpwSettings)[]).filter((k) => String(next[k]) !== String(before[k]));
    if (!changed.length) return { settings: await readOpwSettings(), changed: [] };
    const value = JSON.stringify({ ...stored, ...next });
    await m.query(`INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = NOW()`,
      [OPW_SETTINGS_KEY, value]);
    await writeLog(m, changed.map((k) => ({
      master: OPW_MASTER.SETTINGS, recordId: null, rowKey: 'Open PO Working settings', action: OPW_LOG_ACTION.UPDATED, field: LABELS[k], oldValue: before[k], newValue: next[k],
    })), by, OPW_LOG_SOURCE.SCREEN, remark);
    return { settings: { ...before, ...next }, changed };
  });
};

/** GET /po-working/settings/history. */
export const settingsHistory = (): Promise<OpwHistoryItem[]> => historyOf(OPW_MASTER.SETTINGS, null);
