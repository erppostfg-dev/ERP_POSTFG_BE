import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * 2026-12-01 (user, after WarehouseRoles: "not view only, they can edit also"): Warehouse Executive + Warehouse Manager
 * get EDITOR on PO Overview (PEP IMS). Which columns and POs they edit is still their Team (Warehouse) + warehouses on
 * the Users page, as for everyone. Data only. down() = back to viewer.
 */
const ROLES = ['warehouse-executive', 'warehouse-manager'];

export class WarehouseRolesEdit1797400000000 implements MigrationInterface {
    name = 'WarehouseRolesEdit1797400000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("UPDATE `page_permissions` SET `access_level` = 'editor' WHERE `role` IN (?, ?) AND `page_slug` = '/operations/po-overview'", ROLES);
        await queryRunner.query("UPDATE `roles` SET `description` = 'Edits PO Overview (PEP IMS) only (columns / POs by Team + warehouses)' WHERE `role_key` IN (?, ?)", ROLES);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("UPDATE `page_permissions` SET `access_level` = 'viewer' WHERE `role` IN (?, ?) AND `page_slug` = '/operations/po-overview'", ROLES);
        await queryRunner.query("UPDATE `roles` SET `description` = 'Sees PO Overview (PEP IMS) only' WHERE `role_key` IN (?, ?)", ROLES);
    }

}
