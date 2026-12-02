import { MigrationInterface, QueryRunner } from "typeorm";
import { BulkDepartments1797800000000 } from "./1797800000000-BulkDepartments";

/*
 * Order type + brand -> Uniware channel (user 2026-12-02: "based on which order we are placing, not a dropdown";
 * Head office = the Marketing channels, as in Downloads/table.tsv). Replaces BulkDepartments (same day):
 *   - bulk_uniware_channels (department + use + brand) DROPPED, bulk_orders.department_code / channel_use DROPPED
 *     (checked before: 0 orders with a department on dev and prod);
 *   - NEW bulk_type_channels: one row per order type + brand; Institutional has none (our team types its channel).
 *     A new order type later = new rows, no code.
 * down() drops the new table and builds the BulkDepartments state again.
 */
const CHANNEL: Record<string, Record<string, string>> = {
    marketing: { mCaffeine: 'Marketing', HYPHEN: 'HYP_Marketing', 'Drip N Dip': 'DND_MARKETING' },
    head_office: { mCaffeine: 'Marketing', HYPHEN: 'HYP_Marketing', 'Drip N Dip': 'DND_MARKETING' },
};

export class BulkTypeChannels1797900000000 implements MigrationInterface {
    name = 'BulkTypeChannels1797900000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await new BulkDepartments1797800000000().down(queryRunner);
        await queryRunner.query("CREATE TABLE `bulk_type_channels` (`id` int NOT NULL AUTO_INCREMENT, `order_type` varchar(20) NOT NULL, `brand` varchar(100) NOT NULL, `uniware_channel` varchar(100) NOT NULL, `is_active` tinyint NOT NULL DEFAULT 1, `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), UNIQUE INDEX `uq_bulk_type_channel` (`order_type`, `brand`), PRIMARY KEY (`id`)) ENGINE=InnoDB");
        for (const [type, byBrand] of Object.entries(CHANNEL)) {
            for (const [brand, channel] of Object.entries(byBrand)) {
                await queryRunner.query("INSERT INTO `bulk_type_channels` (`order_type`, `brand`, `uniware_channel`) VALUES (?, ?, ?)", [type, brand, channel]);
            }
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("DROP TABLE `bulk_type_channels`");
        await new BulkDepartments1797800000000().up(queryRunner);
    }

}
