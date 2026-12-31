import type { SoDetail } from '../po-uniware-sync/sale-order';

/*
 * Units check after a create (2026-12-31): a bulk order sent as one line + quantity is read back, so an order where
 * Uniware kept fewer units (as HYP_Marketing did: 1 of 400) is seen at once. Pure.
 */

/** Units Uniware holds: its count per item, or 1 per item when it gives no count; null = it listed no items. */
export const uniwareUnits = (so: SoDetail | null): number | null =>
  so?.items.length ? so.items.reduce((sum, i) => sum + (i.counted ? i.total : 1), 0) : null;

/** "Uniware has 1 of 400 units", or null when every unit is there (or Uniware's answer could not be read). */
export const shortUnits = (sent: number, so: SoDetail | null): string | null => {
  const got = uniwareUnits(so);
  return got !== null && got < sent ? `Uniware has ${got} of ${sent} units` : null;
};
