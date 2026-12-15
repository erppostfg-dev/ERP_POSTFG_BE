import type { EntityManager } from 'typeorm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { CHANNELS, MASTER_CHANGE_SOURCE, MASTER_SOURCE } from '../../src/constants';
import { addCombos, mapToBases } from '../../src/modules/intransit/masters-db';
import { importIntransitMasters } from '../../src/modules/intransit/masters-import';
import { importMasterUpload } from '../../src/modules/intransit/masters-upload';
import { applyIssueAnswers } from '../../src/modules/intransit/sku-review';
import { planMasterLoad } from '../../src/modules/masters/master-load.service';
import { MasterDataReader } from '../../src/modules/po-validation/master-data';
import { validatePo } from '../../src/modules/po-validation/validate-po';
import { api, loginAs } from '../helpers/auth';
import { closeDb, count, db, insert, resetDb, rows } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';

/*
 * Release B of the common masters merger (2026-12-07, owner): Uniware owns the shared SKU fields and is the only way a
 * new SKU arrives (the nightly Uniware sync); Pre-FG owns a facility's entities (state, bill-to / ship-to GSTIN) in
 * common_facility_entities and Post-FG reads them. Here: no path creates a master_skus row any more (the in-transit
 * writers refuse unknown codes with the list), the entity rows feed the Warehouses list and the Address Mismatch check,
 * and the loaders refuse what they may no longer write.
 */

const who = { id: null, name: 'test' };
const tx = async <T>(fn: (t: EntityManager) => Promise<T>): Promise<T> => (await db()).transaction(fn);
const saved = { test: env.intransit.test, mastersSource: env.intransit.mastersSource };
let m: Masters;

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
});
afterEach(() => {
  Object.assign(env.intransit as { test: boolean; mastersSource: string }, saved);
});
afterAll(closeDb);

describe('no SKU is created outside the Uniware sync', () => {
  it('Split1 combos / Final SKU maps with a code not in master_skus: refused with the codes, nothing written', async () => {
    const before = await count('master_skus');
    await expect(tx((t) => addCombos(t, [{ combo: 'NEW_COMBO_1', components: [{ sku: m.pepCode, qty: 1 }, { sku: 'NEW_PART_1', qty: 2 }] }], who, MASTER_CHANGE_SOURCE.SPLIT1_ADD)))
      .rejects.toMatchObject({ code: 'SKU_NOT_IN_MASTER_YET', details: { missing: ['NEW_COMBO_1', 'NEW_PART_1'] } });
    await expect(tx((t) => mapToBases(t, [{ variant: 'NEW_VARIANT_1', base: m.pepCode }], who)))
      .rejects.toThrow(/NEW_VARIANT_1 not in master_skus yet: they arrive with the next Uniware sync/);
    expect(await count('master_skus')).toBe(before);
    expect(await count('common_skus')).toBe(1);
    expect(await count('intransit_master_changes')).toBe(0);
    // known codes (any letter case) still work
    await insert('master_skus', { pep_code: 'KNOWN_PART', product_name: 'Part', is_active: 1, created_at: new Date(), updated_at: new Date() });
    const added = await tx((t) => addCombos(t, [{ combo: m.pepCode.toLowerCase(), components: [{ sku: 'known_part', qty: 2 }] }], who, MASTER_CHANGE_SOURCE.SPLIT1_ADD));
    expect(added).toEqual([{ combo: m.pepCode, rows: 2 }]);
    expect(await rows('SELECT combo_pep_code c, component_pep_code p, qty FROM master_sku_components')).toEqual([{ c: m.pepCode, p: 'KNOWN_PART', qty: 2 }]);
  });

  it('an In-transit master upload naming an unknown SKU is refused (dry run too)', async () => {
    (env.intransit as { test: boolean }).test = false;
    const file = new TextEncoder().encode(`Item SkuCode\n${m.pepCode}\nNOT_YET_1\n`);
    for (const dryRun of [true, false]) {
      await expect(importMasterUpload('SKU-Not To Consider.csv', file, who, { dryRun })).rejects.toMatchObject({ code: 'SKU_NOT_IN_MASTER_YET', details: { missing: ['NOT_YET_1'] } });
    }
    expect(await count('master_skus', "pep_code = 'NOT_YET_1'")).toBe(0);
  });

  it('a new SKU answered at a build is refused until the Uniware sync brings it (no bare code any more)', async () => {
    Object.assign(env.intransit as { test: boolean; mastersSource: string }, { test: false, mastersSource: 'db' });
    const item = { kind: 'sku' as const, sku: 'BUILD_NEW_1', name: 'New', mrp: 100, cogs: 20, units: 3, reasons: [], channelTypes: '' };
    await expect(applyIssueAnswers([item], [{ kind: 'sku', sku: 'BUILD_NEW_1', action: 'consider' }], who)).rejects.toMatchObject({ code: 'SKU_NOT_IN_MASTER_YET' });
    expect(await count('master_skus', "pep_code = 'BUILD_NEW_1'")).toBe(0);
  });

  it('npm run intransit:masters refuses --apply (the dry run is still allowed)', async () => {
    await expect(importIntransitMasters({ apply: true, log: () => undefined, outDir: 'test/.tmp/import', uniware: false })).rejects.toMatchObject({ code: 'INTRANSIT_MASTERS_APPLY_REFUSED' });
  });
});

