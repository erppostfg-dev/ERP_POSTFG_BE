import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working rollout item 7, planning team (2026-12-17, user: "send a mail to the planning team ... they'll prepare
 * those things; no need of manufacturer; they open a link to POST_FG and add there"). Same table, new columns only:
 *   opw_mfg_requests.manufacturer -> NULL allowed (new requests leave it empty; old rows keep theirs)
 *   + mailed_at (sent to planning by email; null = waiting for the next summary), planning_status (planned | cannot),
 *     planned_date / planned_qty (the engine counts these instead of needed-by / qty), planning_note, replied_by / _at
 *   + index (status, mailed_at) for the summary email.
 */
export class OpwPlanningRequests1799400000000 implements MigrationInterface {
    name = 'OpwPlanningRequests1799400000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`opw_mfg_requests\` MODIFY \`manufacturer\` varchar(255) NULL`);
        await queryRunner.query(`ALTER TABLE \`opw_mfg_requests\` ADD \`mailed_at\` datetime(6) NULL, ADD \`planning_status\` varchar(20) NULL, ADD \`planned_date\` date NULL, ADD \`planned_qty\` int NULL, ADD \`planning_note\` varchar(500) NULL, ADD \`replied_by\` int NULL, ADD \`replied_at\` datetime(6) NULL`);
        await queryRunner.query(`CREATE INDEX \`idx_opw_mfg_requests_mail\` ON \`opw_mfg_requests\` (\`status\`, \`mailed_at\`)`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_mfg_requests_mail\` ON \`opw_mfg_requests\``);
        await queryRunner.query(`ALTER TABLE \`opw_mfg_requests\` DROP COLUMN \`replied_at\`, DROP COLUMN \`replied_by\`, DROP COLUMN \`planning_note\`, DROP COLUMN \`planned_qty\`, DROP COLUMN \`planned_date\`, DROP COLUMN \`planning_status\`, DROP COLUMN \`mailed_at\``);
        await queryRunner.query(`UPDATE \`opw_mfg_requests\` SET \`manufacturer\` = '' WHERE \`manufacturer\` IS NULL`);
        await queryRunner.query(`ALTER TABLE \`opw_mfg_requests\` MODIFY \`manufacturer\` varchar(255) NOT NULL`);
    }
}
