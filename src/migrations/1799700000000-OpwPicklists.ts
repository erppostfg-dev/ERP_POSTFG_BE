import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working rollout item 9 (2026-12-17, user: "do the picklist part by looking at create shipment and create
 * picklist in the Uniware API"). Own table only (nothing else changes):
 *   NEW opw_picklists: one row per "Create picklist in Uniware" press: warehouse, destination, the POs, what was done
 *   per PO (shipping packages made / used, skipped + why), Uniware's picklist code, status running | created | failed,
 *   Uniware's error text, who / when. Rows are never deleted (the record of every write into Uniware).
 */
export class OpwPicklists1799700000000 implements MigrationInterface {
    name = 'OpwPicklists1799700000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_picklists\` (\`id\` int NOT NULL AUTO_INCREMENT, \`facility_code\` varchar(100) NOT NULL, \`destination\` varchar(30) NOT NULL, \`status\` varchar(20) NOT NULL DEFAULT 'running', \`po_uids\` json NOT NULL, \`lines\` json NULL, \`package_codes\` json NULL, \`picklist_code\` varchar(100) NULL, \`error\` varchar(2000) NULL, \`user_id\` int NULL, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`finished_at\` datetime(6) NULL, INDEX \`idx_opw_picklists_wh\` (\`facility_code\`, \`created_at\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_picklists_wh\` ON \`opw_picklists\``);
        await queryRunner.query(`DROP TABLE \`opw_picklists\``);
    }
}
