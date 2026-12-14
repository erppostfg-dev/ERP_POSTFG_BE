import { MigrationInterface, QueryRunner } from "typeorm";

/*
 * Shared master registry, Release A (2026-12-02, owner; ERP common masters merger, Desktop/ERP_Common_Merger). Written
 * by hand: the common_* tables are LOCAL copies in this schema, column for column the DDL of
 * erp-common-db/ddl/common_local_tables.sql (the Pre-FG copy matches the same file). A DB script later turns each into a
 * VIEW onto the same-named table in pep_erp, so the app code runs unchanged (entities/common.entities.ts, synchronize
 * false; modules/common/registry.ts). No foreign keys (pep_erp adds its own). Also:
 *   - master_skus.common_sku_id / master_facilities.common_facility_id (NULL until the row is registered), each unique;
 *   - uniware_sku_sync_runs: one row per Uniware Item Master -> SKU sync run (modules/uniware-sku-sync).
 * MySQL DDL is not transactional and the deploy runs migrations by itself, so every step checks first and the whole
 * up() can run again after a failure half-way. down() refuses once any common_* object is a VIEW (linked to pep_erp:
 * dropping it would break the link, and the data is pep_erp's); otherwise it drops what up() added.
 */
const COMMON = [
    'common_users', 'common_user_app_map', 'common_skus', 'common_facilities', 'common_facility_entities', 'common_brand_aliases', 'common_tax_class_map',
    'common_sku_uniware_details', 'history_details_skus',
];

