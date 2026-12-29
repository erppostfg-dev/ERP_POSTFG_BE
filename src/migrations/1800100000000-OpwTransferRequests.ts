import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working > Transfers -> D2C internal transfer drafts (2026-12-28, PM POSTFG-64 item 3). Own table only:
 *   NEW opw_transfer_requests: one row per draft asked for (from -> to warehouse, its SKUs + qty). Same city = the draft is
 *   made at once; another city = waits on the Approvals page. transfer_* = the D2C draft it became. Rows never deleted.
 */
export class OpwTransferRequests1800100000000 implements MigrationInterface {
    name = 'OpwTransferRequests1800100000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_transfer_requests\` (\`id\` int NOT NULL AUTO_INCREMENT, \`from_code\` varchar(100) NOT NULL, \`to_code\` varchar(100) NOT NULL, \`same_city\` tinyint(1) NOT NULL, \`run_id\` int NOT NULL, \`skus\` json NOT NULL, \`units\` int NOT NULL, \`value_saved\` decimal(14,2) NOT NULL DEFAULT 0, \`status\` varchar(20) NOT NULL, \`error\` varchar(1000) NULL, \`requested_by\` int NULL, \`requested_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`decided_by\` int NULL, \`decided_at\` datetime(6) NULL, \`remark\` varchar(500) NULL, \`transfer_uid\` bigint NULL, \`transfer_code\` varchar(50) NULL, \`transfer_reference\` varchar(255) NULL, \`status_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), INDEX \`idx_opw_transfer_requests_status\` (\`status\`, \`id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_transfer_requests_status\` ON \`opw_transfer_requests\``);
        await queryRunner.query(`DROP TABLE \`opw_transfer_requests\``);
    }
}
