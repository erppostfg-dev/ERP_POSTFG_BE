import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * 2026-12-23 re-punch v2 step 1 (PM: the Warehouse Manager approves cancel / re-punch of orders the floor works on): the
 * Warehouse Manager role SEES Approvals (viewer). Deciding a sale order request needs no editor access: the order's stage
 * decides who may (so-approval.service). Operations Manager already has viewer. Data only. down() = hidden again.
 */
export class SoStageApprovers1799900000000 implements MigrationInterface {
    name = 'SoStageApprovers1799900000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("UPDATE `page_permissions` SET `access_level` = 'viewer' WHERE `role` = 'warehouse-manager' AND `page_slug` = '/approvals' AND `access_level` = 'none'");
        await queryRunner.query("INSERT IGNORE INTO `page_permissions` (`role`, `page_slug`, `access_level`) VALUES ('warehouse-manager', '/approvals', 'viewer')");
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("UPDATE `page_permissions` SET `access_level` = 'none' WHERE `role` = 'warehouse-manager' AND `page_slug` = '/approvals'");
    }

}
