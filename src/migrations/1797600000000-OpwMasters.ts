import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Open PO Working masters (2026-12-02, step 1; entities/po-working.entities.ts). NEW tables only (user: no existing table
 * changes for this feature): channel rules, warehouses (packing tables), rate cities, lanes (warehouse -> rate city),
 * pincode -> rate city, city -> rate city, SKU case pack, own change log. Foreign keys point at master_channels /
 * master_facilities / master_skus (RESTRICT; nothing is ever deleted). Tables start empty (filled by the teams,
 * npm run opw:load and npm run opw:load-tat). down() drops them all; nothing else is touched.
 * 2026-12-03 (before it ever ran on a DB): zones replaced by logistics' rate cities (lanes, pincodes, cities).
 */

export class OpwMasters1797600000000 implements MigrationInterface {
    name = 'OpwMasters1797600000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_channel_rules\` (\`id\` int NOT NULL AUTO_INCREMENT, \`channel_id\` int NOT NULL, \`po_type\` varchar(3) NULL, \`priority\` tinyint NULL, \`closing_tat_days\` smallint NULL, \`channel_group\` varchar(50) NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_channel_rules_channel\` (\`channel_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_warehouses\` (\`id\` int NOT NULL AUTO_INCREMENT, \`facility_id\` int NOT NULL, \`packing_tables\` smallint NULL, \`units_per_table_day\` int NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_warehouses_facility\` (\`facility_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_rate_cities\` (\`id\` int NOT NULL AUTO_INCREMENT, \`name\` varchar(50) NOT NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_rate_cities_name\` (\`name\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_lanes\` (\`id\` int NOT NULL AUTO_INCREMENT, \`facility_id\` int NOT NULL, \`rate_city\` varchar(50) NOT NULL, \`ptl_days\` smallint NULL, \`ftl_days\` smallint NULL, \`train_days\` smallint NULL, \`air_days\` smallint NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_lanes_facility_rate_city\` (\`facility_id\`, \`rate_city\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_pincode_rate_cities\` (\`id\` int NOT NULL AUTO_INCREMENT, \`pincode\` char(6) NOT NULL, \`rate_city\` varchar(50) NOT NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_pincode_rate_cities_pincode\` (\`pincode\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_city_rate_cities\` (\`id\` int NOT NULL AUTO_INCREMENT, \`city\` varchar(100) NOT NULL, \`rate_city\` varchar(50) NOT NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_city_rate_cities_city\` (\`city\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_sku_packs\` (\`id\` int NOT NULL AUTO_INCREMENT, \`sku_id\` bigint NOT NULL, \`case_pack\` int NULL, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), UNIQUE INDEX \`uq_opw_sku_packs_sku\` (\`sku_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`CREATE TABLE \`opw_change_logs\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`master\` varchar(30) NOT NULL, \`record_id\` bigint NULL, \`row_key\` varchar(255) NOT NULL, \`action\` varchar(20) NOT NULL, \`source\` varchar(20) NOT NULL, \`field_name\` varchar(60) NULL, \`old_value\` varchar(1000) NULL, \`new_value\` varchar(1000) NULL, \`remark\` varchar(1000) NULL, \`batch_id\` char(36) NOT NULL, \`user_id\` int NULL, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), INDEX \`idx_opw_change_logs_created\` (\`created_at\`), INDEX \`idx_opw_change_logs_row\` (\`master\`, \`record_id\`, \`id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`ALTER TABLE \`opw_channel_rules\` ADD CONSTRAINT \`fk_opw_channel_rules_channel\` FOREIGN KEY (\`channel_id\`) REFERENCES \`master_channels\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
        await queryRunner.query(`ALTER TABLE \`opw_warehouses\` ADD CONSTRAINT \`fk_opw_warehouses_facility\` FOREIGN KEY (\`facility_id\`) REFERENCES \`master_facilities\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
        await queryRunner.query(`ALTER TABLE \`opw_lanes\` ADD CONSTRAINT \`fk_opw_lanes_facility\` FOREIGN KEY (\`facility_id\`) REFERENCES \`master_facilities\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
        await queryRunner.query(`ALTER TABLE \`opw_sku_packs\` ADD CONSTRAINT \`fk_opw_sku_packs_sku\` FOREIGN KEY (\`sku_id\`) REFERENCES \`master_skus\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`opw_sku_packs\` DROP FOREIGN KEY \`fk_opw_sku_packs_sku\``);
        await queryRunner.query(`ALTER TABLE \`opw_lanes\` DROP FOREIGN KEY \`fk_opw_lanes_facility\``);
        await queryRunner.query(`ALTER TABLE \`opw_warehouses\` DROP FOREIGN KEY \`fk_opw_warehouses_facility\``);
        await queryRunner.query(`ALTER TABLE \`opw_channel_rules\` DROP FOREIGN KEY \`fk_opw_channel_rules_channel\``);
        await queryRunner.query(`DROP INDEX \`idx_opw_change_logs_row\` ON \`opw_change_logs\``);
        await queryRunner.query(`DROP INDEX \`idx_opw_change_logs_created\` ON \`opw_change_logs\``);
        await queryRunner.query(`DROP TABLE \`opw_change_logs\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_sku_packs_sku\` ON \`opw_sku_packs\``);
        await queryRunner.query(`DROP TABLE \`opw_sku_packs\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_city_rate_cities_city\` ON \`opw_city_rate_cities\``);
        await queryRunner.query(`DROP TABLE \`opw_city_rate_cities\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_pincode_rate_cities_pincode\` ON \`opw_pincode_rate_cities\``);
        await queryRunner.query(`DROP TABLE \`opw_pincode_rate_cities\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_lanes_facility_rate_city\` ON \`opw_lanes\``);
        await queryRunner.query(`DROP TABLE \`opw_lanes\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_rate_cities_name\` ON \`opw_rate_cities\``);
        await queryRunner.query(`DROP TABLE \`opw_rate_cities\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_warehouses_facility\` ON \`opw_warehouses\``);
        await queryRunner.query(`DROP TABLE \`opw_warehouses\``);
        await queryRunner.query(`DROP INDEX \`uq_opw_channel_rules_channel\` ON \`opw_channel_rules\``);
        await queryRunner.query(`DROP TABLE \`opw_channel_rules\``);
    }

}
