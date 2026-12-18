import { REPUNCH_REFUND_BLOCKING, REPUNCH_REFUND_BRAND_PREFIXES } from '../../constants/d2c-repunch';

/*
 * Refund guard rules (2026-12-17, port of Abhiraj's refund_check.py): an order already refunded is never repunched (the
 * customer has the money back; shipping again gives the goods away). Source: PEP_CLS.refund_all_brands, copied into
 * our DB. Its platform_order_number carries a brand prefix that display codes only sometimes do, and which way differs
 * by brand (Fien matches BOTH), so every refund is indexed under every form of its key. refunded_at is free text in at
 * least 3 formats: shown, never parsed.
 */

/** Every display-code form one refund key could match: 'MCaff7856648' -> MCaff7856648, 7856648. */
export const refundKeyForms = (platformOrderNumber: string | null | undefined): Set<string> => {
  const k = (platformOrderNumber ?? '').trim();
  const out = new Set<string>();
  if (!k) return out;
  out.add(k);
  for (const p of REPUNCH_REFUND_BRAND_PREFIXES) if (k.startsWith(p) && k.length > p.length) out.add(k.slice(p.length));
  return out;
};

/** The reverse: the refund keys a display code could be stored under (for a live lookup). */
export const refundLookupForms = (displayOrderCode: string | null | undefined): string[] => {
  const d = (displayOrderCode ?? '').trim();
  if (!d) return [];
  return [d, ...REPUNCH_REFUND_BRAND_PREFIXES.filter((p) => !d.startsWith(p)).map((p) => p + d)];
};

/** Completed and Initiated block a repunch; Failed / Rejected / nothing do not. */
export const refundBlocks = (status: string | null | undefined): boolean => REPUNCH_REFUND_BLOCKING.includes((status ?? '').trim().toLowerCase());

export interface RefundRow { status?: string | null; amount?: number | string | null; refund_type?: string | null; refunded_at?: string | null; is_chargeback?: string | null }

/** One line an operator can act on: "refund completed Rs 628 full on 06-08-2026 11:04 CHARGEBACK". */
export const describeRefund = (row: RefundRow | null | undefined): string => {
  if (!row) return '';
  const bits = [`refund ${(row.status ?? '?').trim().toLowerCase()}`];
  if (row.amount) bits.push(`Rs ${String(row.amount)}`);
  if (row.refund_type) bits.push(String(row.refund_type).toLowerCase());
  if (row.refunded_at) bits.push(`on ${row.refunded_at}`);
  if (String(row.is_chargeback ?? '').toUpperCase() === 'TRUE') bits.push('CHARGEBACK');
  return bits.join(' ');
};
