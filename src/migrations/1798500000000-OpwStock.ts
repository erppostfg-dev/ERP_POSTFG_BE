import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Open PO Working daily stock (2026-12-07, step 2; entities/po-working.entities.ts). NEW tables only (user: no existing
 * table changes): opw_stock_loads (one read of the robot's daily Uniware files) + its rows: opw_stock_batches (shelfwise
 * stock of the mother warehouses per SKU x expiry x kind), opw_stock_skus (inventory snapshot per SKU), opw_so_lines
 * (open B2B sale order lines). No foreign keys (rows point at their load; facility / SKU kept as Uniware's text).
 * Timestamp after dev's newest (1798200000000-BulkReceiverFacility). down() drops the four tables; nothing else is touched.
 */

export class OpwStock1798500000000 implements MigrationInterface {
    name = 'OpwStock1798500000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_stock_loads\` (\`id\` int NOT NULL AUTO_INCREMENT, \`data_day\` date NULL, \`files\` json NULL, \`status\` varchar(20) NOT NULL, \`counts\` json NULL, \`error\` varchar(1000) NULL, \`trigger_source\` varchar(20) NOT NULL, \`user_id\` int NULL, \`started_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`finished_at\` datetime(6) NULL, INDEX \`idx_opw_stock_loads_status\` (\`status\`, \`id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_stock_batches\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`load_id\` int NOT NULL, \`facility_id\` int NULL, \`facility_code\` varchar(100) COLLATE utf8mb4_bin NOT NULL, \`sku_code\` varchar(100) NOT NULL, \`expiry_date\` date NULL, \`kind\` varchar(20) NOT NULL, \`qty\` int NOT NULL, \`blocked_qty\` int NOT NULL DEFAULT 0, INDEX \`idx_opw_stock_batches_load\` (\`load_id\`, \`facility_code\`, \`sku_code\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_stock_skus\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`load_id\` int NOT NULL, \`facility_id\` int NULL, \`facility_code\` varchar(100) COLLATE utf8mb4_bin NOT NULL, \`sku_code\` varchar(100) NOT NULL, \`product_name\` varchar(255) NULL, \`inventory\` int NOT NULL DEFAULT 0, \`open_sale\` int NOT NULL DEFAULT 0, \`putaway_pending\` int NOT NULL DEFAULT 0, \`in_transfer\` int NOT NULL DEFAULT 0, \`open_purchase\` int NOT NULL DEFAULT 0, INDEX \`idx_opw_stock_skus_load\` (\`load_id\`, \`facility_code\`, \`sku_code\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_so_lines\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`load_id\` int NOT NULL, \`sale_order_code\` varchar(100) NOT NULL, \`po_number\` varchar(255) NOT NULL, \`sku_code\` varchar(100) NOT NULL, \`channel_product_id\` varchar(255) NULL, \`channel\` varchar(100) NULL, \`facility_code\` varchar(100) COLLATE utf8mb4_bin NULL, \`status\` varchar(30) NOT NULL, \`order_at\` datetime NULL, \`total_qty\` int NOT NULL DEFAULT 0, \`unallocated_qty\` int NOT NULL DEFAULT 0, \`unfulfillable_qty\` int NOT NULL DEFAULT 0, \`allocated_qty\` int NOT NULL DEFAULT 0, \`cancelled_qty\` int NOT NULL DEFAULT 0, \`in_process_qty\` int NOT NULL DEFAULT 0, \`complete_qty\` int NOT NULL DEFAULT 0, INDEX \`idx_opw_so_lines_load_po\` (\`load_id\`, \`po_number\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_so_lines_load_po\` ON \`opw_so_lines\``);
        await queryRunner.query(`DROP TABLE \`opw_so_lines\``);
        await queryRunner.query(`DROP INDEX \`idx_opw_stock_skus_load\` ON \`opw_stock_skus\``);
        await queryRunner.query(`DROP TABLE \`opw_stock_skus\``);
        await queryRunner.query(`DROP INDEX \`idx_opw_stock_batches_load\` ON \`opw_stock_batches\``);
        await queryRunner.query(`DROP TABLE \`opw_stock_batches\``);
        await queryRunner.query(`DROP INDEX \`idx_opw_stock_loads_status\` ON \`opw_stock_loads\``);
        await queryRunner.query(`DROP TABLE \`opw_stock_loads\``);
    }
}
