import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-08 (owner: Pre-FG reads the registry, not Post-FG): common_skus.uniware_brand = Uniware's brand made canonical
 * by common_brand_aliases (mCaffeine / Fien / Hyphen / DND), written by the Uniware SKU sync next to uniware_type and
 * uniware_category; Pre-FG's import reads it instead of joining Post-FG's master_skus.brand_name. Filled from master_skus
 * here, mapped by common_brand_aliases (a later blank Uniware brand keeps it, as master_skus does). Where common_skus is a view onto pep_erp (a linked schema), the
 * column is added in pep_erp by erp-common-db/11_add_common_skus_uniware_brand.cjs, so this does nothing.
 */
export class CommonSkuUniwareBrand1798300000000 implements MigrationInterface {
  name = 'CommonSkuUniwareBrand1798300000000';

  private async isLocalTable(queryRunner: QueryRunner): Promise<boolean> {
    const rows: { t: string }[] = await queryRunner.query(
      "SELECT TABLE_TYPE AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'common_skus'",
    );
    return rows[0]?.t === 'BASE TABLE';
  }

  private async hasColumn(queryRunner: QueryRunner): Promise<boolean> {
    const rows: unknown[] = await queryRunner.query(
      "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'common_skus' AND COLUMN_NAME = 'uniware_brand'",
    );
    return rows.length > 0;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.isLocalTable(queryRunner)) || (await this.hasColumn(queryRunner))) return;
    await queryRunner.query('ALTER TABLE `common_skus` ADD `uniware_brand` varchar(100) NULL AFTER `uniware_category`');
    await queryRunner.query(
      'UPDATE `common_skus` cs JOIN `master_skus` ms ON ms.`common_sku_id` = cs.`id` JOIN `common_brand_aliases` a ON a.`alias` = TRIM(ms.`brand_name`) SET cs.`uniware_brand` = a.`brand_name`',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.isLocalTable(queryRunner)) || !(await this.hasColumn(queryRunner))) return;
    await queryRunner.query('ALTER TABLE `common_skus` DROP COLUMN `uniware_brand`');
  }
}
