import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Department + use -> Uniware channel for Marketing / Head office bulk orders (2026-12-02, user: Downloads/table.tsv).
 *   - table bulk_uniware_channels: department code / name, use (marketing / compensation), brand (PEP SKU master
 *     brand_name), Uniware channel; one row per department + use + brand; filled with the 24 rows of the user's table
 *     (DND = the master brand "Drip N Dip"); Compensation only for CLS and D2C, as in the table;
 *   - bulk_orders.department_code + channel_use (NULL on every older order).
 * The order form asks for the department + use; our team's Create sale order panel fills the Uniware channel from it.
 */
const DEPARTMENTS: [string, string][] = [
    ['OTH', 'Head Office / Others'], ['SCM', 'Supply Chain'], ['CLS', 'CLS Team'], ['ORM', 'ORM / Product Satisfaction Team'],
    ['MKT', 'Marketing'], ['D2C', 'D2C - Supply Chain'],
];
const CHANNEL: Record<string, Record<string, string>> = {
    marketing: { mCaffeine: 'Marketing', HYPHEN: 'HYP_Marketing', 'Drip N Dip': 'DND_MARKETING' },
    compensation: { mCaffeine: 'Compensation', HYPHEN: 'HYP_COMPENSATION', 'Drip N Dip': 'DND_COMPENSATION' },
};
const COMPENSATION_DEPARTMENTS = ['CLS', 'D2C'];

export class BulkDepartments1797800000000 implements MigrationInterface {
    name = 'BulkDepartments1797800000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("CREATE TABLE `bulk_uniware_channels` (`id` int NOT NULL AUTO_INCREMENT, `department_code` varchar(10) NOT NULL, `department_name` varchar(100) NOT NULL, `channel_use` varchar(20) NOT NULL, `brand` varchar(100) NOT NULL, `uniware_channel` varchar(100) NOT NULL, `is_active` tinyint NOT NULL DEFAULT 1, `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), UNIQUE INDEX `uq_bulk_uniware_channel` (`department_code`, `channel_use`, `brand`), PRIMARY KEY (`id`)) ENGINE=InnoDB");
        await queryRunner.query("ALTER TABLE `bulk_orders` ADD `department_code` varchar(10) NULL");
        await queryRunner.query("ALTER TABLE `bulk_orders` ADD `channel_use` varchar(20) NULL");
        for (const [code, name] of DEPARTMENTS) {
            for (const [use, byBrand] of Object.entries(CHANNEL)) {
                if (use === 'compensation' && !COMPENSATION_DEPARTMENTS.includes(code)) continue;
                for (const [brand, channel] of Object.entries(byBrand)) {
                    await queryRunner.query(
                        "INSERT INTO `bulk_uniware_channels` (`department_code`, `department_name`, `channel_use`, `brand`, `uniware_channel`) VALUES (?, ?, ?, ?, ?)",
                        [code, name, use, brand, channel],
                    );
                }
            }
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("ALTER TABLE `bulk_orders` DROP COLUMN `channel_use`");
        await queryRunner.query("ALTER TABLE `bulk_orders` DROP COLUMN `department_code`");
        await queryRunner.query("DROP TABLE `bulk_uniware_channels`");
    }

}
