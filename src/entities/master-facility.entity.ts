import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { MASTER_SOURCE, MasterSource, TABLES } from '../constants/db';

/**
 * master_facilities: our dispatch warehouses, one row per Uniware facility (PEPIMS facility_masters + the Warehouses
 * screen's fields). details_channels.facility_id and master_purchase_orders.facilityId link here.
 * code is CASE-SENSITIVE (utf8mb4_bin): upper and lower case are different warehouses, capitals = the main warehouse,
 * lower / mixed case = its child (user, 2026-10-14), e.g. MUM_WAREHOUSE2 (main) and MUM_Warehouse2 (child).
 * parent_facility_id = the main warehouse of a child. Other spellings of the SAME code (typos) go in aliases.
 * Rows are never deleted: is_active = false; source tells where a row came from (masters:load).
 */
@Entity({ name: TABLES.MASTER_FACILITIES })
@Index('uq_master_facilities_code', ['code'], { unique: true })
@Index('uq_master_facilities_common_facility', ['commonFacilityId'], { unique: true })
export class MasterFacility {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** The Uniware facility code (e.g. MUM_WAREHOUSE2): written to the Uniware CSV. */
  @Column({ name: 'code', type: 'varchar', length: 100, collation: 'utf8mb4_bin' })
  code: string;

  /** The main warehouse of a child warehouse; null = a main warehouse. */
  @Column({ name: 'parent_facility_id', type: 'int', nullable: true })
  parentFacilityId: number | null;

  /** Other spellings found in the data (e.g. ["MUM_Warehouse2"]): masters:link matches them to this row. */
  @Column({ name: 'aliases', type: 'json', nullable: true })
  aliases: string[] | null;

  @Column({ name: 'name', type: 'varchar', length: 255, nullable: true })
  name: string | null;

  /** Legal entity that owns the stock (PEP, KREATIVE): text until the real list is known. */
  @Column({ name: 'entity', type: 'varchar', length: 100, nullable: true })
  entity: string | null;

  /** City the courier picks up from (PEPIMS pickupLocation): the "from" of master_courier_rates. */
  @Column({ name: 'pickup_location', type: 'varchar', length: 100, nullable: true })
  pickupLocation: string | null;

  @Column({ name: 'state', type: 'varchar', length: 100, nullable: true })
  state: string | null;

  /** MWH / CWH: text until the real list is known. */
  @Column({ name: 'facility_type', type: 'varchar', length: 50, nullable: true })
  facilityType: string | null;

  @Column({ name: 'bill_to_gstin', type: 'varchar', length: 20, nullable: true })
  billToGstin: string | null;

  @Column({ name: 'ship_to_gstin', type: 'varchar', length: 20, nullable: true })
  shipToGstin: string | null;

  @Column({ name: 'remarks', type: 'text', nullable: true })
  remarks: string | null;

  /** In-transit Stock (2026-10-22): the report's stock bucket (GGNMWH, MUMMWH, D2C, DarkStore, Return ...); null = not stock. */
  @Column({ name: 'intransit_group', type: 'varchar', length: 50, nullable: true })
  intransitGroup: string | null;

  /** Its channel type in the report (MWH, D2C, DarkStore, Return). */
  @Column({ name: 'intransit_type', type: 'varchar', length: 50, nullable: true })
  intransitType: string | null;

  /** In-transit (2026-11-02): 'both' = its open POs also count as in transit, 'soh' = stock on hand only (STOCK_FEEDS); null = its bucket's default. */
  @Column({ name: 'intransit_feed', type: 'varchar', length: 20, nullable: true })
  intransitFeed: string | null;

  /** In-transit (2026-11-02): which Inventory Snapshot columns make its SOH (STOCK_FORMULAS key); null = its bucket's default. */
  @Column({ name: 'stock_formula', type: 'varchar', length: 40, nullable: true })
  stockFormula: string | null;

  /** In-transit (2026-10-26): the Uniware fetch exports this facility (once per export); replaces .env UNIWARE_FACILITY. */
  @Column({ name: 'uniware_export', type: 'boolean', default: false })
  uniwareExport: boolean;

  /** D2C internal transfers (2026-11-03): may send / receive transfers (Masters > Warehouses); 0 for every row at first. */
  @Column({ name: 'allow_internal_transfer', type: 'boolean', default: false })
  allowInternalTransfer: boolean;

  // D2C Uniware vendor / customer codes are per route (d2c_transfer_routes), not per facility (2026-11-03)

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  /**
   * Shared registry (2026-12-02, migration CommonRegistry): common_facilities.id of this code (no FK: common_facilities
   * becomes a view onto pep_erp). Set when the row is added (modules/common/registry.ts ensureCommonFacility); NULL = not
   * registered yet.
   */
  @Column({ name: 'common_facility_id', type: 'int', nullable: true })
  commonFacilityId: number | null;

  @Column({ name: 'source', type: 'enum', enum: Object.values(MASTER_SOURCE), default: MASTER_SOURCE.MANUAL })
  source: MasterSource;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;

  /** fk_master_facilities_parent: a main warehouse with children cannot be deleted. */
  @ManyToOne(() => MasterFacility, { nullable: true, onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'parent_facility_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_master_facilities_parent' })
  parent: MasterFacility | null;
}
