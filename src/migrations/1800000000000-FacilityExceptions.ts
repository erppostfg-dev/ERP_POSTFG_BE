import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Facility selection (2026-12-24, constants/facility-pick.ts): new table po_facility_exceptions = one row each time a PO
 * ships from another warehouse than its location's master warehouse. Nothing else changes (the per-channel switch is an
 * app_state row). down() drops it.
 */

export class FacilityExceptions1800000000000 implements MigrationInterface {
    name = 'FacilityExceptions1800000000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`po_facility_exceptions\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`upload_id\` bigint NOT NULL, \`po_uid\` bigint NULL, \`channel\` varchar(100) NOT NULL, \`po_number\` varchar(100) NOT NULL, \`location_id\` int NULL, \`location_code\` varchar(100) NULL, \`master_facility\` varchar(100) NULL, \`from_facility\` varchar(100) NULL, \`to_facility\` varchar(100) NOT NULL, \`reason\` varchar(40) NOT NULL, \`note\` varchar(500) NULL, \`update_master\` tinyint NOT NULL DEFAULT 0, \`master_updated\` tinyint NOT NULL DEFAULT 0, \`source\` enum ('review', 'processed') NOT NULL, \`created_by\` int NULL, \`created_by_email\` varchar(255) NULL, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), INDEX \`idx_po_facility_exceptions_created\` (\`created_at\`), INDEX \`idx_po_facility_exceptions_upload\` (\`upload_id\`, \`id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_po_facility_exceptions_upload\` ON \`po_facility_exceptions\``);
        await queryRunner.query(`DROP INDEX \`idx_po_facility_exceptions_created\` ON \`po_facility_exceptions\``);
        await queryRunner.query(`DROP TABLE \`po_facility_exceptions\``);
    }

}
