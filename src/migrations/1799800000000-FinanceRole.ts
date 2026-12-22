import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Finance (2026-12-22, PM: process change). Data only, no table change:
 *   - role finance "Finance" = Viewer on B2B/B2C Operations, PO Processing & Review, Approvals, Masters, PEP SKU Master and
 *     Channel SKU Master + the special permission po-verify:verify (verify / reject processed POs before Uniware);
 *   - the margin final approval moves to Finance in code (MARGIN_APPROVAL.L2_ROLES), nothing to store for it.
 * Nobody else gains anything; the people who verify today keep doing it only if a role gets po-verify:verify (Roles tab).
 * Same values as constants/users.ts ROLE_CATALOG. down(): refused while a person still has the role.
 */
const ROLE = 'finance';
const GRANTS: [string, string][] = [
    ['/operations', 'viewer'], ['/operations/po-review', 'viewer'], ['/approvals', 'viewer'],
    ['/masters', 'viewer'], ['/masters/pep-skus', 'viewer'], ['/masters/channel-skus', 'viewer'],
    ['po-verify:verify', 'editor'],
];

export class FinanceRole1799800000000 implements MigrationInterface {
    name = 'FinanceRole1799800000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            "INSERT INTO `roles` (`role_key`, `label`, `description`, `is_system`) SELECT ?, ?, ?, 0 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM `roles` WHERE `role_key` = ?)",
            [ROLE, 'Finance', 'Verifies processed POs before they go to Uniware (MRP, margin, GST) and gives the final approval of margin changes', ROLE],
        );
        for (const [page, level] of GRANTS) {
            await queryRunner.query(
                "INSERT INTO `page_permissions` (`role`, `page_slug`, `access_level`) SELECT ?, ?, ? FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM `page_permissions` WHERE `role` = ? AND `page_slug` = ?)",
                [ROLE, page, level, ROLE, page],
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        const [{ n }] = await queryRunner.query("SELECT COUNT(*) n FROM `user_roles` WHERE `role` = ?", [ROLE]);
        if (Number(n) > 0) throw new Error(`${n} people still have the Finance role: change their role first`);
        await queryRunner.query("DELETE FROM `page_permissions` WHERE `role` = ?", [ROLE]);
        await queryRunner.query("DELETE FROM `user_page_permissions` WHERE `page_slug` = ?", ['po-verify:verify']);
        await queryRunner.query("DELETE FROM `page_permissions` WHERE `page_slug` = ?", ['po-verify:verify']);
        await queryRunner.query("DELETE FROM `roles` WHERE `role_key` = ?", [ROLE]);
    }

}