const CREATE_COMMON = [
    `CREATE TABLE IF NOT EXISTS common_users (
  id          INT NOT NULL AUTO_INCREMENT,
  email       VARCHAR(100) NOT NULL COLLATE utf8mb4_0900_ai_ci,
  name        VARCHAR(100) NOT NULL,
  google_id   VARCHAR(255) NULL,
  created_at  DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at  DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_common_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    `CREATE TABLE IF NOT EXISTS common_user_app_map (
  app          ENUM('prefg','postfg') NOT NULL,
  app_user_id  INT NOT NULL,
  user_id      INT NOT NULL,
  created_at   DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (app, app_user_id),
  UNIQUE KEY uq_common_user_app_map_user (app, user_id),
  KEY idx_common_user_app_map_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    `CREATE TABLE IF NOT EXISTS common_skus (
  id                 BIGINT NOT NULL AUTO_INCREMENT,
  sku_code           VARCHAR(100) NOT NULL COLLATE utf8mb4_0900_ai_ci,
  product_name       VARCHAR(500) NULL,
  brand_id           INT NULL,
  mrp                DECIMAL(10,2) NULL,
  ean_code           VARCHAR(50) NULL,
  hsn_code           VARCHAR(50) NULL,
  gst_rate           DECIMAL(5,2) NULL,
  uniware_enabled    TINYINT(1) NULL,
  uniware_type       VARCHAR(20) NULL,
  uniware_category   VARCHAR(100) NULL,
  uniware_brand      VARCHAR(100) NULL,
  uniware_seen_at    DATETIME(6) NULL,
  prefg_has          TINYINT(1) NOT NULL DEFAULT 0,
  postfg_has         TINYINT(1) NOT NULL DEFAULT 0,
  created_by_app     ENUM('prefg','postfg','uniware','link') NOT NULL,
  created_at         DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at         DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_common_skus_code (sku_code),
  UNIQUE KEY uq_common_skus_ean (ean_code),
  KEY idx_common_skus_brand (brand_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    `CREATE TABLE IF NOT EXISTS common_facilities (
  id              INT NOT NULL AUTO_INCREMENT,
  code            VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  name            VARCHAR(255) NULL,
  prefg_has       TINYINT(1) NOT NULL DEFAULT 0,
  postfg_has      TINYINT(1) NOT NULL DEFAULT 0,
  created_by_app  ENUM('prefg','postfg','link') NOT NULL,
  created_at      DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at      DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_common_facilities_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    `CREATE TABLE IF NOT EXISTS common_facility_entities (
  id             INT NOT NULL AUTO_INCREMENT,
  facility_id    INT NOT NULL,
  entity_id      INT NOT NULL,
  state          VARCHAR(100) NULL,
  bill_to_gstin  VARCHAR(20) NULL,
  ship_to_gstin  VARCHAR(20) NULL,
  created_at     DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at     DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_common_facility_entities (facility_id, entity_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    // Uniware brand text -> master_brand.name. The ai_ci collation makes MCAFFEINE = mCaffeine = mcaffeine.
    `CREATE TABLE IF NOT EXISTS common_brand_aliases (
  alias       VARCHAR(100) NOT NULL COLLATE utf8mb4_0900_ai_ci,
  brand_name  VARCHAR(100) NOT NULL,
  PRIMARY KEY (alias)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    // Uniware "GST Tax Type Code" -> rate. Blank / unknown codes are not mapped (the ERP rate is kept).
    `CREATE TABLE IF NOT EXISTS common_tax_class_map (
  code      VARCHAR(30) NOT NULL COLLATE utf8mb4_0900_ai_ci,
  gst_rate  DECIMAL(5,2) NOT NULL,
  PRIMARY KEY (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    // Uniware catalog/itemType/get per registry SKU (2026-12-08, owner: "keep everything in the common db"): the Uniware
    // SKU sync writes it nightly; Uniware owns it. Same columns as pep_erp.common_sku_uniware_details.
    `CREATE TABLE IF NOT EXISTS common_sku_uniware_details (
  common_sku_id BIGINT NOT NULL,
  sku_code VARCHAR(100) NOT NULL,
  uniware_item_id BIGINT NULL,
  name VARCHAR(500) NULL, description TEXT NULL, brand VARCHAR(100) NULL,
  category_code VARCHAR(100) NULL, sku_category VARCHAR(100) NULL,
  type VARCHAR(20) NULL, sku_type VARCHAR(20) NULL, scan_type VARCHAR(20) NULL, enabled TINYINT(1) NULL,
  mrp DECIMAL(12,2) NULL, base_price DECIMAL(12,2) NULL, cost_price DECIMAL(12,2) NULL,
  ean VARCHAR(100) NULL, upc VARCHAR(100) NULL, isbn VARCHAR(100) NULL, scan_identifier VARCHAR(100) NULL,
  hsn_code VARCHAR(50) NULL, gst_tax_type_code VARCHAR(50) NULL, tax_type_code VARCHAR(50) NULL,
  length_mm DECIMAL(10,2) NULL, width_mm DECIMAL(10,2) NULL, height_mm DECIMAL(10,2) NULL, weight_g DECIMAL(12,3) NULL,
  color VARCHAR(100) NULL, size VARCHAR(100) NULL,
  shelf_life_days INT NULL, expirable TINYINT(1) NULL, determine_expiry_from VARCHAR(50) NULL,
  grn_expiry_tolerance INT NULL, dispatch_expiry_tolerance INT NULL, return_expiry_tolerance INT NULL,
  batch_group_code VARCHAR(50) NULL, min_order_size INT NULL,
  fragile TINYINT(1) NULL, dangerous_good TINYINT(1) NULL, kit_sku TINYINT(1) NULL,
  components JSON NULL, custom_fields JSON NULL, tags JSON NULL,
  item_json JSON NOT NULL,
  fetched_at DATETIME(6) NOT NULL,
  PRIMARY KEY (common_sku_id),
  UNIQUE KEY uq_cud_sku_code (sku_code),
  CONSTRAINT fk_cud_common_sku FOREIGN KEY (common_sku_id) REFERENCES common_skus (id) ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='Full Uniware catalog/itemType/get per registry SKU (read-only copy; Uniware owns it)'`,
    // One row per SKU event (2026-12-14, owner): when the sync added a SKU and what changed when, by which run. The
    // Uniware sync (Post-FG) and Pre-FG's import write it; the Control Tower reads it.
    `CREATE TABLE IF NOT EXISTS history_details_skus (
  id            BIGINT NOT NULL AUTO_INCREMENT,
  sku_code      VARCHAR(100) NOT NULL,
  common_sku_id BIGINT NULL,
  happened_at   DATETIME(6) NOT NULL,
  source        VARCHAR(30) NOT NULL,
  run_id        INT NULL,
  target        VARCHAR(20) NOT NULL,
  action        VARCHAR(20) NOT NULL,
  field         VARCHAR(64) NULL,
  old_value     VARCHAR(1000) NULL,
  new_value     VARCHAR(1000) NULL,
  PRIMARY KEY (id),
  KEY idx_csa_code_at (sku_code, happened_at),
  KEY idx_csa_at (happened_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='SKU events: added / changed / activated / deactivated, by source and run'`,
];

// Seeds (owner decisions 01/02-12-2026). INSERT IGNORE keeps re-runs harmless.
const SEEDS = [
    `INSERT IGNORE INTO common_brand_aliases (alias, brand_name) VALUES
  ('mCaffeine','mCaffeine'), ('MCAFFEIENE','mCaffeine'), ('Mcaffiene','mCaffeine'),
  ('Shades','mCaffeine'), ('MCAFFEINE SHADES','mCaffeine'),
  ('Hyphen','Hyphen'),
  ('Fien','Fien'), ('FEIN','Fien'), ('FIEN by mCaffeine','Fien'),
  ('DND','DND'), ('Drip N Dip','DND')`,
    `INSERT IGNORE INTO common_tax_class_map (code, gst_rate) VALUES
  ('18', 18.00), ('05', 5.00), ('5', 5.00), ('12', 12.00), ('3', 3.00), ('03', 3.00),
  ('GST2_5', 2.50), ('DEFAULT_GST', 18.00)`,
];

const CREATE_RUNS = "CREATE TABLE IF NOT EXISTS `uniware_sku_sync_runs` (`id` int NOT NULL AUTO_INCREMENT, `mode` enum ('report', 'apply') NOT NULL, `status` enum ('running', 'succeeded', 'failed') NOT NULL DEFAULT 'running', `triggered_by` varchar(150) NOT NULL, `database_name` varchar(64) NOT NULL, `started_at` datetime NOT NULL, `finished_at` datetime NULL, `summary` json NULL, `report` json NULL, `error` varchar(1000) NULL, INDEX `idx_uniware_sku_sync_runs_started` (`started_at`), PRIMARY KEY (`id`)) ENGINE=InnoDB";

/** [table, column, type, unique index] added to an existing master table. */
const LINKS: [string, string, string, string][] = [
    ['master_skus', 'common_sku_id', 'bigint NULL', 'uq_master_skus_common_sku'],
    ['master_facilities', 'common_facility_id', 'int NULL', 'uq_master_facilities_common_facility'],
];

const hasColumn = async (q: QueryRunner, table: string, column: string): Promise<boolean> =>
    ((await q.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column])) as unknown[]).length > 0;
const hasIndex = async (q: QueryRunner, table: string, index: string): Promise<boolean> =>
    ((await q.query('SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [table, index])) as unknown[]).length > 0;

export class CommonRegistry1798100000000 implements MigrationInterface {
    name = 'CommonRegistry1798100000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        for (const sql of CREATE_COMMON) await queryRunner.query(sql);
        for (const sql of SEEDS) await queryRunner.query(sql);
        for (const [table, column, type, index] of LINKS) {
            if (!(await hasColumn(queryRunner, table, column))) await queryRunner.query(`ALTER TABLE \`${table}\` ADD \`${column}\` ${type}`);
            if (!(await hasIndex(queryRunner, table, index))) await queryRunner.query(`ALTER TABLE \`${table}\` ADD UNIQUE INDEX \`${index}\` (\`${column}\`)`);
        }
        await queryRunner.query(CREATE_RUNS);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        const views = (await queryRunner.query(
            `SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'VIEW' AND TABLE_NAME IN (${COMMON.map(() => '?').join(', ')})`,
            COMMON,
        )) as { t: string }[];
        if (views.length) {
            throw new Error(`CommonRegistry down() refused: ${views.map((v) => v.t).join(', ')} are views onto pep_erp (linked). Unlink with the erp-common-db scripts first.`);
        }
        await queryRunner.query('DROP TABLE IF EXISTS `uniware_sku_sync_runs`');
        for (const [table, column, , index] of LINKS) {
            if (await hasIndex(queryRunner, table, index)) await queryRunner.query(`ALTER TABLE \`${table}\` DROP INDEX \`${index}\``);
            if (await hasColumn(queryRunner, table, column)) await queryRunner.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
        }
        for (const t of [...COMMON].reverse()) await queryRunner.query(`DROP TABLE IF EXISTS \`${t}\``);
    }

}
