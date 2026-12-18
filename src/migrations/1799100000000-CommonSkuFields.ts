import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Shared SKU fields (owner, 2026-12-17): category, subcategory (Pre-FG owns them) and lifecycle_status (continue /
 * discontinued, either app; a label only). Added ONLY where common_skus is this schema's own table (dev, the test DB).
 * On a linked schema common_skus is a view onto the shared schema: erp-common-db/14_add_sku_fields.cjs adds the columns there
 * and re-makes the view; this migration then does nothing. Allowed by test/meta/common-guard (SHARED_FIELD_MIGRATIONS).
 */
export class CommonSkuFields1799100000000 implements MigrationInterface {
  name = 'CommonSkuFields1799100000000';

  private async ownTable(q: QueryRunner): Promise<boolean> {
    const rows = (await q.query(
      `SELECT TABLE_TYPE t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'common_skus'`,
    )) as { t: string }[];
    return rows[0]?.t === 'BASE TABLE';
  }

  private async has(q: QueryRunner, col: string): Promise<boolean> {
    const rows = (await q.query(
      `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'common_skus' AND COLUMN_NAME = ?`, [col],
    )) as unknown[];
    return rows.length > 0;
  }

  public async up(q: QueryRunner): Promise<void> {
    if (!(await this.ownTable(q))) return;
    if (!(await this.has(q, 'category'))) await q.query('ALTER TABLE `common_skus` ADD COLUMN `category` VARCHAR(100) NULL');
    if (!(await this.has(q, 'subcategory'))) await q.query('ALTER TABLE `common_skus` ADD COLUMN `subcategory` VARCHAR(100) NULL');
    if (!(await this.has(q, 'lifecycle_status'))) {
      await q.query("ALTER TABLE `common_skus` ADD COLUMN `lifecycle_status` ENUM('continue','discontinued') NOT NULL DEFAULT 'continue'");
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    if (!(await this.ownTable(q))) return;
    for (const col of ['lifecycle_status', 'subcategory', 'category']) {
      if (await this.has(q, col)) await q.query(`ALTER TABLE \`common_skus\` DROP COLUMN \`${col}\``);
    }
  }
}