describe('facility entities come from the registry (Pre-FG)', () => {
  const KOL1 = '19AAICP2804J1ZA';
  const KOL2 = '19AAICP2804J2ZB';
  const GGN = '06AAICP2804J1ZG';
  const entities = async () => {
    const [f] = await rows<{ c: number }>('SELECT common_facility_id c FROM master_facilities WHERE id = ?', [m.facilityId]);
    await insert('common_facility_entities', { facility_id: f.c, entity_id: 2, state: 'West Bengal', bill_to_gstin: KOL2, ship_to_gstin: KOL2 });
    await insert('common_facility_entities', { facility_id: f.c, entity_id: 1, state: 'West Bengal', bill_to_gstin: KOL1, ship_to_gstin: null });
  };
  const issuesOf = async (vendorGstin: string) => {
    const reader = new MasterDataReader(await db());
    return (await validatePo(bigBasketPo(m, { vendor_gstin: vendorGstin }), await reader.forChannel(CHANNELS.BIGBASKET), new Date('2026-10-27T06:00:00Z'))).issues;
  };

  it('Warehouses list: entities[] per facility; the old flat fields from the first entity row', async () => {
    await entities();
    const admin = await loginAs('admin');
    const list = (await api().get('/api/v1/masters/warehouses/pep').set('Cookie', admin.cookie).expect(200)).body.data as Record<string, unknown>[];
    const wh = list.find((w) => w.facilityCode === m.facilityCode)!;
    expect(wh.entities).toEqual([
      { entityId: 1, state: 'West Bengal', billToGstin: KOL1, shipToGstin: null },
      { entityId: 2, state: 'West Bengal', billToGstin: KOL2, shipToGstin: KOL2 },
    ]);
    expect(wh).toMatchObject({ state: 'West Bengal', billToGstin: KOL1, shipToGstin: null });
  });

  it('a warehouse without entity rows keeps its own columns and an empty list', async () => {
    const admin = await loginAs('admin');
    const list = (await api().get('/api/v1/masters/warehouses/pep').set('Cookie', admin.cookie).expect(200)).body.data as Record<string, unknown>[];
    expect(list.find((w) => w.facilityCode === m.facilityCode)).toMatchObject({ entities: [], state: 'Maharashtra', entity: 'PEP' });
  });

  it('Address Mismatch: a facility with two entities (KOL_WAREHOUSE-like) accepts both GSTINs, flags another of ours', async () => {
    await rows('UPDATE master_facilities SET code = ? WHERE id = ?', ['KOL_WAREHOUSE', m.facilityId]);
    await rows('UPDATE details_channels SET facility_code = ? WHERE id = ?', ['KOL_WAREHOUSE', m.locationId]);
    await entities();
    expect(await issuesOf(KOL1)).toEqual([]);
    expect(await issuesOf(KOL2)).toEqual([]);
    expect((await issuesOf(GGN)).map((i) => i.type)).toEqual(['ADDRESS_MISMATCH']);
    // the registry wins over the warehouse's own column
    await rows('UPDATE master_facilities SET bill_to_gstin = ? WHERE id = ?', [GGN, m.facilityId]);
    expect((await issuesOf(GGN)).map((i) => i.type)).toEqual(['ADDRESS_MISMATCH']);
  });

  it('masters:load facility refuses a file with the Pre-FG columns', async () => {
    const ds = await db();
    await expect(planMasterLoad(ds, 'facility', ['facility', 'name', 'billToGstin'], [{ facility: m.facilityCode, name: 'X', billToGstin: GGN }], { source: MASTER_SOURCE.MANUAL }))
      .rejects.toMatchObject({ code: 'COMMON_FACILITY_FIELDS_PREFG' });
    const plan = await planMasterLoad(ds, 'facility', ['facility', 'name'], [{ facility: m.facilityCode, name: 'Renamed WH' }], { source: MASTER_SOURCE.MANUAL });
    await ds.transaction((t) => plan.apply(t));
    expect(await rows('SELECT name, state FROM master_facilities WHERE id = ?', [m.facilityId])).toEqual([{ name: 'Renamed WH', state: 'Maharashtra' }]);
  });
});
