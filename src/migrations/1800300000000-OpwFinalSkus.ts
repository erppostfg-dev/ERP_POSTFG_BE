import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working > PO panel 'Decide per SKU' (2026-12-30, PM design P2). Own table only:
 *   NEW opw_final_action_skus: what was decided for each SKU of a final action (ship / wait / transfer / cancel). One PO is
 *   still ONE dispatch: these rows explain the PO's final action, they never split it. Rows never deleted.
 */
export class OpwFinalSkus1800300000000 implements MigrationInterface {
    name = 'OpwFinalSkus1800300000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_final_action_skus\` (\`id\` int NOT NULL AUTO_INCREMENT, \`final_id\` int NOT NULL, \`sku_code\` varchar(100) NOT NULL, \`choice\` varchar(20) NOT NULL, \`send_qty\` int NOT NULL, \`cancel_qty\` int NOT NULL, \`until_day\` date NULL, \`from_code\` varchar(100) NULL, \`loss_value\` decimal(14,2) NOT NULL, INDEX \`idx_opw_final_action_skus_final\` (\`final_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_final_action_skus_final\` ON \`opw_final_action_skus\``);
        await queryRunner.query(`DROP TABLE \`opw_final_action_skus\``);
    }
}
