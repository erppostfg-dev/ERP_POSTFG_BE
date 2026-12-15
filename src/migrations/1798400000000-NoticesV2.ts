import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Notices v2 (2026-12-09, user: "send by roles and by teams, mentions, sound, names only, bigger; important + email if
 * urgent; seen by; how long it stays; take back"):
 *   - notices: to_roles / to_teams / to_users / mentions (JSON, NULL = not used), important, email_wanted, emailed_at,
 *     expires_at (old rows: created_at + 2 days, as before; NULL allowed = 2 days, so the old code still running on the
 *     server until its deploy keeps inserting notices) + its index;
 *   - notice_reads: one row per person per notice opened (gone with the notice).
 * Adds only; down() removes them.
 */

export class NoticesV21798400000000 implements MigrationInterface {
    name = 'NoticesV21798400000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`notices\` ADD \`to_roles\` json NULL`);
        await queryRunner.query(`ALTER TABLE \`notices\` ADD \`to_teams\` json NULL`);
        await queryRunner.query(`ALTER TABLE \`notices\` ADD \`to_users\` json NULL`);
        await queryRunner.query(`ALTER TABLE \`notices\` ADD \`mentions\` json NULL`);
        await queryRunner.query(`ALTER TABLE \`notices\` ADD \`important\` tinyint NOT NULL DEFAULT 0`);
        await queryRunner.query(`ALTER TABLE \`notices\` ADD \`email_wanted\` tinyint NOT NULL DEFAULT 0`);
        await queryRunner.query(`ALTER TABLE \`notices\` ADD \`emailed_at\` datetime(6) NULL`);
        await queryRunner.query(`ALTER TABLE \`notices\` ADD \`expires_at\` datetime(6) NULL`);
        await queryRunner.query(`UPDATE \`notices\` SET \`expires_at\` = \`created_at\` + INTERVAL 2 DAY`);
        await queryRunner.query(`CREATE INDEX \`idx_notices_expires\` ON \`notices\` (\`expires_at\`)`);
        await queryRunner.query(`CREATE TABLE \`notice_reads\` (\`notice_id\` bigint NOT NULL, \`user_id\` int NOT NULL, \`read_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), INDEX \`idx_notice_reads_user\` (\`user_id\`), PRIMARY KEY (\`notice_id\`, \`user_id\`)) ENGINE=InnoDB`);
        await queryRunner.query(`ALTER TABLE \`notice_reads\` ADD CONSTRAINT \`fk_notice_reads_notice\` FOREIGN KEY (\`notice_id\`) REFERENCES \`notices\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`notice_reads\` DROP FOREIGN KEY \`fk_notice_reads_notice\``);
        await queryRunner.query(`DROP INDEX \`idx_notice_reads_user\` ON \`notice_reads\``);
        await queryRunner.query(`DROP TABLE \`notice_reads\``);
        await queryRunner.query(`DROP INDEX \`idx_notices_expires\` ON \`notices\``);
        await queryRunner.query(`ALTER TABLE \`notices\` DROP COLUMN \`expires_at\``);
        await queryRunner.query(`ALTER TABLE \`notices\` DROP COLUMN \`emailed_at\``);
        await queryRunner.query(`ALTER TABLE \`notices\` DROP COLUMN \`email_wanted\``);
        await queryRunner.query(`ALTER TABLE \`notices\` DROP COLUMN \`important\``);
        await queryRunner.query(`ALTER TABLE \`notices\` DROP COLUMN \`mentions\``);
        await queryRunner.query(`ALTER TABLE \`notices\` DROP COLUMN \`to_users\``);
        await queryRunner.query(`ALTER TABLE \`notices\` DROP COLUMN \`to_teams\``);
        await queryRunner.query(`ALTER TABLE \`notices\` DROP COLUMN \`to_roles\``);
    }

}
