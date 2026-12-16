/*
 * Inward PO refusals about the vendor (2026-12-15, pure): the text stored in po_invoices.inward_po_error is refusalOf's
 * text (uniware-transfers.ts): every error item as "message: description", items joined by '; ' (an item whose
 * message equals its description shows it twice). Two kinds matter:
 *   vendor_code  "INVALID_VENDOR_CODE: Vendor [HYP_B2B_MUM2] is not configured for the facility [KOL_WAREHOUSE]"
 *                -> REPORT ONLY (never create a vendor), with a "did you mean" hint from the warehouse's vendor list;
 *   sku_catalog  "ITEM_NOT_CONFIGURED_TO_PURCHASE_FROM_VENDOR: Item not configured to purchase from vendor sku:X"
 *                -> the supplier-list step (vendor-items.ts). One refusal names ONE SKU only.
 */

const VENDOR_RE = /Vendor\s*\[([^\]]+)\]\s*is not configured for the facility\s*\[([^\]]+)\]/gi;
// a SKU never has a colon: the 'X: X' form of an item puts one right after it
const SKU_RE = /not configured to purchase from vendor\b[^;]*?\bsku\s*:\s*\[?([^\s,;:\]]+)/gi;

export interface ParsedRefusals { vendorCodes: { vendor: string; facility: string }[]; skus: string[] }

/** Every vendor-code and SKU refusal in the text (anywhere, any case), duplicates dropped (first spelling kept). */
export const parseRefusals = (text: string | null | undefined): ParsedRefusals => {
  const t = text ?? '';
  const vendorCodes: ParsedRefusals['vendorCodes'] = [];
  const seenV = new Set<string>();
  for (const m of t.matchAll(VENDOR_RE)) {
    const vendor = m[1].trim();
    const facility = m[2].trim();
    const k = `${vendor}|${facility}`.toLowerCase();
    if (!vendor || seenV.has(k)) continue;
    seenV.add(k);
    vendorCodes.push({ vendor, facility });
  }
  const skus: string[] = [];
  const seenS = new Set<string>();
  for (const m of t.matchAll(SKU_RE)) {
    const sku = m[1].trim();
    if (!sku || seenS.has(sku.toLowerCase())) continue;
    seenS.add(sku.toLowerCase());
    skus.push(sku);
  }
  return { vendorCodes, skus };
};

export type RefusalKind = 'vendor_code' | 'sku_catalog' | 'other_vendor';

/** vendor_code before sku_catalog (a vendor missing at the warehouse makes its list moot); 'other_vendor' = mentions VENDOR only. */
export const refusalKindOf = (text: string | null | undefined): RefusalKind | null => {
  const p = parseRefusals(text);
  if (p.vendorCodes.length) return 'vendor_code';
  if (p.skus.length) return 'sku_catalog';
  return (text ?? '').toUpperCase().includes('VENDOR') ? 'other_vendor' : null;
};

/** A code for near matching: lower case, letters and digits only. */
export const normCode = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
};

/** How far code `c` is from `want` (normalised), or null when not near: equal, a prefix within 2 characters, or <= 2 edits. */
const nearness = (want: string, c: string): number | null => {
  const a = normCode(want);
  const b = normCode(c);
  if (!a || !b) return null;
  if (a === b) return 0;
  if ((a.startsWith(b) || b.startsWith(a)) && Math.abs(a.length - b.length) <= 2) return Math.abs(a.length - b.length);
  const d = levenshtein(a, b);
  return d <= 2 ? d : null;
};

export interface VendorListEntry { code: string; enabled: boolean }

/**
 * The hint of a vendor-code refusal (report only): `list` = the vendors Uniware has at that warehouse (null = not read).
 * `routeNow` = the route's vendor code now (it may have been fixed since the refusal).
 */
export const vendorHintOf = (refused: string, routeNow: string | null, list: VendorListEntry[] | null, facility: string): string => {
  if (!list) return `add ${refused} at ${facility} in Uniware by hand, or fix the route's vendor code`;
  const find = (code: string) => list.find((v) => v.code.toLowerCase() === code.toLowerCase());
  const exact = find(refused);
  if (exact?.enabled) return `${exact.code} is now set up at ${facility}: press Create again`;
  if (exact) return `${exact.code} is disabled at ${facility}: enable it in Uniware`;
  const now = routeNow?.trim() ? find(routeNow.trim()) : undefined;
  if (now && now.code.toLowerCase() !== refused.toLowerCase()) return `route now says ${now.code} (set up at ${facility}): press Create again`;
  const near = list.map((v) => ({ code: v.code, d: nearness(refused, v.code) }))
    .filter((x): x is { code: string; d: number } => x.d !== null)
    .sort((a, b) => a.d - b.d || a.code.localeCompare(b.code))
    .slice(0, 3)
    .map((x) => x.code);
  if (near.length) return `route says ${refused}, did you mean ${near.join(' or ')}?`;
  return `${refused} is not a supplier at ${facility}: add it in Uniware by hand`;
};
