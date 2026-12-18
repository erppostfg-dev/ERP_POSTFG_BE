import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working rollout step A (2026-12-16, PRD 'Open PO Working: rollout improvements' section 1): planners edit a
 * PO's working / dispatch date. Own table only (nothing else changes):
 *   NEW opw_po_date_edits: one row per edit or reset (date NULL); is_current marks the one in force; rows never deleted.
 */
export class OpwPoDates1799200000000 implements MigrationInterface {
    name = 'OpwPoDates1799200000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_po_date_edits\` (\`id\` int NOT NULL AUTO_INCREMENT, \`po_uid\` int NOT NULL, \`po_number\` varchar(255) NOT NULL, \`field\` varchar(10) NOT NULL, \`date\` date NULL, \`deadline_at_edit\` date NULL, \`is_current\` tinyint NOT NULL DEFAULT 1, \`user_id\` int NULL, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), INDEX \`idx_opw_po_date_edits_po\` (\`po_uid\`, \`field\`, \`is_current\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_po_date_edits_po\` ON \`opw_po_date_edits\``);
        await queryRunner.query(`DROP TABLE \`opw_po_date_edits\``);
    }
}
