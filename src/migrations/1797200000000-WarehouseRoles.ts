import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * 2026-12-01 (user): two new fixed roles, Warehouse Executive + Warehouse Manager (constants/users.ts ROLE_CATALOG),
 * the same for now: only PO Overview (PEP IMS), VIEW only; every other Operations page set to none so the open
 * /operations section gives them nothing else (admins can change it on the Roles tab, e.g. Open PO Working later).
 * Also: SKUs Short is no longer a page (it is a tab of Open PO Working, following its access): its page access rows
 * (/operations/skus-short, roles + people) are removed. Data only, no schema change.
 * down(): removes the 2 roles (refused while a person still has one: user_roles has no FK) and puts the role rows of
 * SKUs Short back at their RoleCatalog levels (people's own SKUs Short overrides are not restored).
 */
const ROLES = ['warehouse-executive', 'warehouse-manager'];
const LABEL: Record<string, string> = { 'warehouse-executive': 'Warehouse Executive', 'warehouse-manager': 'Warehouse Manager' };
const GRANTS: [string, string][] = [
    ['/operations', 'viewer'], ['/operations/po-overview', 'viewer'], ['/operations/po-review', 'none'], ['/operations/po-working', 'none'],
    ['/operations/amazon-inbound', 'none'], ['/operations/d2c-transfers', 'none'], ['/operations/analytics', 'none'],
];
const SKUS_SHORT_BEFORE: [string, string][] = [['operations-manager', 'editor'], ['operations-executive', 'viewer'], ['demand-planner', 'viewer'], ['viewer', 'viewer']];

export class WarehouseRoles1797200000000 implements MigrationInterface {
    name = 'WarehouseRoles1797200000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        for (const r of ROLES) {
            await queryRunner.query("INSERT INTO `roles` (`role_key`, `label`, `description`, `is_system`) VALUES (?, ?, 'Sees PO Overview (PEP IMS) only', 0)", [r, LABEL[r]]);
            for (const [page, level] of GRANTS) {
                await queryRunner.query("INSERT INTO `page_permissions` (`role`, `page_slug`, `access_level`) VALUES (?, ?, ?)", [r, page, level]);
            }
        }
        await queryRunner.query("DELETE FROM `page_permissions` WHERE `page_slug` = '/operations/skus-short'");
        await queryRunner.query("DELETE FROM `user_page_permissions` WHERE `page_slug` = '/operations/skus-short'");
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        const [{ n }] = await queryRunner.query("SELECT COUNT(*) n FROM `user_roles` WHERE `role` IN (?, ?)", ROLES);
        if (Number(n) > 0) throw new Error(`${n} people still have a warehouse role: change their role first`);
        await queryRunner.query("DELETE FROM `page_permissions` WHERE `role` IN (?, ?)", ROLES);
        await queryRunner.query("DELETE FROM `roles` WHERE `role_key` IN (?, ?)", ROLES);
        for (const [role, level] of SKUS_SHORT_BEFORE) {
            await queryRunner.query("INSERT IGNORE INTO `page_permissions` (`role`, `page_slug`, `access_level`) SELECT ?, '/operations/skus-short', ? FROM `roles` WHERE `role_key` = ?", [role, level, role]);
        }
    }

}
