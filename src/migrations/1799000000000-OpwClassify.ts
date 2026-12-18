import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working (2026-12-15, the PO working board): Critical / Priority / Normal + projected appointments.
 * Own opw_* tables only (nothing else changes):
 *   opw_channel_rules + delivery_type (Drop-in / Pickup) + assume_appointment_days (a PO with no appointment = PO date + days)
 *   NEW opw_po_escalations: a planner escalates an open PO (= Priority) or takes it back; rows never deleted (is_current).
 */
export class OpwClassify1799000000000 implements MigrationInterface {
    name = 'OpwClassify1799000000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`opw_channel_rules\` ADD \`delivery_type\` varchar(10) NULL`);
        await queryRunner.query(`ALTER TABLE \`opw_channel_rules\` ADD \`assume_appointment_days\` smallint NULL`);
        await queryRunner.query(`CREATE TABLE \`opw_po_escalations\` (\`id\` int NOT NULL AUTO_INCREMENT, \`po_uid\` int NOT NULL, \`po_number\` varchar(255) NOT NULL, \`escalated\` tinyint NOT NULL, \`note\` varchar(500) NOT NULL, \`is_current\` tinyint NOT NULL DEFAULT 1, \`user_id\` int NULL, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), INDEX \`idx_opw_po_escalations_po\` (\`po_uid\`, \`is_current\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_po_escalations_po\` ON \`opw_po_escalations\``);
        await queryRunner.query(`DROP TABLE \`opw_po_escalations\``);
        await queryRunner.query(`ALTER TABLE \`opw_channel_rules\` DROP COLUMN \`assume_appointment_days\``);
        await queryRunner.query(`ALTER TABLE \`opw_channel_rules\` DROP COLUMN \`delivery_type\``);
    }
}
