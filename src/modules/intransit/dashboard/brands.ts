import { createHash } from 'crypto';
import { gzipSync } from 'zlib';
import { AppDataSource } from '../../../config/data-source';
import { DASH_BRAND, DASH_BRAND_FROM, DashBrandFrom, NO_BRAND, TABLES } from '../../../constants';
import { toCsv } from '../sources/files';

/*
 * GET /intransit/dashboard/brands (2026-12-13, plan v2 2e): each SKU's brand for the dashboard's brand split and SKU
 * drill, from master_skus.pep_code + brand_name only (no Common Registry tables: they are not on prod). The same
 * answer on dev (alias-normalised names) and prod (the raw legacy spellings): DASH_BRAND.DISPLAY matched without case
 * or spaces. CSV "SKU Code,Brand,Brand from", SKU codes lower case; kept CACHE_MS in memory with a sha1 ETag.
 */

/** A spelling as DISPLAY is matched: lower case, no spaces. */
const keyOf = (s: string): string => s.toLowerCase().replace(/\s+/g, '');
const DISPLAY = new Map(Object.entries(DASH_BRAND.DISPLAY).map(([k, v]) => [keyOf(k), v]));

/** A SKU's brand and where it came from. Pure. */
export const brandOf = (sku: string, brandName: string | null | undefined): { brand: string; from: DashBrandFrom } => {
  const raw = (brandName ?? '').trim();
  if (raw && !NO_BRAND.includes(raw)) return { brand: DISPLAY.get(keyOf(raw)) ?? raw, from: DASH_BRAND_FROM.MASTER };
  const rule = DASH_BRAND.PREFIX_RULES.find(([re]) => re.test(sku.trim()));
  return rule ? { brand: rule[1], from: DASH_BRAND_FROM.CODE } : { brand: DASH_BRAND.UNKNOWN, from: DASH_BRAND_FROM.UNKNOWN };
};

/** The brands CSV of the master's rows (one row per lower-cased SKU, the first kept; sorted). Pure. */
export const brandsCsvText = (rows: readonly { pep_code: string | null; brand_name: string | null }[]): string => {
  const seen = new Map<string, string[]>();
  for (const r of rows) {
    const sku = (r.pep_code ?? '').trim();
    if (!sku || seen.has(sku.toLowerCase())) continue;
    const b = brandOf(sku, r.brand_name);
    seen.set(sku.toLowerCase(), [sku.toLowerCase(), b.brand, b.from]);
  }
  return toCsv([[...DASH_BRAND.CSV_HEADER], ...[...seen.keys()].sort().map((k) => seen.get(k) as string[])]);
};

export interface BrandsCsv {
  csv: Buffer;
  gz: Buffer;
  etag: string;
}

let cache: { at: number; value: BrandsCsv } | null = null;

/** Forget the kept CSV (tests). */
export const forgetBrands = (): void => {
  cache = null;
};

/** The brands CSV (kept CACHE_MS). */
export const brandsCsv = async (): Promise<BrandsCsv> => {
  if (cache && Date.now() - cache.at < DASH_BRAND.CACHE_MS) return cache.value;
  const rows = await AppDataSource.query<{ pep_code: string | null; brand_name: string | null }[]>(`SELECT pep_code, brand_name FROM ${TABLES.MASTER_SKUS}`);
  const csv = Buffer.from(brandsCsvText(rows), 'utf8');
  const value = { csv, gz: gzipSync(csv), etag: createHash('sha1').update(csv).digest('hex') };
  cache = { at: Date.now(), value };
  return value;
};

/** If-None-Match names this ETag (quotes / weak marks / lists as browsers send them). */
export const etagMatches = (ifNoneMatch: string | undefined, etag: string): boolean =>
  !!ifNoneMatch && ifNoneMatch.split(',').map((t) => t.trim().replace(/^W\//, '').replace(/"/g, '')).some((t) => t === etag || t === '*');
