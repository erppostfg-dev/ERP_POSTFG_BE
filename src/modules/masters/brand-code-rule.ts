/*
 * The brand a SKU code implies (owner, 2026-12-17; the same rule as Pre-FG lib/masters/brand-code-rule.ts): codes starting
 * HYP = Hyphen, DND = DND (Drip N Dip), anything else = mCaffeine. Masters shows a warning when the Uniware brand
 * (master_skus.brand_name) says otherwise; Fien SKUs are flagged too (owner: strict rule). Pure.
 */
export const BRAND_BY_CODE = { HYPHEN: 'Hyphen', DND: 'DND', MCAFFEINE: 'mCaffeine', FIEN: 'Fien' } as const

/** 2026-12-21 (owner: "make it Fien itself"): a SKU Uniware calls Fien (or the old FEIN) stays Fien. */
export const isFien = (brand: string | null | undefined): boolean => !!brand && ['fien', 'fein'].includes(brand.trim().toLowerCase());

export const brandOfCode = (code: string, uniwareBrand: string | null = null): string => {
  if (isFien(uniwareBrand)) return BRAND_BY_CODE.FIEN;
  const c = code.trim().toUpperCase();
  if (c.startsWith('HYP')) return BRAND_BY_CODE.HYPHEN;
  if (c.startsWith('DND')) return BRAND_BY_CODE.DND;
  return BRAND_BY_CODE.MCAFFEINE;
};

const key = (b: string) => {
  const k = b.trim().toLowerCase();
  return k === 'drip n dip' ? 'dnd' : k;
};

/** The brand the code implies when the SKU's brand differs from it; null = matches, or no brand ('' / '0'). */
export const brandMismatch = (code: string, brand: string | null | undefined): string | null => {
  if (brand === null || brand === undefined || ['', '0'].includes(brand.trim())) return null;
  if (isFien(brand)) return null; // Fien stays Fien
  const want = brandOfCode(code, brand);
  return key(brand) === key(want) ? null : want;
};
