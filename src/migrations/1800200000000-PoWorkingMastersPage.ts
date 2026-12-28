import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Masters > PO Working Masters gets its own page key /masters/po-working (2026-12-28, PM POSTFG-64 item 5). Data only:
 * each role / person starts with the level they have on Open PO Working, where these masters were until now, so nobody
 * gains or loses them. Changing a rule still needs 'Open PO Working: rules & masters'. down() removes the page's rows.
 */
export class PoWorkingMastersPage1800200000000 implements MigrationInterface {
    name = 'PoWorkingMastersPage1800200000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        for (const [table, who] of [['page_permissions', 'role'], ['user_page_permissions', 'user_id']]) {
            await queryRunner.query(`INSERT IGNORE INTO \`${table}\` (\`${who}\`, \`page_slug\`, \`access_level\`) SELECT \`${who}\`, '/masters/po-working', \`access_level\` FROM \`${table}\` WHERE \`page_slug\` = '/operations/po-working'`);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("DELETE FROM `user_page_permissions` WHERE `page_slug` = '/masters/po-working'");
        await queryRunner.query("DELETE FROM `page_permissions` WHERE `page_slug` = '/masters/po-working'");
    }
}
