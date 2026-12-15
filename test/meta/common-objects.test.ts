import { afterAll, describe, expect, it } from 'vitest';
import { COMMON_OBJECTS } from '../../src/constants';
import { closeDb, db, rows } from '../helpers/db';

/*
 * The shared registry's entities (2026-12-02, Release A; entities/common.entities.ts) are synchronize: false, so the
 * schema test (schema.test.ts) skips them: this one compares each with the live columns the migration made (name, type,
 * nullability), both ways. A column added to one side only fails here.
 */
afterAll(closeDb);

describe('shared registry objects', () => {
  it('every common_* table has its synchronize:false entity', async () => {
    const ds = await db();
    const mapped = ds.entityMetadatas.filter((m) => m.synchronize === false).map((m) => m.tableName).sort();
    expect(mapped).toEqual([...COMMON_OBJECTS].sort());
  });

  it('each entity matches the live columns: name, type, nullability', async () => {
    const ds = await db();
    const problems: string[] = [];
    for (const meta of ds.entityMetadatas.filter((m) => m.synchronize === false)) {
      const live = await rows<{ c: string; t: string; n: string }>(
        'SELECT COLUMN_NAME c, DATA_TYPE t, IS_NULLABLE n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
        [meta.tableName],
      );
      if (!live.length) { problems.push(`${meta.tableName}: no such table / view`); continue; }
      const byName = new Map(live.map((l) => [l.c, l]));
      for (const col of meta.columns) {
        const l = byName.get(col.databaseName);
        if (!l) { problems.push(`${meta.tableName}.${col.databaseName}: in the entity, not in the database`); continue; }
        const type = ds.driver.normalizeType(col).toLowerCase();
        if (type !== l.t.toLowerCase()) problems.push(`${meta.tableName}.${col.databaseName}: entity ${type}, database ${l.t}`);
        if (col.isNullable !== (l.n === 'YES')) problems.push(`${meta.tableName}.${col.databaseName}: entity ${col.isNullable ? 'NULL' : 'NOT NULL'}, database ${l.n === 'YES' ? 'NULL' : 'NOT NULL'}`);
      }
      for (const l of live) if (!meta.columns.some((c) => c.databaseName === l.c)) problems.push(`${meta.tableName}.${l.c}: in the database, not in the entity`);
    }
    expect(problems).toEqual([]);
  });

  it('the seeds are there (brand aliases, tax classes)', async () => {
    expect(Number((await rows<{ n: string }>('SELECT COUNT(*) n FROM common_brand_aliases'))[0].n)).toBe(11);
    const [g] = await rows<{ r: string }>("SELECT gst_rate r FROM common_tax_class_map WHERE code = 'gst2_5'");
    expect(Number(g.r)).toBe(2.5);
  });
});
