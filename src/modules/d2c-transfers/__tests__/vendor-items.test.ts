import { describe, expect, it } from 'vitest';
import { PROD_DATABASE } from '../../../config/env';
import { D2C_UNIWARE, D2C_VENDOR_ITEMS } from '../../../constants';
import { HttpError } from '../../intransit/sources/http';
import { LiveFacts, liveModeOf } from '../auto-mode';
import { InwardResult } from '../inward-po.service';
import { buildVendorItemPayload } from '../uniware-transfers';
import { pairNeedsWork, planPair, retryable, runVendorItemsOnce, skuPairsOf, VendorCandidate, VendorItemsDeps } from '../vendor-items';
import { emptyVendorItemsRecord, pairKey, VendorItemsMode, vendorItemsModeOf, VendorItemsRecord, vendorItemsView } from '../vendor-items-state';

/*
 * Supplier lists auto-fix (2026-12-15): a fake Uniware (records every post with its Facility header), a fixture export,
 * a fake retry. A dry run never adds a product and never retries; live adds only products absent from the list.
 */

const F = 'KOL_WAREHOUSE';
const NOW = new Date('2026-12-15T06:00:00.000Z');
const TODAY = '2026-12-15';
const skuErr = (sku: string) => `ITEM_NOT_CONFIGURED_TO_PURCHASE_FROM_VENDOR: Item not configured to purchase from vendor sku:${sku}`;
const inv = (id: string, skus: string[], o: Partial<VendorCandidate> = {}): VendorCandidate => ({
  id, error: skuErr(skus[0]), skus, sender: 'GGN_WAREHOUSE', facility: F, vendor: 'HYP_B2B_GGN_', requestedAt: '2026-12-15T05:00:00.000Z', ...o,
});
const csv = (rows: [string, string, boolean][]) => ['Vendor Code,Vendor SkuCode,Product Code,Enabled', ...rows.map(([v, s, e]) => `${v},${s},${s},${e}`)].join('\n');

const goodFacts: LiveFacts = { flagName: 'D2C_VENDOR_ITEMS_LIVE', liveFlag: true, dbName: PROD_DATABASE, laptopMode: false, allFacilities: false, testOnly: false, dryRunAsked: false };
const goodSwitches = { envWrites: true, settingsLive: true, facilities: [F], facilityAllowed: true as boolean | null };
const LIVE: VendorItemsMode = vendorItemsModeOf(liveModeOf(goodFacts), goodSwitches);

type Post = { path: string; body: unknown; facility?: string };

