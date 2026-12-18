import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working rollout item 7 (2026-12-16, user: build what we can without anyone): a planner sends the short qty of
 * the POs ticked in the SKU short drawer to a manufacturer. Own table only (nothing else changes):
 *   NEW opw_mfg_requests: one row per request (warehouse x SKU, qty, needed by, manufacturer, the POs); counted by the
 *   engine as stock coming on its needed-by day while 'requested'; cancel = status 'cancelled' (rows never deleted).
 *   PreFG picking it up for the FG PO is NOT built (needs the PreFG owner).
 */
export class OpwMfgRequests1799300000000 implements MigrationInterface {
    name = 'OpwMfgRequests1799300000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_mfg_requests\` (\`id\` int NOT NULL AUTO_INCREMENT, \`facility_code\` varchar(100) NOT NULL, \`sku_code\` varchar(100) NOT NULL, \`qty\` int NOT NULL, \`needed_by\` date NOT NULL, \`manufacturer\` varchar(255) NOT NULL, \`po_uids\` json NOT NULL, \`note\` varchar(500) NULL, \`status\` varchar(20) NOT NULL DEFAULT 'requested', \`user_id\` int NULL, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`cancelled_at\` datetime(6) NULL, \`cancelled_by\` int NULL, INDEX \`idx_opw_mfg_requests_wh_sku\` (\`facility_code\`, \`sku_code\`, \`status\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_mfg_requests_wh_sku\` ON \`opw_mfg_requests\``);
        await queryRunner.query(`DROP TABLE \`opw_mfg_requests\``);
    }
}
