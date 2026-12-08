import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-08 (user: "do the pincode fill"): master_pincodes, one row per Indian pincode (city = district, state = our
 * spelling). Empty after this; filled by `npm run pincodes:load -- --file <directory csv> --apply`. down(): the table goes.
 */
export class PincodeMaster1798300000000 implements MigrationInterface {
  name = 'PincodeMaster1798300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'CREATE TABLE `master_pincodes` (`pincode` char(6) NOT NULL, `city` varchar(100) NOT NULL, `state` varchar(60) NOT NULL, `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), PRIMARY KEY (`pincode`)) ENGINE=InnoDB',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE `master_pincodes`');
  }
}
