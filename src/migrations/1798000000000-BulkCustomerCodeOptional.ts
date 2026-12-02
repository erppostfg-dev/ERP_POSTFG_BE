import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-02 (user: "store the data of every address Ragini sends so we can auto fill; new customer code = store it,
 * otherwise auto fill"): every processed bulk order's delivery address goes into the address book (bulk_customers),
 * also when no Uniware customer code is typed yet (child warehouse orders) -> uniware_channel + customer_code may be
 * empty. down(): empty values become '' (the old NOT NULL columns).
 */
export class BulkCustomerCodeOptional1798000000000 implements MigrationInterface {
  name = 'BulkCustomerCodeOptional1798000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE `bulk_customers` MODIFY `uniware_channel` varchar(100) NULL, MODIFY `customer_code` varchar(100) NULL');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("UPDATE `bulk_customers` SET `uniware_channel` = '' WHERE `uniware_channel` IS NULL");
    await queryRunner.query("UPDATE `bulk_customers` SET `customer_code` = '' WHERE `customer_code` IS NULL");
    await queryRunner.query('ALTER TABLE `bulk_customers` MODIFY `uniware_channel` varchar(100) NOT NULL, MODIFY `customer_code` varchar(100) NOT NULL');
  }
}
