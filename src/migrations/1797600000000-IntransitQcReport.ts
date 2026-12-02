import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * The quick-commerce / B2B report (2026-12-02, user): intransit_runs.kind gains 'qc_report' for its builds. down() takes
 * it out again (it fails while 'qc_report' runs exist - delete those first).
 */

export class IntransitQcReport1797600000000 implements MigrationInterface {
    name = 'IntransitQcReport1797600000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`intransit_runs\` MODIFY \`kind\` enum ('report', 'amazon', 'uniware', 'flipkart', 'myntra', 'qc_report') NOT NULL`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`intransit_runs\` MODIFY \`kind\` enum ('report', 'amazon', 'uniware', 'flipkart', 'myntra') NOT NULL`);
    }

}
