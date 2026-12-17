import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Cancel / re-punch a sale order from POST FG (2026-12-16, constants/so-actions.ts): new table uniware_cancels = one row
 * per approved Cancel / Re-punch (the old code to cancel in Uniware, by the API or by hand, and how it was confirmed).
 * Nothing else changes. down() drops it.
 */

export class SoCancels1799100000000 implements MigrationInterface {
    name = 'SoCancels1799100000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`uniware_cancels\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`upload_id\` bigint NOT NULL, \`po_uid\` bigint NOT NULL, \`submission_id\` bigint NOT NULL, \`action\` enum ('cancel', 'repunch') NOT NULL, \`sale_order_code\` varchar(45) NOT NULL, \`new_code\` varchar(45) NULL, \`facility\` varchar(100) NULL, \`status\` enum ('queued', 'cancelling', 'by_hand', 'cancelled', 'not_needed') NOT NULL DEFAULT 'by_hand', \`how\` enum ('api', 'seen_in_uniware', 'ticked_by_hand') NULL, \`attempts\` int NOT NULL DEFAULT '0', \`error\` text NULL, \`requested_by\` int NOT NULL, \`requested_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`cancelled_by\` int NULL, \`cancelled_at\` datetime(6) NULL, \`checked_at\` datetime(6) NULL, INDEX \`idx_uniware_cancels_status\` (\`status\`, \`id\`), INDEX \`idx_uniware_cancels_upload\` (\`upload_id\`, \`id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`idx_uniware_cancels_upload\` ON \`uniware_cancels\``);
        await queryRunner.query(`DROP INDEX \`idx_uniware_cancels_status\` ON \`uniware_cancels\``);
        await queryRunner.query(`DROP TABLE \`uniware_cancels\``);
    }

}
