import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Open PO Working step 4 = the engine (2026-12-07; entities/po-working.entities.ts). Only OUR opw_* tables (user: no
 * existing table changes): new rule columns on opw_channel_rules (min_fill_pct, partial_allowed) and opw_warehouses
 * (buffer_days, putaway_days), all empty = not set; new tables opw_so_closed_pos + opw_purchase_lines (more of the daily
 * Uniware files) and opw_engine_runs + opw_engine_pos (results). OpwMasters / OpwStock already ran on dev: never edited.
 * down() drops the new tables and columns; nothing else is touched.
 */

export class OpwEngine1798600000000 implements MigrationInterface {
    name = 'OpwEngine1798600000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`opw_channel_rules\` ADD \`min_fill_pct\` tinyint NULL, ADD \`partial_allowed\` tinyint NULL`);
        await queryRunner.query(`ALTER TABLE \`opw_warehouses\` ADD \`buffer_days\` smallint NULL, ADD \`putaway_days\` smallint NULL`);
        await queryRunner.query(`CREATE TABLE \`opw_so_closed_pos\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`load_id\` int NOT NULL, \`po_number\` varchar(255) NOT NULL, \`facility_code\` varchar(100) COLLATE utf8mb4_bin NULL, \`sale_order_code\` varchar(100) NOT NULL, \`status\` varchar(30) NOT NULL, INDEX \`idx_opw_so_closed_pos_load_po\` (\`load_id\`, \`po_number\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_purchase_lines\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`load_id\` int NOT NULL, \`facility_code\` varchar(100) COLLATE utf8mb4_bin NOT NULL, \`sku_code\` varchar(100) NOT NULL, \`po_code\` varchar(100) NOT NULL, \`delivery_date\` date NULL, \`pending_qty\` int NOT NULL, \`status\` varchar(30) NOT NULL, INDEX \`idx_opw_purchase_lines_load\` (\`load_id\`, \`facility_code\`, \`sku_code\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_engine_runs\` (\`id\` int NOT NULL AUTO_INCREMENT, \`load_id\` int NULL, \`data_day\` date NULL, \`run_day\` date NOT NULL, \`status\` varchar(20) NOT NULL, \`trigger_source\` varchar(20) NOT NULL, \`user_id\` int NULL, \`summary\` json NULL, \`error\` varchar(1000) NULL, \`started_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`finished_at\` datetime(6) NULL, INDEX \`idx_opw_engine_runs_status\` (\`status\`, \`id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_engine_pos\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`run_id\` int NOT NULL, \`po_uid\` int NOT NULL, \`po_number\` varchar(255) NOT NULL, \`facility_code\` varchar(100) COLLATE utf8mb4_bin NULL, \`tag\` varchar(20) NOT NULL, \`recommended\` varchar(30) NULL, \`dispatch_day\` date NULL, \`mode\` varchar(10) NULL, \`remaining_units\` int NOT NULL DEFAULT 0, \`remaining_value\` decimal(14,2) NOT NULL DEFAULT 0, \`send_units\` int NOT NULL DEFAULT 0, \`send_value\` decimal(14,2) NOT NULL DEFAULT 0, \`loss_value\` decimal(14,2) NOT NULL DEFAULT 0, \`detail\` json NULL, INDEX \`idx_opw_engine_pos_run_po\` (\`run_id\`, \`po_uid\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_engine_pos_run_po\` ON \`opw_engine_pos\``);
        await queryRunner.query(`DROP TABLE \`opw_engine_pos\``);
        await queryRunner.query(`DROP INDEX \`idx_opw_engine_runs_status\` ON \`opw_engine_runs\``);
        await queryRunner.query(`DROP TABLE \`opw_engine_runs\``);
        await queryRunner.query(`DROP INDEX \`idx_opw_purchase_lines_load\` ON \`opw_purchase_lines\``);
        await queryRunner.query(`DROP TABLE \`opw_purchase_lines\``);
        await queryRunner.query(`DROP INDEX \`idx_opw_so_closed_pos_load_po\` ON \`opw_so_closed_pos\``);
        await queryRunner.query(`DROP TABLE \`opw_so_closed_pos\``);
        await queryRunner.query(`ALTER TABLE \`opw_warehouses\` DROP COLUMN \`putaway_days\`, DROP COLUMN \`buffer_days\``);
        await queryRunner.query(`ALTER TABLE \`opw_channel_rules\` DROP COLUMN \`partial_allowed\`, DROP COLUMN \`min_fill_pct\``);
    }
}
