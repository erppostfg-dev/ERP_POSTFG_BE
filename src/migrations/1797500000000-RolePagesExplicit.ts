import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Every page keeps its OWN access row (2026-12-02, user: "if I add a new tab, give the hidden to everyone and only the
 * developer gets the access"). From this version a page with no row for a role = Hidden; it no longer borrows its
 * section's level (access.service rule 3). So that nobody gains or loses anything on the day, this writes each level
 * that was BORROWED until now as the page's own row:
 *   - per role: a page with no row of its own gets the role's section row level (roles without a section row get
 *     nothing: Hidden before, Hidden after);
 *   - per person (user_page_permissions, 0 rows on dev / prod today): a section override is copied to a page only
 *     where the person has no own row AND none of their roles has a row for the page (the old order: own page, roles'
 *     page, own section, roles' section).
 * The page list is FROZEN here (the pages of 2026-12-02); a page added later starts Hidden by design. Data only.
 * down() does nothing on purpose: an own row equal to the borrowed level gives the previous code the same answer.
 */

const PAGES_BY_SECTION: Record<string, string[]> = {
    '/masters': ['/masters/pep-skus', '/masters/channel-skus', '/masters/channel-customers', '/masters/channel-locations', '/masters/warehouses', '/masters/transfer-routes'],
    '/operations': ['/operations/po-review', '/operations/po-overview', '/operations/po-working', '/operations/d2c-transfers', '/operations/amazon-inbound', '/operations/analytics'],
    '/planning': ['/planning/inventory', '/planning/intransit-stock', '/planning/drr-aging', '/planning/analytics'],
    '/bulk-orders': ['/bulk-orders/marketing', '/bulk-orders/institutional', '/bulk-orders/approve'],
};

export class RolePagesExplicit1797500000000 implements MigrationInterface {
    name = 'RolePagesExplicit1797500000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        for (const [section, pages] of Object.entries(PAGES_BY_SECTION)) {
            for (const page of pages) {
                await queryRunner.query(
                    "INSERT INTO `page_permissions` (`role`, `page_slug`, `access_level`) SELECT s.`role`, ?, s.`access_level` FROM `page_permissions` s " +
                    "WHERE s.`page_slug` = ? AND NOT EXISTS (SELECT 1 FROM `page_permissions` p WHERE p.`role` = s.`role` AND p.`page_slug` = ?)",
                    [page, section, page],
                );
                await queryRunner.query(
                    "INSERT INTO `user_page_permissions` (`user_id`, `page_slug`, `access_level`) SELECT s.`user_id`, ?, s.`access_level` FROM `user_page_permissions` s " +
                    "WHERE s.`page_slug` = ? " +
                    "AND NOT EXISTS (SELECT 1 FROM `user_page_permissions` o WHERE o.`user_id` = s.`user_id` AND o.`page_slug` = ?) " +
                    "AND NOT EXISTS (SELECT 1 FROM `user_roles` ur JOIN `page_permissions` p ON p.`role` = ur.`role` AND p.`page_slug` = ? WHERE ur.`user_id` = s.`user_id`)",
                    [page, section, page, page],
                );
            }
        }
    }

    public async down(): Promise<void> {
        // nothing: see the note above
    }

}
