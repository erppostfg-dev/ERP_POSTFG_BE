import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working step 5 (2026-12-07): SKU short. NEW tables only (own opw_* tables; nothing else changes):
 * opw_virtual_stock (planners' promised units per mother warehouse x SKU, one entry each) and opw_sku_remarks (planners'
 * remark per mother warehouse x SKU). Linked to master_facilities / master_skus by id (RESTRICT: never deleted, is_active).
 */
export class OpwSkuShort1798700000000 implements MigrationInterface {
    name = 'OpwSkuShort1798700000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_virtual_stock\` (\`id\` int NOT NULL AUTO_INCREMENT, \`facility_id\` int NOT NULL, \`sku_id\` bigint NOT NULL, \`qty\` int NOT NULL, \`received_by\` date NOT NULL, \`note\` varchar(500) NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_virtual_stock_wh_sku\` (\`facility_id\`, \`sku_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_sku_remarks\` (\`id\` int NOT NULL AUTO_INCREMENT, \`facility_id\` int NOT NULL, \`sku_id\` bigint NOT NULL, \`remark\` varchar(500) NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_sku_remarks_wh_sku\` (\`facility_id\`, \`sku_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`ALTER TABLE \`opw_virtual_stock\` ADD CONSTRAINT \`fk_opw_virtual_stock_facility\` FOREIGN KEY (\`facility_id\`) REFERENCES \`master_facilities\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
        await queryRunner.query(`ALTER TABLE \`opw_virtual_stock\` ADD CONSTRAINT \`fk_opw_virtual_stock_sku\` FOREIGN KEY (\`sku_id\`) REFERENCES \`master_skus\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
        await queryRunner.query(`ALTER TABLE \`opw_sku_remarks\` ADD CONSTRAINT \`fk_opw_sku_remarks_facility\` FOREIGN KEY (\`facility_id\`) REFERENCES \`master_facilities\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
        await queryRunner.query(`ALTER TABLE \`opw_sku_remarks\` ADD CONSTRAINT \`fk_opw_sku_remarks_sku\` FOREIGN KEY (\`sku_id\`) REFERENCES \`master_skus\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`opw_sku_remarks\` DROP FOREIGN KEY \`fk_opw_sku_remarks_sku\``);
        await queryRunner.query(`ALTER TABLE \`opw_sku_remarks\` DROP FOREIGN KEY \`fk_opw_sku_remarks_facility\``);
        await queryRunner.query(`ALTER TABLE \`opw_virtual_stock\` DROP FOREIGN KEY \`fk_opw_virtual_stock_sku\``);
        await queryRunner.query(`ALTER TABLE \`opw_virtual_stock\` DROP FOREIGN KEY \`fk_opw_virtual_stock_facility\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_sku_remarks_wh_sku\` ON \`opw_sku_remarks\``);
        await queryRunner.query(`DROP TABLE \`opw_sku_remarks\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_virtual_stock_wh_sku\` ON \`opw_virtual_stock\``);
        await queryRunner.query(`DROP TABLE \`opw_virtual_stock\``);
    }
}