const harness = (o: {
  mode?: VendorItemsMode; catalog?: (facility: string, base?: boolean) => string; upsert?: (sku: string) => unknown;
  retry?: (id: string) => Partial<InwardResult>; vendors?: () => unknown;
} = {}) => {
  const posts: Post[] = [];
  const retries: { id: string; remark: string }[] = [];
  const fetches: { facility: string; base: boolean }[] = [];
  const deps: VendorItemsDeps = {
    api: {
      post: <T>(path: string, body: unknown, facility?: string): Promise<T> => {
        posts.push({ path, body, facility });
        try {
          if (path === D2C_UNIWARE.VENDOR_ITEM_UPSERT) {
            const sku = (body as { vendorItemType: { itemTypeSkuCode: string } }).vendorItemType.itemTypeSkuCode;
            return Promise.resolve((o.upsert ? o.upsert(sku) : { successful: true }) as T);
          }
          if (path === D2C_UNIWARE.GET_VENDORS) return Promise.resolve((o.vendors ? o.vendors() : { vendorList: [{ code: 'HYP_B2B_MUM2_', enabled: true }] }) as T);
          return Promise.reject(new Error(`unexpected ${path}`));
        } catch (err) {
          return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
      },
    },
    fetchCatalog: (facility, base) => {
      fetches.push({ facility, base: base === true });
      try {
        return Promise.resolve(o.catalog ? o.catalog(facility, base) : csv([['HYP_B2B_GGN_', 'OTHER', true], ['V2', 'OTHER', true]]));
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
    retry: (id, remark) => {
      retries.push({ id, remark });
      return Promise.resolve({ invoiceId: id, uid: '1', transferCode: 'IT-1', invoiceNo: 'SI/1', outcome: 'created', inwardPoCode: 'X-1', error: null, ...(o.retry ? o.retry(id) : {}) });
    },
    modeOf: () => o.mode ?? LIVE,
    save: () => Promise.resolve(),
    sleep: () => Promise.resolve(),
    now: () => NOW,
  };
  return { posts, retries, fetches, deps, upserts: () => posts.filter((p) => p.path === D2C_UNIWARE.VENDOR_ITEM_UPSERT) };
};

const run = (rows: VendorCandidate[], h: ReturnType<typeof harness>, rec: VendorItemsRecord = emptyVendorItemsRecord(), o: { only?: string; force?: boolean } = {}) =>
  runVendorItemsOnce({ rows, rec, by: null, mode: h.deps.modeOf(F), ...o }, h.deps).then((r) => ({ ...r, rec }));

const KEY = pairKey('HYP_B2B_GGN_', F);

describe('pure rules', () => {
  it('pairs by (route vendor, warehouse); vendor-code refusals and rows without vendor / warehouse are left out', () => {
    const m = skuPairsOf([
      inv('1', ['A']), inv('2', ['B'], { vendor: 'hyp_b2b_ggn_' }), inv('3', ['C'], { vendor: null }), inv('4', ['D'], { facility: null }),
      inv('5', ['E'], { error: 'INVALID_VENDOR_CODE: Vendor [X] is not configured for the facility [KOL_WAREHOUSE]' }),
    ]);
    expect([...m.keys()]).toEqual([KEY]);
    expect(m.get(KEY)!.invoices.map((i) => i.id)).toEqual(['1', '2']);
  });
  it('planPair: absent only, switched-off reported, capped by the day', () => {
    const p = planPair({ invoices: [{ skus: ['B', 'a'] }, { skus: ['A', 'C', 'D'] }], present: new Set(['c', 'd']), disabled: new Set(['d']), capLeft: 1 });
    expect(p).toEqual({ missing: ['a', 'B'], disabledHit: ['D'], toMap: ['a'], capped: true });
  });
  it('retryable: every product on the list and on; never a stuck one unless forced', () => {
    const a = inv('1', ['A']);
    const b = inv('2', ['A', 'B']);
    const c = inv('3', ['C']);
    const tried = { 1: { at: 'x', error: a.error } };
    expect(retryable([a, b, c], new Set(['a', 'c']), new Set(['c']), tried).map((i) => i.id)).toEqual([]);
    expect(retryable([a, b, c], new Set(['a', 'b']), new Set(), tried).map((i) => i.id)).toEqual(['2']);
    expect(retryable([a, b, c], new Set(['a', 'b']), new Set(), tried, true).map((i) => i.id)).toEqual(['1', '2']);
  });
  it('needs work: a dry run once per 6 h; live on a new failure or after 6 h; a failed export waits 60 min', () => {
    const pair = skuPairsOf([inv('1', ['A'])]).get(KEY)!;
    const rec = emptyVendorItemsRecord();
    const t = NOW.getTime();
    expect(pairNeedsWork(pair, rec, { live: false }, t)).toBe(true);
    rec.pairs[KEY] = { ...vendorPair(), checkedAt: new Date(t - 60_000).toISOString(), state: 'would_map' };
    expect(pairNeedsWork(pair, rec, { live: false }, t)).toBe(false);
    expect(pairNeedsWork(pair, rec, { live: false }, t, true)).toBe(true);
    // live: the failure (05:00) is older than the check (05:59): nothing new
    expect(pairNeedsWork(pair, rec, { live: true }, t)).toBe(false);
    rec.pairs[KEY].checkedAt = '2026-12-15T04:00:00.000Z';
    expect(pairNeedsWork(pair, rec, { live: true }, t)).toBe(true);
    rec.pairs[KEY] = { ...rec.pairs[KEY], state: 'catalog_unreadable', checkedAt: new Date(t - 30 * 60_000).toISOString() };
    expect(pairNeedsWork(pair, rec, { live: true }, t)).toBe(false);
  });
});

const vendorPair = () => ({
  vendor: 'HYP_B2B_GGN_', facility: F, state: 'mapped' as const, reason: null, checkedAt: null, vendorRows: 0, missing: [], mapped: [], mappedTotal: 0,
  disabled: [], errors: [], retried: 0, created: 0, stillFailed: 0, by: null, at: NOW.toISOString(),
});

describe('dry run: zero product additions, zero retries', () => {
  const guards: [string, VendorItemsMode][] = [
    ['flag off', vendorItemsModeOf(liveModeOf({ ...goodFacts, liveFlag: false }), goodSwitches)],
    ['not the prod DB', vendorItemsModeOf(liveModeOf({ ...goodFacts, dbName: 'mcaff_postfg_dev' }), goodSwitches)],
    ['laptop', vendorItemsModeOf(liveModeOf({ ...goodFacts, laptopMode: true }), goodSwitches)],
    ['all facilities', vendorItemsModeOf(liveModeOf({ ...goodFacts, allFacilities: true }), goodSwitches)],
    ['test only', vendorItemsModeOf(liveModeOf({ ...goodFacts, testOnly: true }), goodSwitches)],
    ['dry run asked', vendorItemsModeOf(liveModeOf({ ...goodFacts, dryRunAsked: true }), goodSwitches)],
    ['env writes off', vendorItemsModeOf(liveModeOf(goodFacts), { ...goodSwitches, envWrites: false })],
    ['settings live off', vendorItemsModeOf(liveModeOf(goodFacts), { ...goodSwitches, settingsLive: false })],
    ['warehouse not allowed', vendorItemsModeOf(liveModeOf(goodFacts), { ...goodSwitches, facilityAllowed: false })],
    ['empty allow-list', vendorItemsModeOf(liveModeOf(goodFacts), { ...goodSwitches, facilities: [] })],
  ];
  for (const [name, mode] of guards) {
    it(name, async () => {
      expect(mode.live).toBe(false);
      const h = harness({ mode, catalog: () => csv([['HYP_B2B_GGN_', 'B', true]]) });
      const r = await run([inv('1', ['A', 'B'])], h);
      expect(h.upserts()).toHaveLength(0);
      expect(h.retries).toHaveLength(0);
      expect(r.counts).toMatchObject({ calls: 0, mapped: 0, wouldMap: 1, retried: 0 });
      expect(r.rec.pairs[KEY]).toMatchObject({ state: mode.notAllowed ? 'not_allowed' : 'would_map', missing: ['A'], reason: mode.reason });
      expect(r.rec.daily.calls).toBe(0);
      expect(r.rec.lastRun).toMatchObject({ mode: 'dry_run' });
    });
  }
});

describe('live', () => {
  it('adds only the absent products with the exact body + Facility header, then retries', async () => {
    const h = harness({ catalog: () => csv([['hyp_b2b_ggn_', 'B', true], ['OTHER', 'A', true]]) });
    const r = await run([inv('1', ['A', 'B']), inv('2', ['B'])], h);
    expect(h.upserts()).toEqual([{ path: D2C_UNIWARE.VENDOR_ITEM_UPSERT, body: buildVendorItemPayload({ facility: F, vendor: 'HYP_B2B_GGN_', sku: 'A' }), facility: F }]);
    expect(h.upserts()[0].body).toEqual({ vendorItemType: { vendorCode: 'HYP_B2B_GGN_', itemTypeSkuCode: 'A', vendorSkuCode: 'A', unitPrice: 1, enabled: true } });
    expect(JSON.stringify(h.upserts()[0].body)).not.toMatch(/inventory|priority/);
    expect(h.retries).toEqual([
      { id: '1', remark: "auto: SKUs added to HYP_B2B_GGN_'s list at KOL_WAREHOUSE: A" },
      { id: '2', remark: "auto: retried, HYP_B2B_GGN_'s list at KOL_WAREHOUSE has every SKU" },
    ]);
    expect(r.counts).toMatchObject({ pairs: 1, calls: 1, mapped: 1, retried: 2, created: 2, error: null });
    expect(r.rec.pairs[KEY]).toMatchObject({ state: 'mapped', missing: ['A'], mapped: ['A'], mappedTotal: 1, retried: 2, created: 2 });
    expect(r.rec.daily).toEqual({ day: TODAY, calls: 1 });
    expect(Object.keys(r.rec.tried)).toEqual(['1', '2']);
  });
  it('a switched-off row is never sent, reported; its invoice is not retried', async () => {
    const h = harness({ catalog: () => csv([['HYP_B2B_GGN_', 'A', false]]) });
    const r = await run([inv('1', ['A'])], h);
    expect(h.upserts()).toHaveLength(0);
    expect(h.retries).toHaveLength(0);
    expect(r.rec.pairs[KEY]).toMatchObject({ state: 'disabled_rows', disabled: ['A'], missing: [] });
  });
  it('the daily cap holds across pairs; a new day starts again', async () => {
    const rec = emptyVendorItemsRecord();
    rec.daily = { day: TODAY, calls: D2C_VENDOR_ITEMS.DAILY_CAP - 1 };
    const h = harness();
    const rows = [inv('1', ['A', 'B']), inv('2', ['C'], { vendor: 'V2' })];
    const r = await run(rows, h, rec);
    expect(h.upserts()).toHaveLength(1);
    expect(r.rec.daily.calls).toBe(D2C_VENDOR_ITEMS.DAILY_CAP);
    expect(r.rec.pairs[KEY]).toMatchObject({ state: 'capped', mapped: ['A'] });
    expect(r.rec.pairs[pairKey('V2', F)]).toMatchObject({ state: 'capped', mapped: [] });
    expect(h.retries).toHaveLength(0);
    const rec2 = emptyVendorItemsRecord();
    rec2.daily = { day: '2026-12-14', calls: D2C_VENDOR_ITEMS.DAILY_CAP };
    const h2 = harness();
    const r2 = await run([inv('1', ['A'])], h2, rec2);
    expect(h2.upserts()).toHaveLength(1);
    expect(r2.rec.daily).toEqual({ day: TODAY, calls: 1 });
  });
  it('one product refused: the others are added, that invoice is not retried', async () => {
    const h = harness({ upsert: (sku) => { if (sku === 'B') throw new Error(`${D2C_UNIWARE.VENDOR_ITEM_UPSERT} refused: [{"message":"INVALID_ITEM_TYPE","description":"bad sku"}]`); return { successful: true }; } });
    const r = await run([inv('1', ['A']), inv('2', ['B'])], h);
    expect(h.upserts()).toHaveLength(2);
    expect(h.retries.map((x) => x.id)).toEqual(['1']);
    expect(r.rec.pairs[KEY]).toMatchObject({ state: 'error', mapped: ['A'], errors: [{ sku: 'B', error: 'INVALID_ITEM_TYPE: bad sku' }] });
    expect(r.rec.daily.calls).toBe(2);
  });
  it('a 429 stops the step: throttled, no retry', async () => {
    const h = harness({ upsert: () => { throw new HttpError(429, 'too many requests'); } });
    const r = await run([inv('1', ['A', 'B'])], h);
    expect(h.upserts()).toHaveLength(1);
    expect(h.retries).toHaveLength(0);
    expect(r.throttled).toBe(true);
    expect(r.rec.pairs[KEY].state).toBe('error');
    expect(r.counts.error).toMatch(/no answer from Uniware adding A/);
  });
  it('no row at all for the vendor in the list: nothing added, nothing retried, catalog_unreadable', async () => {
    const h = harness({ catalog: () => csv([['SOMEONE_ELSE', 'A', true]]) });
    const r = await run([inv('1', ['A'])], h);
    expect(h.upserts()).toHaveLength(0);
    expect(h.retries).toHaveLength(0);
    expect(r.rec.pairs[KEY].state).toBe('catalog_unreadable');
  });

  it('the list cannot be read twice: nothing written, catalog_unreadable, the base columns were tried', async () => {
    const h = harness({ catalog: () => { throw new Error('export job ended as CANCELLED'); } });
    const r = await run([inv('1', ['A'])], h);
    expect(h.fetches).toEqual([{ facility: F, base: false }, { facility: F, base: true }]);
    expect(h.upserts()).toHaveLength(0);
    expect(h.retries).toHaveLength(0);
    expect(r.rec.pairs[KEY]).toMatchObject({ state: 'catalog_unreadable' });
    expect(r.rec.pairs[KEY].reason).toMatch(/CANCELLED/);
    expect(r.throttled).toBe(false);
  });
  it('the same refusal after a retry = stuck: not retried again, except by Fix now', async () => {
    const row = inv('1', ['A']);
    const catalog = () => csv([['HYP_B2B_GGN_', 'A', true]]);
    const h = harness({ catalog, retry: () => ({ outcome: 'failed', error: row.error }) });
    const r = await run([row], h);
    expect(h.retries).toHaveLength(1);
    expect(r.rec.pairs[KEY]).toMatchObject({ state: 'stuck', stillFailed: 1 });
    expect(r.rec.tried['1'].error).toBe(row.error);
    // next run (6 h later: rechecked): not retried
    const h2 = harness({ catalog });
    r.rec.pairs[KEY].checkedAt = '2026-12-14T00:00:00.000Z';
    await run([row], h2, r.rec);
    expect(h2.fetches).toHaveLength(1);
    expect(h2.retries).toHaveLength(0);
    // Fix now: forced
    const h3 = harness({ catalog });
    await run([row], h3, r.rec, { only: KEY, force: true });
    expect(h3.retries.map((x) => x.id)).toEqual(['1']);
    // a changed refusal (another product) is eligible again
    const h4 = harness({ catalog: () => csv([['HYP_B2B_GGN_', 'A', true], ['HYP_B2B_GGN_', 'B', true]]) });
    const moved = { ...row, skus: ['A', 'B'], error: skuErr('B'), requestedAt: '2026-12-15T05:59:59.000Z' };
    r.rec.pairs[KEY].checkedAt = '2026-12-15T05:00:00.000Z';
    await run([moved], h4, r.rec);
    expect(h4.retries.map((x) => x.id)).toEqual(['1']);
  });
  it('an unknown retry outcome stops the run', async () => {
    const h = harness({ catalog: () => csv([['HYP_B2B_GGN_', 'A', true]]), retry: () => ({ outcome: 'unknown', error: 'timeout' }) });
    const r = await run([inv('1', ['A']), inv('2', ['A'])], h);
    expect(h.retries).toHaveLength(1);
    expect(r.throttled).toBe(true);
  });
  it('Fix now: only its pair', async () => {
    const h = harness();
    await run([inv('1', ['A']), inv('2', ['C'], { vendor: 'V2' })], h, emptyVendorItemsRecord(), { only: pairKey('V2', F), force: true });
    expect(h.upserts().map((p) => (p.body as { vendorItemType: { vendorCode: string } }).vendorItemType.vendorCode)).toEqual(['V2']);
  });
});

describe('vendor-code refusals: report only, the vendor list read for the hint', () => {
  const row = inv('9', ['A'], { error: 'INVALID_VENDOR_CODE: Vendor [HYP_B2B_MUM2] is not configured for the facility [KOL_WAREHOUSE]' });
  it('read in a dry run too (read only), with the wide date range; cached for 6 h', async () => {
    const h = harness({ mode: { live: false, reason: 'x' } });
    const r = await run([row], h);
    const reads = h.posts.filter((p) => p.path === D2C_UNIWARE.GET_VENDORS);
    expect(reads).toHaveLength(1);
    expect(reads[0].facility).toBe(F);
    expect(reads[0].body).toEqual({ dateRange: { start: '2010-01-01T00:00:00.000Z', end: '2026-12-16T06:00:00.000Z' } });
    expect(h.upserts()).toHaveLength(0);
    expect(h.fetches).toHaveLength(0);
    expect(r.rec.vendorsAt[F.toLowerCase()]).toMatchObject({ vendors: [{ code: 'HYP_B2B_MUM2_', enabled: true }], error: null });
    const h2 = harness();
    await run([row], h2, r.rec);
    expect(h2.posts).toHaveLength(0);
  });
});

describe('view', () => {
  it('today\'s count with the cap; a past day shows 0', () => {
    const rec = emptyVendorItemsRecord();
    rec.daily = { day: '2026-12-14', calls: 7 };
    rec.pairs[KEY] = vendorPair();
    const v = vendorItemsView(rec, { live: false, reason: 'D2C_VENDOR_ITEMS_LIVE is not true' }, TODAY);
    expect(v).toMatchObject({ live: false, reason: 'D2C_VENDOR_ITEMS_LIVE is not true', daily: { day: TODAY, calls: 0, cap: 50 }, lastRun: null });
    expect(v.pairs[0]).toMatchObject({ key: KEY, vendor: 'HYP_B2B_GGN_', facility: F, state: 'mapped' });
    expect(v.pairs[0]).not.toHaveProperty('by');
  });
});
