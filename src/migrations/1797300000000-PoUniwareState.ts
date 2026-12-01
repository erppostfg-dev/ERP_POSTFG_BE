import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * po_uniware_state (2026-12-01, user: "Uniware in read-only columns, PO Overview stays as PEPIMS"): what Uniware last
 * said about each channel PO's sale order, one row per PO, overwritten (entities/po-uniware-state.entity.ts). New table
 * only; nothing existing changes. Filled by the next sync reads. down() drops it (deploy the previous code first: the
 * sync of this version writes there).
 */
export class PoUniwareState1797300000000 implements MigrationInterface {
    name = 'PoUniwareState1797300000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("CREATE TABLE `po_uniware_state` (`po_uid` bigint NOT NULL, `so_code` varchar(100) NOT NULL, `so_status` varchar(40) NULL, `warehouse_step` varchar(30) NULL, `fully_dispatched` tinyint(1) NOT NULL DEFAULT 0, `qty_ordered` int NOT NULL DEFAULT 0, `qty_cancelled` int NOT NULL DEFAULT 0, `qty_dispatched` int NOT NULL DEFAULT 0, `rts_seen_at` datetime NULL, `dispatch_date` date NULL, `delivered_date` date NULL, `invoice_codes` varchar(255) NULL, `invoice_date` date NULL, `invoice_value` decimal(14,2) NULL, `couriers` varchar(255) NULL, `awbs` varchar(500) NULL, `courier_status` varchar(100) NULL, `tracking_link` varchar(1000) NULL, `packages_text` varchar(255) NULL, `view_hash` char(40) NOT NULL, `changed_at` datetime NOT NULL, PRIMARY KEY (`po_uid`)) ENGINE=InnoDB");
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("DROP TABLE `po_uniware_state`");
    }

}
