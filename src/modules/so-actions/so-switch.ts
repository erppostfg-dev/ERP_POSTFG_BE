import { env } from '../../config/env';
import { ERROR_CODES, LOG_SOURCE, SO_SWITCH } from '../../constants';
import { appError } from '../../utils/AppError';
import { logError } from '../../utils/classify-error';
import { log } from '../../utils/logger';
import { readSaleOrder } from '../po-uniware-sync/sale-order';
import { isThrottled, poUniwareClient, refusalMessages, UniwarePoster } from '../po-uniware-sync/uniware-client';

/*
 * Re-punch v2 step 3 (2026-12-24, Uniware admin: switch facility only while the sale order is CREATED): move a sale order
 * to another warehouse under the same code (saleorder/facility/switch, item level, Facility header = where it is now).
 * Read first (never blind), read back after. The answer:
 *   ok      moved (or found already at the new warehouse: a retry after an unclear answer)
 *   not ok  the switch is off / the order is not CREATED / Uniware refused it -> the caller re-punches as usual
 *   throws  SO_SWITCH_UNSURE when Uniware's answer is unclear (the request stays pending; approve again after a look)
 */

const LOG = '[so-switch]';

export type SwitchOutcome = { ok: true } | { ok: false; why: string };

const text = (err: unknown): string => (refusalMessages(err) ?? [err instanceof Error ? err.message : String(err)]).join(' | ').slice(0, 500);

export const trySwitchFacility = async (code: string, from: string, to: string, api?: UniwarePoster): Promise<SwitchOutcome> => {
  if (!api && !env.uniwareSwitch.enabled) return { ok: false, why: SO_SWITCH.OFF };
  const client = api ?? poUniwareClient();
  let so;
  try {
    so = await readSaleOrder(client, code, from);
    if (!so) {
      // an earlier try may have moved it already
      if (await readSaleOrder(client, code, to)) return { ok: true };
      return { ok: false, why: SO_SWITCH.NOT_FOUND(code, from) };
    }
  } catch (err) {
    throw appError(ERROR_CODES.SO_SWITCH_UNSURE, code, text(err));
  }
  if (so.status !== SO_SWITCH.ORDER_STATUS) return { ok: false, why: SO_SWITCH.NOT_CREATED(so.status) };
  const items = so.items.filter((i) => i.statusCode !== SO_SWITCH.ITEM_CANCELLED).map((i) => i.code).filter(Boolean);
  if (!items.length) return { ok: false, why: SO_SWITCH.NOT_CREATED(so.status) };
  try {
    await client.post(SO_SWITCH.API, { facilityCode: to, saleOrderCode: code, saleOrderItemCodes: items }, from);
  } catch (err) {
    logError(LOG_SOURCE.APP, `${LOG} ${code}: switch ${from} -> ${to} failed`, err);
    // a plain refusal (Uniware said no) = re-punch instead; throttled / no answer = unclear
    if (!isThrottled(err) && refusalMessages(err) !== null) return { ok: false, why: SO_SWITCH.REFUSED(text(err)) };
    throw appError(ERROR_CODES.SO_SWITCH_UNSURE, code, text(err));
  }
  const after = await readSaleOrder(client, code, to).catch(() => null);
  if (!after) throw appError(ERROR_CODES.SO_SWITCH_UNSURE, code, SO_SWITCH.NOT_FOUND(code, to));
  log.info(LOG_SOURCE.APP, `${LOG} ${code}: moved ${from} -> ${to} (${items.length} item(s))`);
  return { ok: true };
};
