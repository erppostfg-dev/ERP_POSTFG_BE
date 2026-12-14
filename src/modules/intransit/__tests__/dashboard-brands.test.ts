import { gunzipSync } from 'zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppDataSource } from '../../../config/data-source';
import { brandOf, brandsCsv, brandsCsvText, etagMatches, forgetBrands } from '../dashboard/brands';

/*
 * The dashboard's brands (2026-12-13, user decisions): master_skus.brand_name shown by DISPLAY (case / spaces ignored;
 * Shades and Drip N Dip their own brands), no brand ('' / '0' / none) guessed from the SKU code, else Unknown; the
 * same answer for dev (alias-normalised names) and prod (raw legacy spellings).
 */

afterEach(() => {
  vi.restoreAllMocks();
  forgetBrands();
});

describe('brandOf', () => {
  it('the master spellings to one name each, without case or spaces', () => {
    for (const s of ['mCaffeine', 'MCAFFEINE', 'mcaffiene', 'Mcaffeiene', 'm caffeine', ' M  Caffeine ']) expect(brandOf('X1', s)).toEqual({ brand: 'mCaffeine', from: 'master' });
    expect(brandOf('X1', 'HYPHEN').brand).toBe('Hyphen');
    for (const s of ['Fein', 'FIEN', 'Fien by mCaffeine']) expect(brandOf('X1', s).brand).toBe('Fien');
    for (const s of ['Shades', 'mCaffeine Shades']) expect(brandOf('X1', s).brand).toBe('Shades');
    for (const s of ['Drip N Dip', 'DND', 'drip n  dip']) expect(brandOf('X1', s).brand).toBe('Drip N Dip');
  });

  it('dev (alias-normalised) and prod (raw) give the same brand', () => {
    expect(brandOf('MCAF123', 'mCaffeine')).toEqual(brandOf('MCAF123', 'MCAFFEINE'));
    expect(brandOf('HYP1', 'Hyphen')).toEqual(brandOf('HYP1', 'HYPHEN'));
  });

  it('a spelling not listed: as the master has it, trimmed', () => {
    expect(brandOf('X1', '  Some New Brand ')).toEqual({ brand: 'Some New Brand', from: 'master' });
  });

  it("no brand ('' / '0' / null / undefined): guessed from the code, else Unknown", () => {
    expect(brandOf('HYP_SERUM', '')).toEqual({ brand: 'Hyphen', from: 'code' });
    expect(brandOf('hyp-1', '0')).toEqual({ brand: 'Hyphen', from: 'code' });
    expect(brandOf('MCAF_X', null)).toEqual({ brand: 'mCaffeine', from: 'code' });
    expect(brandOf('MCF9', undefined)).toEqual({ brand: 'mCaffeine', from: 'code' });
    expect(brandOf('CMB_MCAF_7', ' 0 ')).toEqual({ brand: 'mCaffeine', from: 'code' });
    expect(brandOf('ZZ1', '')).toEqual({ brand: 'Unknown', from: 'unknown' });
  });
});

describe('the brands CSV', () => {
  it('SKU codes lower case, one row each (the first kept), sorted; commas quoted', () => {
    const text = brandsCsvText([
      { pep_code: 'MCAF2', brand_name: 'MCAFFEINE' }, { pep_code: 'HYP1', brand_name: '0' }, { pep_code: 'mcaf2', brand_name: 'Hyphen' },
      { pep_code: '', brand_name: 'x' }, { pep_code: null, brand_name: 'x' }, { pep_code: 'A1', brand_name: 'Brand, Inc' }, { pep_code: 'Z9', brand_name: null },
    ]);
    expect(text).toBe('SKU Code,Brand,Brand from\na1,"Brand, Inc",master\nhyp1,Hyphen,code\nmcaf2,mCaffeine,master\nz9,Unknown,unknown\n');
  });

  it('read once from master_skus (pep_code, brand_name only), kept; gzip copy and sha1 ETag', async () => {
    const q = vi.spyOn(AppDataSource, 'query').mockResolvedValue([{ pep_code: 'HYP1', brand_name: 'HYPHEN' }]);
    const a = await brandsCsv();
    const b = await brandsCsv();
    expect(q).toHaveBeenCalledTimes(1);
    expect(String(q.mock.calls[0][0])).toMatch(/^SELECT pep_code, brand_name FROM master_skus$/);
    expect(b).toBe(a);
    expect(a.csv.toString('utf8')).toBe('SKU Code,Brand,Brand from\nhyp1,Hyphen,master\n');
    expect(gunzipSync(a.gz).equals(a.csv)).toBe(true);
    expect(a.etag).toMatch(/^[0-9a-f]{40}$/);
  });

  it('If-None-Match: quoted, weak, lists, *', () => {
    expect(etagMatches('"abc"', 'abc')).toBe(true);
    expect(etagMatches('W/"abc"', 'abc')).toBe(true);
    expect(etagMatches('"x", "abc"', 'abc')).toBe(true);
    expect(etagMatches('*', 'abc')).toBe(true);
    expect(etagMatches('"abd"', 'abc')).toBe(false);
    expect(etagMatches(undefined, 'abc')).toBe(false);
  });
});
