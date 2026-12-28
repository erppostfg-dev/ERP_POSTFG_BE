import fs from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { openRun, runUniwareSkuSync } from '../../src/modules/uniware-sku-sync/sync.service';
import { runUniwareSkuNightlyIfDue, startUniwareSkuSync } from '../../src/modules/uniware-sku-sync/runner';
import { api, loginAs } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { registerSku } from '../helpers/fixtures';
import { covers } from '../helpers/routes';

/*
 * Uniware Item Master -> SKU sync (2026-12-02, owner), against the test database with the anonymised Item Master slice
 * (src/modules/uniware-sku-sync/__tests__/fixtures): no network, the fetcher is injected. Report mode writes nothing but
 * its run row; apply writes registry + master_skus + Split1 combos by the owner's rules; a second apply changes nothing;
 * the routes of Admin > Data sync; the nightly gate. Pre-FG is a throwaway database with one SKU (READ only).
 */
covers(['GET /admin/data-sync/uniware-skus', 'POST /admin/data-sync/uniware-skus', 'GET /admin/data-sync/uniware-skus/runs/:id']);

const FIXTURE = path.join(__dirname, '../../src/modules/uniware-sku-sync/__tests__/fixtures/item_master_slice.csv');
const fetcher = async () => new Uint8Array(fs.readFileSync(FIXTURE));
const PREFG = 'postfg_test_prefg';
const saved = { ...env.uniwareSkuSync };

const sku = async (pep: string, o: Record<string, unknown> = {}) => {
  const id = await insert('master_skus', {
    pep_code: pep, product_name: `Ours ${pep}`, brand_name: 'mCaffeine', product_type: 'SIMPLE', mrp: 100, gst_tax_type: '18', ean_code: null,
    hsn_code: '33049990', is_active: 1, created_at: new Date(), updated_at: new Date(), ...o,
  });
  await registerSku(id, pep, `Ours ${pep}`);
  return id;
};
const one = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []): Promise<T> => (await rows<T>(sql, p))[0];
const parts = async (combo: string) => rows<{ p: string; qty: number }>("SELECT component_pep_code p, qty FROM master_sku_components WHERE stage = 'split1' AND combo_pep_code = ? ORDER BY position", [combo]);

beforeAll(async () => {
  await rows(`DROP DATABASE IF EXISTS \`${PREFG}\``);
  await rows(`CREATE DATABASE \`${PREFG}\``);
  await rows(`CREATE TABLE \`${PREFG}\`.master_skus (id int PRIMARY KEY AUTO_INCREMENT, sku_code varchar(100) NOT NULL)`);
  await rows(`INSERT INTO \`${PREFG}\`.master_skus (sku_code) VALUES ('MCAF40')`);
});
afterAll(async () => {
  await rows(`DROP DATABASE IF EXISTS \`${PREFG}\``);
  Object.assign(env.uniwareSkuSync, saved);
  await closeDb();
});
afterEach(() => {
  Object.assign(env.uniwareSkuSync, saved);
});

beforeEach(async () => {
  await resetDb();
  Object.assign(env.uniwareSkuSync, { prefgDb: PREFG });
  await sku('MCaf40');
  await sku('MCaf41', { product_name: 'Kept Name', mrp: 299, ean_code: '8906000000031', hsn_code: '33049911', gst_tax_type: '05', brand_name: 'Fien' });
  await sku('MCaf42');
  await sku('MCaf43', { is_active: 0 });
  await sku('MCaf44', { mrp: 199 });
  await sku('CMB498', { product_type: 'Combo' });
  await sku('CMB500', { product_type: 'Combo' });
  await sku('MCaf999');
  await insert('master_skus', { pep_code: 'TEST_UNICOM1', product_name: 'Test', is_active: 1, created_at: new Date(), updated_at: new Date() });
  // a registry SKU that already holds MCaf42's EAN
  await insert('common_skus', { sku_code: 'OTHER1', ean_code: '8900000000035', created_by_app: 'prefg', prefg_has: 1 });
  for (const [combo, part, qty, pos] of [['CMB498', 'MCaf40', 1, 1], ['CMB498', 'MCaf42', 1, 2], ['CMB500', 'MCaf40', 2, 1]] as const) {
    await insert('master_sku_components', { stage: 'split1', combo_pep_code: combo, component_pep_code: part, qty, position: pos });
  }
});

