import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working (2026-12-08): transfer days per warehouse pair (PM: "transfer days between our warehouses depend on
 * location"). NEW table only (own opw_* table; nothing else changes): opw_transfer_days (from mother warehouse -> to
 * warehouse -> days). A pair not set = the setting transferDays. Linked to master_facilities by id (RESTRICT, is_active).
 */
export class OpwTransferDays1798900000000 implements MigrationInterface {
    name = 'OpwTransferDays1798900000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_transfer_days\` (\`id\` int NOT NULL AUTO_INCREMENT, \`from_facility_id\` int NOT NULL, \`to_facility_id\` int NOT NULL, \`days\` smallint NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_transfer_days_pair\` (\`from_facility_id\`, \`to_facility_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`ALTER TABLE \`opw_transfer_days\` ADD CONSTRAINT \`fk_opw_transfer_days_from\` FOREIGN KEY (\`from_facility_id\`) REFERENCES \`master_facilities\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
        await queryRunner.query(`ALTER TABLE \`opw_transfer_days\` ADD CONSTRAINT \`fk_opw_transfer_days_to\` FOREIGN KEY (\`to_facility_id\`) REFERENCES \`master_facilities\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`opw_transfer_days\` DROP FOREIGN KEY \`fk_opw_transfer_days_to\``);
        await queryRunner.query(`ALTER TABLE \`opw_transfer_days\` DROP FOREIGN KEY \`fk_opw_transfer_days_from\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_transfer_days_pair\` ON \`opw_transfer_days\``);
        await queryRunner.query(`DROP TABLE \`opw_transfer_days\``);
    }
}
