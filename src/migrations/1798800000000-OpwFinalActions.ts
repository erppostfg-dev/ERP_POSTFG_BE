import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Open PO Working step 7 (2026-12-07): final actions. ONE new table (own opw_* table; nothing else changes):
 * opw_final_actions = every planner decision on an open PO (Allocate / Hold / Cancel short qty / Recall / Appointment
 * change) with the engine's recommendation at that moment, override reason + remark; a new decision switches the old one
 * off (is_current 0), nothing is deleted. No FKs (po_uid / run_id pointers, as the engine tables).
 */
export class OpwFinalActions1798800000000 implements MigrationInterface {
    name = 'OpwFinalActions1798800000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`opw_final_actions\` (\`id\` int NOT NULL AUTO_INCREMENT, \`po_uid\` int NOT NULL, \`po_number\` varchar(255) NOT NULL, \`facility_code\` varchar(100) COLLATE utf8mb4_bin NULL, \`run_id\` int NULL, \`recommended\` varchar(30) NULL, \`recommended_text\` varchar(200) NULL, \`recommended_loss\` decimal(14,2) NULL, \`action\` varchar(30) NOT NULL, \`action_text\` varchar(200) NOT NULL, \`loss_value\` decimal(14,2) NULL, \`hold_until\` date NULL, \`recall_from\` varchar(100) NULL, \`appointment_date\` date NULL, \`is_override\` tinyint NOT NULL DEFAULT 0, \`reason\` varchar(100) NULL, \`remark\` varchar(1000) NULL, \`source\` varchar(20) NOT NULL, \`is_current\` tinyint NOT NULL DEFAULT 1, \`user_id\` int NULL, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), INDEX \`idx_opw_final_actions_po\` (\`po_uid\`, \`is_current\`), INDEX \`idx_opw_final_actions_created\` (\`created_at\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_opw_final_actions_created\` ON \`opw_final_actions\``);
        await queryRunner.query(`DROP INDEX \`idx_opw_final_actions_po\` ON \`opw_final_actions\``);
        await queryRunner.query(`DROP TABLE \`opw_final_actions\``);
    }
}
