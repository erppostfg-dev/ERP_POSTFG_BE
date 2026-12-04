import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-04 (user: "each address can go from a separate warehouse"): several receivers = one sale order each, and each
 * receiver now has its OWN warehouse (bulk_order_receivers.facility_code). Receivers already processed take their
 * order's warehouse (bulk_orders.facility_code), the only one they could have had. down(): the column goes.
 */
export class BulkReceiverFacility1798200000000 implements MigrationInterface {
  name = 'BulkReceiverFacility1798200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE `bulk_order_receivers` ADD `facility_code` varchar(100) NULL AFTER `po_uid`');
    await queryRunner.query(
      'UPDATE `bulk_order_receivers` r JOIN `bulk_orders` o ON o.`id` = r.`order_id` SET r.`facility_code` = o.`facility_code` WHERE r.`sale_order_code` IS NOT NULL AND o.`facility_code` IS NOT NULL',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE `bulk_order_receivers` DROP COLUMN `facility_code`');
  }
}
