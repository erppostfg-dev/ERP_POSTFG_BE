import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Head office bulk orders get their own page + role (2026-12-02, user: "user roles don't have Bulk : Head Office").
 * Until now a Head office order used the Marketing page (/bulk-orders/marketing). So nobody gains or loses anything
 * on the day, every Marketing level is copied to the new page /bulk-orders/head-office:
 *   - per role: its /bulk-orders/marketing row -> the same level on /bulk-orders/head-office (if it has none yet);
 *   - per person (user_page_permissions): the same for a person's own Marketing override.
 * New fixed role bulk-head-office "Bulk Orders: Head Office" (constants/users.ts ROLE_CATALOG) = Editor on the new page.
 * An admin may then take Head office away from the Marketing people on the Roles tab. Data only.
 * down(): removes the role (refused while a person still has it) and every /bulk-orders/head-office row.
 */
const ROLE = 'bulk-head-office';
const PAGE = '/bulk-orders/head-office';
const FROM = '/bulk-orders/marketing';

export class BulkHeadOfficePage1797700000000 implements MigrationInterface {
    name = 'BulkHeadOfficePage1797700000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            "INSERT INTO `roles` (`role_key`, `label`, `description`, `is_system`) SELECT ?, 'Bulk Orders: Head Office', 'Creates and sees Head office bulk orders in the Bulk Orders portal only', 0 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM `roles` WHERE `role_key` = ?)",
            [ROLE, ROLE],
        );
        await queryRunner.query(
            "INSERT INTO `page_permissions` (`role`, `page_slug`, `access_level`) SELECT ?, ?, 'editor' FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM `page_permissions` WHERE `role` = ? AND `page_slug` = ?)",
            [ROLE, PAGE, ROLE, PAGE],
        );
        await queryRunner.query(
            "INSERT INTO `page_permissions` (`role`, `page_slug`, `access_level`) SELECT s.`role`, ?, s.`access_level` FROM `page_permissions` s " +
            "WHERE s.`page_slug` = ? AND NOT EXISTS (SELECT 1 FROM `page_permissions` p WHERE p.`role` = s.`role` AND p.`page_slug` = ?)",
            [PAGE, FROM, PAGE],
        );
        await queryRunner.query(
            "INSERT INTO `user_page_permissions` (`user_id`, `page_slug`, `access_level`) SELECT s.`user_id`, ?, s.`access_level` FROM `user_page_permissions` s " +
            "WHERE s.`page_slug` = ? AND NOT EXISTS (SELECT 1 FROM `user_page_permissions` o WHERE o.`user_id` = s.`user_id` AND o.`page_slug` = ?)",
            [PAGE, FROM, PAGE],
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        const [{ n }] = await queryRunner.query("SELECT COUNT(*) n FROM `user_roles` WHERE `role` = ?", [ROLE]);
        if (Number(n) > 0) throw new Error(`${n} people still have the role ${ROLE}: change their role first`);
        await queryRunner.query("DELETE FROM `user_page_permissions` WHERE `page_slug` = ?", [PAGE]);
        await queryRunner.query("DELETE FROM `page_permissions` WHERE `page_slug` = ?", [PAGE]);
        await queryRunner.query("DELETE FROM `roles` WHERE `role_key` = ?", [ROLE]);
    }

}