describe('Uniware SKU sync', () => {
  it('report mode: the full report, nothing written but the run row', async () => {
    const before = { reg: await count('common_skus'), skus: await count('master_skus'), logs: await count('master_change_logs') };
    const runId = await openRun('report', 'test');
    const r = await runUniwareSkuSync({ runId, mode: 'report', fetcher });
    expect(r.summary).toMatchObject({ items: 20, rows: 23, excluded: 2, skusAdded: 10, notAddedDisabled: 1, combosChanged: 1, combosLeft: 1, missingFromExport: 1 });
    expect({ reg: await count('common_skus'), skus: await count('master_skus'), logs: await count('master_change_logs') }).toEqual(before);
    expect(await parts('CMB498')).toEqual([{ p: 'MCaf40', qty: 1 }, { p: 'MCaf42', qty: 1 }]);
    const run = await one<{ status: string; mode: string; report: { missingFromExport: { items: string[] } } }>('SELECT status, mode, report FROM uniware_sku_sync_runs WHERE id = ?', [runId]);
    expect(run).toMatchObject({ status: 'succeeded', mode: 'report' });
    expect(run.report.missingFromExport.items).toEqual(['MCaf999']);
  });

  it('apply: registry + master_skus + combos by the rules; a second run changes nothing', async () => {
    Object.assign(env.uniwareSkuSync, { enabled: true, mode: 'apply' });
    const r = await startUniwareSkuSync({ by: 'test', mode: 'apply', fetcher, wait: true });
    expect(r.state).toBe('done');

    // a) every Uniware item but the test codes is in the registry: 11 new + the 9 of before (8 seeded SKUs + OTHER1)
    expect(await count('common_skus')).toBe(20);
    expect(await count('common_skus', "sku_code IN ('TEST_UNICOM1', 'test')")).toBe(0);
    expect(await one("SELECT created_by_app, uniware_enabled, postfg_has FROM common_skus WHERE sku_code = 'HYPMUBX009F010'")).toEqual({ created_by_app: 'uniware', uniware_enabled: 0, postfg_has: 0 });
    expect(Number((await one<{ g: string }>("SELECT gst_rate g FROM common_skus WHERE sku_code = 'HYPMUWB0004F0010'")).g)).toBe(2.5);
    // d) EAN: taken (OTHER1 / MCaf182 first in the file) or invalid -> NULL in the registry
    for (const code of ['MCaf42', 'MCaf182_INT', 'PMRAW137']) expect(await one('SELECT ean_code FROM common_skus WHERE sku_code = ?', [code])).toEqual({ ean_code: null });
    expect(await one("SELECT ean_code FROM common_skus WHERE sku_code = 'MCaf182'")).toEqual({ ean_code: '8900000000028' });

    // b) master_skus: Uniware's values, brand canonical, GST raw, the registry link
    expect(await one("SELECT product_name, brand_name, mrp, ean_code, gst_tax_type FROM master_skus WHERE pep_code = 'MCaf40'"))
      .toEqual({ product_name: 'Fixture Coffee Body Scrub 100g', brand_name: 'mCaffeine', mrp: '449.00', ean_code: '8900000000011', gst_tax_type: '18' });
    // c) blanks never clear
    expect(await one("SELECT product_name, mrp, ean_code, hsn_code, gst_tax_type, brand_name FROM master_skus WHERE pep_code = 'MCaf41'"))
      .toEqual({ product_name: 'Kept Name', mrp: '299.00', ean_code: '8906000000031', hsn_code: '33049911', gst_tax_type: '05', brand_name: 'mCaffeine' }); // brand = the code rule (2026-12-17), blanks kept
    expect(await one("SELECT is_active, ean_code FROM master_skus WHERE pep_code = 'MCaf42'")).toEqual({ is_active: 0, ean_code: '8900000000035' });
    expect(await one("SELECT is_active FROM master_skus WHERE pep_code = 'MCaf43'")).toEqual({ is_active: 1 });
    expect(await one("SELECT mrp FROM master_skus WHERE pep_code = 'MCaf44'")).toEqual({ mrp: '199.00' });
    expect(await one("SELECT brand_name, gst_tax_type FROM master_skus WHERE pep_code = 'HYPMUWB0004F0010'")).toEqual({ brand_name: 'Hyphen', gst_tax_type: '2.5' });
    expect(await one("SELECT brand_name FROM master_skus WHERE pep_code = 'MCFMUBX0354F0050'")).toEqual({ brand_name: 'Fien' }); // Fien in Uniware stays Fien (2026-12-21)
    expect(await one("SELECT brand_name FROM master_skus WHERE pep_code = 'DNDMUBX0002F0250'")).toEqual({ brand_name: 'DND' });
    expect(await one("SELECT brand_name FROM master_skus WHERE pep_code = 'MCFRAKHI001'")).toEqual({ brand_name: 'mCaffeine' }); // no brand in Uniware: the code rule still gives one
    expect(await one("SELECT product_type, is_active FROM master_skus WHERE pep_code = 'MCFCOMB0498F0004'")).toEqual({ product_type: 'Combo', is_active: 1 });
    expect(await count('master_skus', "pep_code = 'HYPMUBX009F010'")).toBe(0);
    expect(await one("SELECT product_name FROM master_skus WHERE pep_code = 'TEST_UNICOM1'")).toEqual({ product_name: 'Test' });
    // every master_skus row of an exported code points at its registry row
    expect(await rows('SELECT s.pep_code FROM master_skus s JOIN common_skus c ON c.sku_code = s.pep_code WHERE s.common_sku_id IS NULL OR s.common_sku_id <> c.id')).toEqual([]);
    expect(await count('master_change_logs', "source = 'script' AND master_type = 'pep_sku'")).toBeGreaterThan(0);

    // g) combos: CMB498 takes Uniware's parts; CMB500 (a part not in master_skus) and the new bundle are left
    expect(await parts('CMB498')).toEqual([{ p: 'MCaf40', qty: 1 }, { p: 'MCaf41', qty: 2 }]);
    expect(await parts('CMB500')).toEqual([{ p: 'MCaf40', qty: 2 }]);
    expect(await parts('MCFCOMB0498F0004')).toEqual([]);

    // i) Pre-FG has MCAF40 only
    const run = await one<{ report: { prefg: { missing: { items: { code: string }[] }; review: { items: { code: string }[] } }; combosChanged: { items: unknown[] } } }>(
      'SELECT report FROM uniware_sku_sync_runs ORDER BY id DESC LIMIT 1');
    const missing = run.report.prefg.missing.items.map((x) => x.code);
    expect(missing).toContain('MCaf41');
    expect(missing).not.toContain('MCaf40');
    expect(missing).not.toContain('MCaf182_INT');
    expect(run.report.prefg.review.items.map((x) => x.code)).toEqual(['MCFRAKHI001']);
    expect(run.report.combosChanged.items).toEqual([{ combo: 'CMB498', old: 'MCaf40 x1, MCaf42 x1', new: 'MCaf40 x1, MCaf41 x2' }]);

    const again = await startUniwareSkuSync({ by: 'test', mode: 'apply', fetcher, wait: true });
    expect('summary' in again && again.summary).toMatchObject({ registryAdded: 0, registryUpdated: 0, skusAdded: 0, skusUpdated: 0, combosChanged: 0 });
  });

  it('apply is refused unless switched on, in apply mode, on the target database', async () => {
    await expect(startUniwareSkuSync({ by: 'test', mode: 'apply', fetcher })).rejects.toMatchObject({ code: 'UNIWARE_SKU_SYNC_APPLY_NOT_HERE' });
    Object.assign(env.uniwareSkuSync, { enabled: true, mode: 'report' });
    await expect(startUniwareSkuSync({ by: 'test', mode: 'apply', fetcher })).rejects.toMatchObject({ code: 'UNIWARE_SKU_SYNC_APPLY_NOT_HERE' });
    expect(await count('uniware_sku_sync_runs')).toBe(0);
  });

  it('apply on a database other than the target only where UNIWARE_SKU_SYNC_APPLY_DB names it (Release B: dev), nightly included', async () => {
    const env2 = env.pepimsSync as { targetDb: string };
    const target = env2.targetDb;
    env2.targetDb = 'mcaff_postfg_prod'; // this test database is now "dev", not the target
    try {
      Object.assign(env.uniwareSkuSync, { enabled: true, mode: 'apply', applyDb: '' });
      await expect(startUniwareSkuSync({ by: 'test', mode: 'apply', fetcher })).rejects.toMatchObject({ code: 'UNIWARE_SKU_SYNC_APPLY_NOT_HERE' });
      Object.assign(env.uniwareSkuSync, { applyDb: 'mcaff_postfg_other' });
      await expect(startUniwareSkuSync({ by: 'test', mode: 'apply', fetcher })).rejects.toThrow(/writes only into mcaff_postfg_prod or mcaff_postfg_other/);
      expect(await count('uniware_sku_sync_runs')).toBe(0);

      Object.assign(env.uniwareSkuSync, { applyDb: 'mcaff_postfg_test' });
      const admin = await loginAs('admin');
      const status = (await api().get('/api/v1/admin/data-sync/uniware-skus').set('Cookie', admin.cookie).expect(200)).body.data;
      expect(status).toMatchObject({ database: 'mcaff_postfg_test', isTarget: false, applyDb: 'mcaff_postfg_test', applyBlocked: null });
      const r = await startUniwareSkuSync({ by: 'test', mode: 'apply', fetcher, wait: true });
      expect(r.state).toBe('done');
      expect(await one("SELECT mode, status FROM uniware_sku_sync_runs")).toEqual({ mode: 'apply', status: 'succeeded' });
      // the nightly run also runs on the apply database (owner, 2026-12-07: dev kept in step) ...
      expect(await runUniwareSkuNightlyIfDue(new Date('2026-12-03T02:30:00Z'), fetcher)).not.toBeNull();
      expect(await one("SELECT triggered_by FROM uniware_sku_sync_runs ORDER BY id DESC LIMIT 1")).toEqual({ triggered_by: 'nightly' });
      // ... but not on a database that is neither the target nor the apply database
      Object.assign(env.uniwareSkuSync, { applyDb: 'mcaff_postfg_other' });
      expect(await runUniwareSkuNightlyIfDue(new Date('2026-12-04T02:30:00Z'), fetcher)).toBeNull();
    } finally {
      env2.targetDb = target;
    }
  });

  it('nightly: only when on, from 07:30 IST, once per IST day', async () => {
    const at = (iso: string) => new Date(iso);
    expect(await runUniwareSkuNightlyIfDue(at('2026-12-03T02:30:00Z'), fetcher)).toBeNull(); // off
    Object.assign(env.uniwareSkuSync, { enabled: true, mode: 'report' });
    expect(await runUniwareSkuNightlyIfDue(at('2026-12-03T01:00:00Z'), fetcher)).toBeNull(); // 06:30 IST
    expect(await runUniwareSkuNightlyIfDue(at('2026-12-03T02:30:00Z'), fetcher)).toMatchObject({ mode: 'report' }); // 08:00 IST
    expect(await runUniwareSkuNightlyIfDue(at('2026-12-03T03:30:00Z'), fetcher)).toBeNull(); // same IST day
    expect(await one('SELECT triggered_by, mode FROM uniware_sku_sync_runs')).toEqual({ triggered_by: 'nightly', mode: 'report' });
  });

  it('nightly: a failed run is tried again the same morning (5, 15, 30, 60 min), done after a success, given up after 5 tries', async () => {
    Object.assign(env.uniwareSkuSync, { enabled: true, mode: 'report' });
    const busy = async () => { throw new Error('login failed, 429: '); };
    const at = (min: number, day = 3) => new Date(Date.UTC(2026, 11, day, 2, min)); // 02:00 UTC = 07:30 IST
    await expect(runUniwareSkuNightlyIfDue(at(0), busy)).rejects.toThrow('login failed, 429:  (try 1 of 5, next in 5 min)');
    expect(await runUniwareSkuNightlyIfDue(at(4), fetcher)).toBeNull(); // not yet
    expect(await runUniwareSkuNightlyIfDue(at(5), fetcher)).toMatchObject({ mode: 'report' });
    expect(await runUniwareSkuNightlyIfDue(at(30), fetcher)).toBeNull(); // done today
    expect((await rows<{ status: string }>('SELECT status FROM uniware_sku_sync_runs ORDER BY id')).map((r) => r.status)).toEqual(['failed', 'succeeded']);

    for (const min of [0, 5, 20, 50]) await expect(runUniwareSkuNightlyIfDue(at(min, 4), busy)).rejects.toThrow('next in');
    await expect(runUniwareSkuNightlyIfDue(at(110, 4), busy)).rejects.toThrow('given up until tomorrow');
    expect(await runUniwareSkuNightlyIfDue(at(180, 4), fetcher)).toBeNull();
    expect(await runUniwareSkuNightlyIfDue(at(0, 5), fetcher)).toMatchObject({ mode: 'report' }); // the next day
  });

  it('Admin > Data sync routes: admins only; Sync now refuses apply here and needs the Uniware login; a run with its report', async () => {
    const viewer = await loginAs('viewer');
    expect((await api().get('/api/v1/admin/data-sync/uniware-skus').set('Cookie', viewer.cookie)).status).toBe(403);
    const admin = await loginAs('admin');
    const P = '/api/v1/admin/data-sync/uniware-skus';
    expect((await api().post(P).set('Cookie', admin.cookie).send({ mode: 'everything' })).status).toBe(400);
    expect((await api().post(P).set('Cookie', admin.cookie).send({ mode: 'apply' })).body.error.code).toBe('UNIWARE_SKU_SYNC_APPLY_NOT_HERE');
    // tests have no Uniware login (UNIWARE_* empty): report mode stops before any call
    expect((await api().post(P).set('Cookie', admin.cookie).send({})).body.error.code).toBe('UNIWARE_SKU_SYNC_NO_LOGIN');

    const runId = await openRun('report', admin.email);
    await runUniwareSkuSync({ runId, mode: 'report', fetcher });
    const status = (await api().get(P).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(status).toMatchObject({ enabled: false, mode: 'report', running: null, prefgReport: true });
    expect(status.runs[0]).toMatchObject({ id: runId, status: 'succeeded', triggeredBy: admin.email });
    expect(status.runs[0].report).toBeUndefined();
    const run = (await api().get(`${P}/runs/${runId}`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(run.report.items).toBe(20);
    expect((await api().get(`${P}/runs/999999`).set('Cookie', admin.cookie)).status).toBe(404);
  });
});

describe('Uniware SKU sync: item details step (2026-12-09, Uniware owns dimensions / weight / shelf life / expiry rule)', () => {
  const dto = (code: string, o: Record<string, unknown> = {}) => ({
    skuCode: code, id: 911, name: `Uniware ${code}`, length: 50, width: 50, height: 180, weight: 291, shelfLife: 1095,
    determineExpiryFrom: 'MANUFACTURING_DATE', enabled: true, type: 'SIMPLE', customFieldValues: [{ fieldName: 'SKU_Category', fieldValue: 'MAIN' }], ...o,
  });
  const detailsFetcher = async (codes: string[]) => {
    const items = new Map<string, Record<string, unknown> | null>();
    const failed: { code: string; error: string }[] = [];
    for (const c of codes) {
      if (c === 'MCaf44') failed.push({ code: c, error: 'network down (test)' });
      else if (c === 'MCaf42') items.set(c, null); // Uniware does not know it
      else if (c === 'MCaf41') items.set(c, dto(c, { length: 0, width: null, height: '', weight: null, shelfLife: null, determineExpiryFrom: '' }));
      else items.set(c, dto(c));
    }
    return { items, failed };
  };

  it('apply: full items into common_sku_uniware_details, Uniware values over ours, a blank never clears, History; a second run changes nothing', async () => {
    await rows("UPDATE master_skus SET length_mm = 10, width_mm = 10, height_mm = 10, weight_g = 5, shelf_life = 720 WHERE pep_code IN ('MCaf40', 'MCaf41')");
    const runId = await openRun('apply', 'test');
    const r = await runUniwareSkuSync({ runId, mode: 'apply', fetcher, detailsFetcher });
    expect(r.summary).toMatchObject({ detailsFailed: 1, detailsUnknown: 1 });
    expect(r.summary.detailsRead).toBeGreaterThan(5);
    expect(r.summary.skusDetailsUpdated).toBeGreaterThan(0);

    expect(await one("SELECT length_mm, width_mm, height_mm, weight_g, shelf_life, determine_expiry_from FROM master_skus WHERE pep_code = 'MCaf40'"))
      .toEqual({ length_mm: '50.00', width_mm: '50.00', height_mm: '180.00', weight_g: '291.00', shelf_life: 1095, determine_expiry_from: 'MANUFACTURING_DATE' });
    // Uniware blank / zero: ours kept
    expect(await one("SELECT length_mm, weight_g, shelf_life FROM master_skus WHERE pep_code = 'MCaf41'")).toEqual({ length_mm: '10.00', weight_g: '5.00', shelf_life: 720 });

    const d = await one<{ name: string; length_mm: string; sku_category: string; item_json: { skuCode: string } }>(
      "SELECT d.name, d.length_mm, d.sku_category, d.item_json FROM common_sku_uniware_details d JOIN common_skus cs ON cs.id = d.common_sku_id WHERE cs.sku_code = 'MCaf40'");
    expect(d).toMatchObject({ name: 'Uniware MCaf40', length_mm: '50.00', sku_category: 'MAIN' });
    expect(d.item_json.skuCode).toBe('MCaf40');
    expect(await count('common_sku_uniware_details', "sku_code IN ('MCaf42', 'MCaf44')")).toBe(0);

    const log = await one<{ n: string }>("SELECT COUNT(*) n FROM master_change_logs WHERE row_key = 'MCaf40' AND field_name = 'lengthMm'");
    expect(Number(log.n)).toBe(1);
    const run = await one<{ report: { detailsChanged: { count: number }; detailsFailed: { items: { code: string }[] }; detailsUnknown: { items: string[] } } }>(
      'SELECT report FROM uniware_sku_sync_runs WHERE id = ?', [runId]);
    expect(run.report.detailsFailed.items.map((f) => f.code)).toEqual(['MCaf44']);
    expect(run.report.detailsUnknown.items).toEqual(['MCaf42']);
    expect(run.report.detailsChanged.count).toBeGreaterThan(0);

    // the dated SKU activity: the details change of MCaf40, with its run
    expect(await one("SELECT source, run_id, target, action, old_value, new_value FROM history_details_skus WHERE sku_code = 'MCaf40' AND field = 'lengthMm'"))
      .toEqual({ source: 'uniware_details', run_id: runId, target: 'postfg', action: 'changed', old_value: '10.00', new_value: '50' });

    const again = await runUniwareSkuSync({ runId: await openRun('apply', 'test'), mode: 'apply', fetcher, detailsFetcher });
    expect(again.summary.skusDetailsUpdated).toBe(0);
  });

  it('activity: every apply event is dated with its run (added to the shared list / Post-FG, changed, switched off); report mode writes none', async () => {
    await runUniwareSkuSync({ runId: await openRun('report', 'test'), mode: 'report', fetcher });
    expect(await count('history_details_skus')).toBe(0);
    const runId = await openRun('apply', 'test');
    const r = await runUniwareSkuSync({ runId, mode: 'apply', fetcher });
    const by = async (where: string) => count('history_details_skus', `run_id = ${runId} AND source = 'uniware_sync' AND ${where}`);
    expect(await by("target = 'shared' AND action = 'added'")).toBe(r.summary.registryAdded);
    expect(await by("target = 'postfg' AND action = 'added'")).toBe(r.summary.skusAdded);
    expect(await by("target = 'postfg' AND action = 'deactivated'")).toBe(r.summary.skusDeactivated);
    const added = await one<{ common_sku_id: string | null; happened_at: Date }>("SELECT common_sku_id, happened_at FROM history_details_skus WHERE target = 'postfg' AND action = 'added' LIMIT 1");
    expect(added.common_sku_id).not.toBeNull();
    expect(added.happened_at).toBeInstanceOf(Date);
  });

  it('report mode runs no details step', async () => {
    const r = await runUniwareSkuSync({ runId: await openRun('report', 'test'), mode: 'report', fetcher, detailsFetcher });
    expect(r.summary.detailsRead).toBeUndefined();
    expect(await count('common_sku_uniware_details')).toBe(0);
  });
});
