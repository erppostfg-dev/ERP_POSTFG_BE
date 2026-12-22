import { env } from '../../config/env';
import type { SoDetail } from '../po-uniware-sync/sale-order';

/*
 * Uniware TEST MODE (DEV ONLY, branch dev-uniware-test, 2026-12-22; user: "every create that prod has, into the test
 * facility only, so we can test that every unit reaches Uniware"). On when dev SSM has UNIWARE_TEST_FACILITY +
 * UNIWARE_TEST_CHANNEL (prod never has them). A create then goes to that facility + channel under code TEST-<code>-<n>
 * (Uniware codes are unique; n = our queue row, so the same PO can be tested again), the PO itself is never marked or
 * changed, and the order is read back: units per SKU, ours vs Uniware's, in a bell notice + the log.
 */

export const TEST_PREFIX = 'TEST-';

export const testCodeOf = (code: string, rowId: string | number): string => `${TEST_PREFIX}${code}-${rowId}`;

/** The create request moved to the test facility / channel (and the test customer, when set). */
export const toTestPayload = (payload: Record<string, unknown>, testCode: string): Record<string, unknown> => {
  const so = payload.saleOrder as Record<string, unknown>;
  const items = ((so.saleOrderItems as Record<string, unknown>[] | undefined) ?? []).map((i) => ({ ...i, facilityCode: env.uniwareTest.facility }));
  return {
    ...payload,
    saleOrder: {
      ...so, code: testCode, displayOrderCode: testCode, channel: env.uniwareTest.channel,
      ...(env.uniwareTest.customerCode && so.customerCode ? { customerCode: env.uniwareTest.customerCode } : {}),
      saleOrderItems: items,
    },
  };
};

/** Units per SKU in the request we sent (quantity counts, one row per unit counts 1 each). */
export const sentUnits = (payload: Record<string, unknown>): Map<string, number> => {
  const out = new Map<string, number>();
  for (const i of ((payload.saleOrder as { saleOrderItems?: Record<string, unknown>[] }).saleOrderItems ?? [])) {
    const sku = String(i.itemSku);
    out.set(sku, (out.get(sku) ?? 0) + Number(i.quantity ?? 1));
  }
  return out;
};

/** Units per SKU as Uniware holds them: its totalQuantity per item, or 1 per item row when it gives no count. */
export const uniwareUnits = (so: SoDetail): Map<string, number> => {
  const out = new Map<string, number>();
  for (const i of so.items) out.set(i.itemSku, (out.get(i.itemSku) ?? 0) + (i.counted ? i.total : 1));
  return out;
};

export interface TestReport { ok: boolean; text: string }

/** "TEST-erp_x-12 in TEST_FACILITY (SKU + qty): 39 of 39 units OK" or the SKUs that differ. */
export const testReport = (testCode: string, shape: string, sent: Map<string, number>, got: Map<string, number> | null): TestReport => {
  const ours = [...sent.values()].reduce((a, b) => a + b, 0);
  const head = `TEST ${testCode} in ${env.uniwareTest.facility} (${shape})`;
  if (!got) return { ok: false, text: `${head}: created, but Uniware's answer could not be read back` };
  const theirs = [...got.values()].reduce((a, b) => a + b, 0);
  const diff = [...new Set([...sent.keys(), ...got.keys()])]
    .filter((sku) => (sent.get(sku) ?? 0) !== (got.get(sku) ?? 0))
    .map((sku) => `${sku} ${got.get(sku) ?? 0}/${sent.get(sku) ?? 0}`);
  return diff.length
    ? { ok: false, text: `${head}: Uniware has ${theirs} of ${ours} units. Short: ${diff.join(', ')}` }
    : { ok: true, text: `${head}: Uniware has ${theirs} of ${ours} units: all OK` };
};
