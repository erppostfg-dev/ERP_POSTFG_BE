import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Web Push (2026-12-16, backlog C14 option 2, constants/notices.ts NOTICES.PUSH): push_subscriptions = one row per
 * browser of a person that turned on pop-ups with POST FG closed. New table only; down() drops it.
 */

export class PushSubscriptions1799300000000 implements MigrationInterface {
    name = 'PushSubscriptions1799300000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE \`push_subscriptions\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`user_id\` int NOT NULL, \`app_key\` char(16) NOT NULL, \`endpoint_hash\` char(64) NOT NULL, \`endpoint\` varchar(1000) NOT NULL, \`p256dh\` varchar(200) NOT NULL, \`auth\` varchar(200) NOT NULL, \`user_agent\` varchar(300) NULL, \`fail_count\` int NOT NULL DEFAULT '0', \`last_error\` varchar(300) NULL, \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), INDEX \`idx_push_subscriptions_user\` (\`user_id\`), UNIQUE INDEX \`uq_push_subscriptions_endpoint\` (\`endpoint_hash\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX \`uq_push_subscriptions_endpoint\` ON \`push_subscriptions\``);
        await queryRunner.query(`DROP INDEX \`idx_push_subscriptions_user\` ON \`push_subscriptions\``);
        await queryRunner.query(`DROP TABLE \`push_subscriptions\``);
    }

}
