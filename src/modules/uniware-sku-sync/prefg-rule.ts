import { PREFG_SKU_CLASS, PREFG_SKU_RULE, PrefgSkuClass, UNIWARE_SKU_SYNC } from '../../constants';

/*
 * The Pre-FG SKU rule (owner, accepted 2026-12-02), ported as it is from erp-common-db/05_prefg_sku_rule.cjs (`cls`),
 * checks in the same order: a BUNDLE is out; a PACKAGING_MATERIAL / DRY category is out; an excluded word in the code is
 * out; a code of no known finished-good shape goes to review; a market variant (_INT, _NEPAL, _GCC ...) is out as
 * "market"; the rest is "in". Pre-FG wants the ENABLED "in" items (the caller checks enabled, as the script did).
 */
export const prefgClass = (item: { code: string; type: string; category: string }): PrefgSkuClass => {
  const c = item.code;
  if (item.type === UNIWARE_SKU_SYNC.BUNDLE) return PREFG_SKU_CLASS.OUT_BUNDLE;
  if (PREFG_SKU_RULE.OUT_CATEGORIES.includes(item.category)) return PREFG_SKU_CLASS.OUT_CATEGORY;
  if (PREFG_SKU_RULE.EXCLUDED_RE.test(c)) return PREFG_SKU_CLASS.OUT_WORD;
  if (!PREFG_SKU_RULE.FG_RE.test(c)) return PREFG_SKU_CLASS.REVIEW;
  if (PREFG_SKU_RULE.MARKET_RE.test(c)) return PREFG_SKU_CLASS.MARKET;
  return PREFG_SKU_CLASS.IN;
};
