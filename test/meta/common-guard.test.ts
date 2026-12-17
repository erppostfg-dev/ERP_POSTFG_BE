import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { COMMON_OBJECTS } from '../../src/constants';
import { ROOT } from '../setup/load-env';

/*
 * Shared registry guard (2026-12-02, Release A): once migration CommonRegistry has run, the common_* objects belong to
 * the registry (later VIEWS onto pep_erp, changed only by the erp-common-db scripts). So no LATER migration may name a
 * common_* object or pep_erp, nor drop a foreign key of master_skus / master_facilities (their registry links). Fails
 * with the file and what it found.
 */
const DIR = path.join(ROOT, 'src/migrations');
const REGISTRY = 'CommonRegistry';
/**
 * 2026-12-17: migrations allowed to add shared SKU fields to a schema's OWN common_skus (dev / test). Each must check
 * TABLE_TYPE = 'BASE TABLE' first (a linked common_skus is a view: erp-common-db adds the columns in pep_erp).
 */
const SHARED_FIELD_MIGRATIONS = ['CommonSkuFields'];
const isSharedFieldMigration = (f: string) => SHARED_FIELD_MIGRATIONS.some((n) => f.replace(/\.ts$/, '').endsWith(`-${n}`));
/** ALTER TABLE `master_skus` DROP FOREIGN KEY ..., also as a TS migration writes it (with \` inside a template string). */
const DROP_FK = /ALTER\s+TABLE\s+\\?`?(master_skus|master_facilities)\\?`?\s+DROP\s+FOREIGN\s+KEY/i;
const stamp = (file: string): number => Number(/^(\d+)-/.exec(file)?.[1] ?? NaN);

describe('shared registry guard', () => {
  const files = fs.readdirSync(DIR).filter((f) => /^\d+-.+\.ts$/.test(f));
  const registry = files.find((f) => f.replace(/\.ts$/, '').endsWith(`-${REGISTRY}`));

  it('the CommonRegistry migration is there', () => {
    expect(registry).toBeDefined();
  });

  it('no migration after CommonRegistry touches the common_* objects, pep_erp, or the master FKs', () => {
    const after = files.filter((f) => stamp(f) > stamp(registry!));
    const objects = new RegExp(`\\b(${COMMON_OBJECTS.join('|')})\\b`, 'i');
    const pepErp = /\bpep_erp\b/i;
    const problems: string[] = [];
    for (const f of after) {
      const text = fs.readFileSync(path.join(DIR, f), 'utf8');
      const hit = objects.exec(text);
      if (isSharedFieldMigration(f)) {
        if (!/TABLE_TYPE/.test(text) || !/BASE TABLE/.test(text)) problems.push(`${f}: a shared field migration must change only a BASE TABLE common_skus`);
      } else if (hit) problems.push(`${f}: names ${hit[1]} (registry objects change only through erp-common-db)`);
      if (pepErp.test(text)) problems.push(`${f}: names pep_erp`);
      if (DROP_FK.test(text)) problems.push(`${f}: drops a foreign key of master_skus / master_facilities`);
    }
    expect(problems).toEqual([]);
  });

  it('the guard catches what it should (on sample text)', () => {
    const objects = new RegExp(`\\b(${COMMON_OBJECTS.join('|')})\\b`, 'i');
    expect(objects.test('ALTER TABLE `common_skus` ADD x int')).toBe(true);
    expect(objects.test('CREATE VIEW common_user_app_map AS SELECT 1')).toBe(true);
    expect(objects.test('ALTER TABLE `master_skus` ADD `common_sku_id_2` int')).toBe(false);
    // as a TS migration file holds it: ALTER TABLE \`master_facilities\` DROP FOREIGN KEY ...
    expect(DROP_FK.test('query(`ALTER TABLE \\`master_facilities\\` DROP FOREIGN KEY \\`fk_master_facilities_parent\\``)')).toBe(true);
    expect(DROP_FK.test('ALTER TABLE master_skus DROP FOREIGN KEY fk_x')).toBe(true);
    expect(DROP_FK.test('ALTER TABLE `master_facilities` DROP FOREIGN KEY `fk_x`')).toBe(true);
    expect(DROP_FK.test('ALTER TABLE `bulk_orders` DROP FOREIGN KEY `fk_x`')).toBe(false);
  });
});
