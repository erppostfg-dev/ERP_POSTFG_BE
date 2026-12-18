import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * D2C Repunching (2026-12-17, PM Aadya; Abhiraj's Repunch Console rebuilt inside POST_FG). Data only, no table change:
 *   - role d2c-logistics "D2C Logistics" = Editor on the D2C Repunching section, Rapid Repunch hidden;
 *   - role d2c-logistics-rapid "D2C Logistics: Rapid" = the same + Rapid Repunch + special permission d2c-repunch:rapid;
 *   - admin = Editor on the 6 new pages (developer has every page anyway: FULL_ACCESS_ROLES). Nobody else gains anything.
 * Same values as constants/users.ts ROLE_CATALOG. down(): refused while a person still has one of the roles.
 */
const PAGES = ['/d2c-repunch', '/d2c-repunch/analytics', '/d2c-repunch/explorer', '/d2c-repunch/engine', '/d2c-repunch/rapid', '/d2c-repunch/runs'];
const RAPID_PAGE = '/d2c-repunch/rapid';
const RAPID_CAPABILITY = 'd2c-repunch:rapid';
const ROLES: [string, string, string][] = [
    ['d2c-logistics', 'D2C Logistics', 'Uses D2C Repunching only: analytics, lookup, repunch engine, run monitor'],
    ['d2c-logistics-rapid', 'D2C Logistics: Rapid', 'D2C Logistics + Rapid Repunch (one list date for a whole paste, cooldown can be switched off)'],
];

export class D2cRepunchAccess1799500000000 implements MigrationInterface {
    name = 'D2cRepunchAccess1799500000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        const grant = (role: string, page: string, level: string) => queryRunner.query(
            "INSERT INTO `page_permissions` (`role`, `page_slug`, `access_level`) SELECT ?, ?, ? FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM `page_permissions` WHERE `role` = ? AND `page_slug` = ?)",
            [role, page, level, role, page],
        );
        for (const [key, label, description] of ROLES) {
            await queryRunner.query(
                "INSERT INTO `roles` (`role_key`, `label`, `description`, `is_system`) SELECT ?, ?, ?, 0 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM `roles` WHERE `role_key` = ?)",
                [key, label, description, key],
            );
        }
        for (const page of PAGES) {
            await grant('d2c-logistics', page, page === RAPID_PAGE ? 'none' : 'editor');
            await grant('d2c-logistics-rapid', page, 'editor');
            await grant('admin', page, 'editor');
        }
        await grant('d2c-logistics-rapid', RAPID_CAPABILITY, 'editor');
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        const keys = ROLES.map(([k]) => k);
        const [{ n }] = await queryRunner.query("SELECT COUNT(*) n FROM `user_roles` WHERE `role` IN (?, ?)", keys);
        if (Number(n) > 0) throw new Error(`${n} people still have a D2C Logistics role: change their role first`);
        await queryRunner.query("DELETE FROM `user_page_permissions` WHERE `page_slug` IN (?) OR `page_slug` = ?", [PAGES, RAPID_CAPABILITY]);
        await queryRunner.query("DELETE FROM `page_permissions` WHERE `page_slug` IN (?) OR `page_slug` = ?", [PAGES, RAPID_CAPABILITY]);
        await queryRunner.query("DELETE FROM `roles` WHERE `role_key` IN (?, ?)", keys);
    }

}
