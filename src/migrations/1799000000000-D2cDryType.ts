import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-16 (user: "add a Dry option in New Transfers"): transfer type Dry (reference tag "Dry", D2C_REFERENCE_TAG)
 * added to the stored d2c:settings.types, after the existing ones. down(): taken out again.
 */
export class D2cDryType1799000000000 implements MigrationInterface {
  name = 'D2cDryType1799000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE app_state SET value = JSON_ARRAY_APPEND(value, '$.types', 'Dry')
        WHERE state_key = 'd2c:settings' AND JSON_TYPE(JSON_EXTRACT(value, '$.types')) = 'ARRAY'
          AND NOT JSON_CONTAINS(JSON_EXTRACT(value, '$.types'), '"Dry"')`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE app_state SET value = JSON_REMOVE(value, JSON_UNQUOTE(JSON_SEARCH(value, 'one', 'Dry', NULL, '$.types')))
        WHERE state_key = 'd2c:settings' AND JSON_SEARCH(value, 'one', 'Dry', NULL, '$.types') IS NOT NULL`,
    );
  }
}
