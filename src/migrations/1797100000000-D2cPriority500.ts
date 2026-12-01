import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * D2C transfer priority up to 500 characters (user, 2026-11-30: "Make it to 500"): master_purchase_orders.transferPriority
 * varchar(20) -> varchar(500) (D2C_LIMITS.PRIORITY_MAX). Values stay as they are. It is in idx_master_po_transfer_stage
 * (transferStage 30 + transferPriority 500 chars utf8mb4 + poDate = 2,123 bytes, under InnoDB's 3,072).
 * down() cuts back to varchar(20): a longer priority is shortened to its first 20 characters first.
 */
export class D2cPriority5001797100000000 implements MigrationInterface {
    name = 'D2cPriority5001797100000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("ALTER TABLE `master_purchase_orders` MODIFY `transferPriority` varchar(500) NULL");
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("UPDATE `master_purchase_orders` SET `transferPriority` = LEFT(`transferPriority`, 20) WHERE CHAR_LENGTH(`transferPriority`) > 20");
        await queryRunner.query("ALTER TABLE `master_purchase_orders` MODIFY `transferPriority` varchar(20) NULL");
    }
}
