import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { TABLES } from '../constants/db';
import { MasterChannel } from './master-channel.entity';
import { MasterFacility } from './master-facility.entity';
import { MasterSku } from './master-sku.entity';

/*
 * Open PO Working masters (2026-12-02, step 1; constants/po-working.ts). NEW tables only: they point at the existing
 * masters by id (foreign keys RESTRICT: a channel / warehouse / SKU with a row here cannot be deleted; we never delete,
 * we switch off). Nothing existing is changed; migration down() drops them. Rows are never deleted (is_active).
 * Every change is logged in opw_change_logs (own log: master_change_logs.master_type is a fixed ENUM).
 */

/** How a channel's POs are worked: PO type (stock order), priority inside the type, closing TAT, channel group. */
@Entity({ name: TABLES.OPW_CHANNEL_RULES })
@Index('uq_opw_channel_rules_channel', ['channelId'], { unique: true })
export class OpwChannelRule {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'channel_id', type: 'int' })
  channelId: number;

  /** B2B / B2C / D2C (OPW_PO_TYPES); empty = not set (the engine shows the channel as "rules missing"). */
  @Column({ name: 'po_type', type: 'varchar', length: 3, nullable: true })
  poType: string | null;

  /** 1 = first inside its PO type. */
  @Column({ name: 'priority', type: 'tinyint', nullable: true })
  priority: number | null;

  /** Days the channel gives us to close (dispatch) a PO. */
  @Column({ name: 'closing_tat_days', type: 'smallint', nullable: true })
  closingTatDays: number | null;

  /** The planners' channel group (Quick-commerce, Offline, Website, ...): Table capacity counts work per group. */
  @Column({ name: 'channel_group', type: 'varchar', length: 50, nullable: true })
  channelGroup: string | null;

  /** Step 4 (2026-12-07): below this fill % the channel cancels the WHOLE PO (empty = not set: no minimum, flagged). */
  @Column({ name: 'min_fill_pct', type: 'tinyint', nullable: true })
  minFillPct: number | null;

  /** Step 4: does the channel take a partial dispatch (empty = not set: taken as yes, flagged). */
  @Column({ name: 'partial_allowed', type: 'boolean', nullable: true })
  partialAllowed: boolean | null;

  /** Board 2026-12-15: Drop-in / Pickup (OPW_DELIVERY_TYPES); empty = Drop-in. */
  @Column({ name: 'delivery_type', type: 'varchar', length: 10, nullable: true })
  deliveryType: string | null;

  /** Board 2026-12-15: a PO with no appointment gets PO date + these days as a projected appointment (empty = closing TAT). */
  @Column({ name: 'assume_appointment_days', type: 'smallint', nullable: true })
  assumeAppointmentDays: number | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;

  @ManyToOne(() => MasterChannel, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'channel_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_channel_rules_channel' })
  channel?: MasterChannel;
}

/** A warehouse in Open PO Working: its zone and packing capacity. */
@Entity({ name: TABLES.OPW_WAREHOUSES })
@Index('uq_opw_warehouses_facility', ['facilityId'], { unique: true })
export class OpwWarehouse {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'facility_id', type: 'int' })
  facilityId: number;

  @Column({ name: 'packing_tables', type: 'smallint', nullable: true })
  packingTables: number | null;

  /** Units one table packs in a day. */
  @Column({ name: 'units_per_table_day', type: 'int', nullable: true })
  unitsPerTableDay: number | null;

  /** Step 4: days between packing and dispatch (empty = not set: 0, flagged). */
  @Column({ name: 'buffer_days', type: 'smallint', nullable: true })
  bufferDays: number | null;

  /** Step 4: days until stock waiting for putaway / arriving can be picked (empty = not set: 0, flagged). */
  @Column({ name: 'putaway_days', type: 'smallint', nullable: true })
  putawayDays: number | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;

  @ManyToOne(() => MasterFacility, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'facility_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_warehouses_facility' })
  facility?: MasterFacility;
}

/**
 * A rate city = logistics' TAT destination (Chennai, Pune, Rest of South ...; tat_master.xlsx "RATES CITY"). The name is
 * the key (locked after Add, never deleted): lanes / pincodes / cities carry it as text, the service checks it exists.
 */
@Entity({ name: TABLES.OPW_RATE_CITIES })
@Index('uq_opw_rate_cities_name', ['name'], { unique: true })
export class OpwRateCity {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'name', type: 'varchar', length: 50 })
  name: string;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}

/** A lane: warehouse -> rate city, days per mode (empty = that mode is not used on the lane). */
@Entity({ name: TABLES.OPW_LANES })
@Index('uq_opw_lanes_facility_rate_city', ['facilityId', 'rateCity'], { unique: true })
export class OpwLane {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'facility_id', type: 'int' })
  facilityId: number;

  @Column({ name: 'rate_city', type: 'varchar', length: 50 })
  rateCity: string;

  @Column({ name: 'ptl_days', type: 'smallint', nullable: true })
  ptlDays: number | null;

  @Column({ name: 'ftl_days', type: 'smallint', nullable: true })
  ftlDays: number | null;

  @Column({ name: 'train_days', type: 'smallint', nullable: true })
  trainDays: number | null;

  @Column({ name: 'air_days', type: 'smallint', nullable: true })
  airDays: number | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;

  @ManyToOne(() => MasterFacility, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'facility_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_lanes_facility' })
  facility?: MasterFacility;
}

/** A delivery pincode -> its rate city (first choice for a PO's delivery location). */
@Entity({ name: TABLES.OPW_PINCODE_RATE_CITIES })
@Index('uq_opw_pincode_rate_cities_pincode', ['pincode'], { unique: true })
export class OpwPincodeRateCity {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'pincode', type: 'char', length: 6 })
  pincode: string;

  @Column({ name: 'rate_city', type: 'varchar', length: 50 })
  rateCity: string;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}

/**
 * A city as written on our channel locations (details_channels.city) -> its rate city: the fallback when the location's
 * pincode is not in opw_pincode_rate_cities. One row per spelling.
 */
@Entity({ name: TABLES.OPW_CITY_RATE_CITIES })
@Index('uq_opw_city_rate_cities_city', ['city'], { unique: true })
export class OpwCityRateCity {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'city', type: 'varchar', length: 100 })
  city: string;

  @Column({ name: 'rate_city', type: 'varchar', length: 50 })
  rateCity: string;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}

/** SKU facts the PEP SKU master has no column for (user 2 Dec: no change to master_skus): units per shipping box. */
@Entity({ name: TABLES.OPW_SKU_PACKS })
@Index('uq_opw_sku_packs_sku', ['skuId'], { unique: true })
export class OpwSkuPack {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'sku_id', type: 'bigint' })
  skuId: string;

  @Column({ name: 'case_pack', type: 'int', nullable: true })
  casePack: number | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;

  @ManyToOne(() => MasterSku, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'sku_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_sku_packs_sku' })
  sku?: MasterSku;
}

/**
 * Everything done to an Open PO Working master row or the settings: one row per changed field, or one per action;
 * batch_id groups one save. Written in the same transaction as the change.
 */
@Entity({ name: TABLES.OPW_CHANGE_LOGS })
@Index('idx_opw_change_logs_row', ['master', 'recordId', 'id'])
@Index('idx_opw_change_logs_created', ['createdAt'])
export class OpwChangeLog {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  /** OPW_MASTER value (text, not ENUM: a new master needs no table change). */
  @Column({ name: 'master', type: 'varchar', length: 30 })
  master: string;

  /** The row's id in its table; null for the settings. */
  @Column({ name: 'record_id', type: 'bigint', nullable: true })
  recordId: string | null;

  /** What the row is to people: channel name, warehouse code, "MUM_WAREHOUSE2 -> North", city, PEP code. */
  @Column({ name: 'row_key', type: 'varchar', length: 255 })
  rowKey: string;

  /** OPW_LOG_ACTION. */
  @Column({ name: 'action', type: 'varchar', length: 20 })
  action: string;

  /** OPW_LOG_SOURCE. */
  @Column({ name: 'source', type: 'varchar', length: 20 })
  source: string;

  @Column({ name: 'field_name', type: 'varchar', length: 60, nullable: true })
  fieldName: string | null;

  @Column({ name: 'old_value', type: 'varchar', length: 1000, nullable: true })
  oldValue: string | null;

  @Column({ name: 'new_value', type: 'varchar', length: 1000, nullable: true })
  newValue: string | null;

  @Column({ name: 'remark', type: 'varchar', length: 1000, nullable: true })
  remark: string | null;

  @Column({ name: 'batch_id', type: 'char', length: 36 })
  batchId: string;

  @Column({ name: 'user_id', type: 'int', nullable: true })
  userId: number | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;
}

/*
 * Daily stock (step 2, 2026-12-07; modules/po-working/opw-stock.ts). One load = one read of the robot's daily Uniware
 * files; its rows point at it by load_id (no foreign keys: rows are written in chunks; a failed load stays 'failed' and
 * the screen reads the newest 'loaded' one). Facility / SKU kept as text exactly as Uniware writes them (facility codes:
 * upper and lower case are different facilities); facility_id filled when the code is in master_facilities.
 */

/** One read of the daily files: which copies, when, counts, outcome. */
@Entity({ name: TABLES.OPW_STOCK_LOADS })
@Index('idx_opw_stock_loads_status', ['status', 'id'])
export class OpwStockLoad {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** The day of the shelfwise file used (IST): the screen's "data as of". */
  @Column({ name: 'data_day', type: 'date', nullable: true })
  dataDay: string | null;

  /** Per file: { day, key } of the S3 copy read. */
  @Column({ name: 'files', type: 'json', nullable: true })
  files: Record<string, { day: string; key: string }> | null;

  /** loading | loaded | failed (OPW_STOCK.STATUS). */
  @Column({ name: 'status', type: 'varchar', length: 20 })
  status: string;

  /** Rows read / kept / left out (by reason), per warehouse. */
  @Column({ name: 'counts', type: 'json', nullable: true })
  counts: Record<string, unknown> | null;

  @Column({ name: 'error', type: 'varchar', length: 1000, nullable: true })
  error: string | null;

  /** timer | button | script (OPW_STOCK.TRIGGER). */
  @Column({ name: 'trigger_source', type: 'varchar', length: 20 })
  triggerSource: string;

  @Column({ name: 'user_id', type: 'int', nullable: true })
  userId: number | null;

  @Column({ name: 'started_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  startedAt: Date;

  @Column({ name: 'finished_at', type: 'datetime', precision: 6, nullable: true })
  finishedAt: Date | null;
}

/** Shelfwise stock of a mother warehouse summed per SKU x expiry x kind (usable, or the reason it is left out). */
@Entity({ name: TABLES.OPW_STOCK_BATCHES })
@Index('idx_opw_stock_batches_load', ['loadId', 'facilityCode', 'skuCode'])
export class OpwStockBatch {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'load_id', type: 'int' })
  loadId: number;

  @Column({ name: 'facility_id', type: 'int', nullable: true })
  facilityId: number | null;

  @Column({ name: 'facility_code', type: 'varchar', length: 100, collation: 'utf8mb4_bin' })
  facilityCode: string;

  @Column({ name: 'sku_code', type: 'varchar', length: 100 })
  skuCode: string;

  /** Batch expiry (null = Uniware gave none). */
  @Column({ name: 'expiry_date', type: 'date', nullable: true })
  expiryDate: string | null;

  /** usable | bad | qc_rejected | allocation_off | sync_off (OPW_STOCK.KIND). */
  @Column({ name: 'kind', type: 'varchar', length: 20 })
  kind: string;

  @Column({ name: 'qty', type: 'int' })
  qty: number;

  /** Part of qty already blocked (allocated) in Uniware. */
  @Column({ name: 'blocked_qty', type: 'int', default: 0 })
  blockedQty: number;
}

/** Inventory Snapshot of a mother warehouse per SKU (on hand, open sale, putaway, in transfer, open purchase). */
@Entity({ name: TABLES.OPW_STOCK_SKUS })
@Index('idx_opw_stock_skus_load', ['loadId', 'facilityCode', 'skuCode'])
export class OpwStockSku {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'load_id', type: 'int' })
  loadId: number;

  @Column({ name: 'facility_id', type: 'int', nullable: true })
  facilityId: number | null;

  @Column({ name: 'facility_code', type: 'varchar', length: 100, collation: 'utf8mb4_bin' })
  facilityCode: string;

  @Column({ name: 'sku_code', type: 'varchar', length: 100 })
  skuCode: string;

  @Column({ name: 'product_name', type: 'varchar', length: 255, nullable: true })
  productName: string | null;

  @Column({ name: 'inventory', type: 'int', default: 0 })
  inventory: number;

  @Column({ name: 'open_sale', type: 'int', default: 0 })
  openSale: number;

  @Column({ name: 'putaway_pending', type: 'int', default: 0 })
  putawayPending: number;

  @Column({ name: 'in_transfer', type: 'int', default: 0 })
  inTransfer: number;

  @Column({ name: 'open_purchase', type: 'int', default: 0 })
  openPurchase: number;
}

/** An open Uniware B2B sale order line (status not COMPLETE / CANCELLED): what is still to ship per PO x SKU. */
@Entity({ name: TABLES.OPW_SO_LINES })
@Index('idx_opw_so_lines_load_po', ['loadId', 'poNumber'])
export class OpwSoLine {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'load_id', type: 'int' })
  loadId: number;

  @Column({ name: 'sale_order_code', type: 'varchar', length: 100 })
  saleOrderCode: string;

  /** Display Order Code = the channel's PO number. */
  @Column({ name: 'po_number', type: 'varchar', length: 255 })
  poNumber: string;

  @Column({ name: 'sku_code', type: 'varchar', length: 100 })
  skuCode: string;

  @Column({ name: 'channel_product_id', type: 'varchar', length: 255, nullable: true })
  channelProductId: string | null;

  @Column({ name: 'channel', type: 'varchar', length: 100, nullable: true })
  channel: string | null;

  @Column({ name: 'facility_code', type: 'varchar', length: 100, collation: 'utf8mb4_bin', nullable: true })
  facilityCode: string | null;

  @Column({ name: 'status', type: 'varchar', length: 30 })
  status: string;

  @Column({ name: 'order_at', type: 'datetime', nullable: true })
  orderAt: Date | null;

  @Column({ name: 'total_qty', type: 'int', default: 0 })
  totalQty: number;

  @Column({ name: 'unallocated_qty', type: 'int', default: 0 })
  unallocatedQty: number;

  @Column({ name: 'unfulfillable_qty', type: 'int', default: 0 })
  unfulfillableQty: number;

  @Column({ name: 'allocated_qty', type: 'int', default: 0 })
  allocatedQty: number;

  @Column({ name: 'cancelled_qty', type: 'int', default: 0 })
  cancelledQty: number;

  @Column({ name: 'in_process_qty', type: 'int', default: 0 })
  inProcessQty: number;

  @Column({ name: 'complete_qty', type: 'int', default: 0 })
  completeQty: number;
}

/** Sale orders of the load that are COMPLETE / CANCELLED, one row per PO x facility (step 4: "done in Uniware"). */
@Entity({ name: TABLES.OPW_SO_CLOSED_POS })
@Index('idx_opw_so_closed_pos_load_po', ['loadId', 'poNumber'])
export class OpwSoClosedPo {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'load_id', type: 'int' })
  loadId: number;

  @Column({ name: 'po_number', type: 'varchar', length: 255 })
  poNumber: string;

  @Column({ name: 'facility_code', type: 'varchar', length: 100, collation: 'utf8mb4_bin', nullable: true })
  facilityCode: string | null;

  @Column({ name: 'sale_order_code', type: 'varchar', length: 100 })
  saleOrderCode: string;

  /** COMPLETE / CANCELLED. */
  @Column({ name: 'status', type: 'varchar', length: 30 })
  status: string;
}

/** An open Uniware purchase order line of a mother warehouse (stock coming in, with its delivery date). */
@Entity({ name: TABLES.OPW_PURCHASE_LINES })
@Index('idx_opw_purchase_lines_load', ['loadId', 'facilityCode', 'skuCode'])
export class OpwPurchaseLine {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'load_id', type: 'int' })
  loadId: number;

  @Column({ name: 'facility_code', type: 'varchar', length: 100, collation: 'utf8mb4_bin' })
  facilityCode: string;

  @Column({ name: 'sku_code', type: 'varchar', length: 100 })
  skuCode: string;

  @Column({ name: 'po_code', type: 'varchar', length: 100 })
  poCode: string;

  /** Uniware's delivery date (null = none given). */
  @Column({ name: 'delivery_date', type: 'date', nullable: true })
  deliveryDate: string | null;

  @Column({ name: 'pending_qty', type: 'int' })
  pendingQty: number;

  @Column({ name: 'status', type: 'varchar', length: 30 })
  status: string;
}

/** One engine run (step 4): on which stock load, when, outcome, summary (the Recommendations card). */
@Entity({ name: TABLES.OPW_ENGINE_RUNS })
@Index('idx_opw_engine_runs_status', ['status', 'id'])
export class OpwEngineRun {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'load_id', type: 'int', nullable: true })
  loadId: number | null;

  /** The stock's day (IST). */
  @Column({ name: 'data_day', type: 'date', nullable: true })
  dataDay: string | null;

  /** The day the run worked from (IST): timelines start here. */
  @Column({ name: 'run_day', type: 'date' })
  runDay: string;

  /** running | done | failed (OPW_ENGINE.STATUS). */
  @Column({ name: 'status', type: 'varchar', length: 20 })
  status: string;

  /** button | after_stock | script (OPW_ENGINE.TRIGGER). */
  @Column({ name: 'trigger_source', type: 'varchar', length: 20 })
  triggerSource: string;

  @Column({ name: 'user_id', type: 'int', nullable: true })
  userId: number | null;

  /** Counts by tag, loss, what we can send, missing rules (the card). */
  @Column({ name: 'summary', type: 'json', nullable: true })
  summary: Record<string, unknown> | null;

  @Column({ name: 'error', type: 'varchar', length: 1000, nullable: true })
  error: string | null;

  @Column({ name: 'started_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  startedAt: Date;

  @Column({ name: 'finished_at', type: 'datetime', precision: 6, nullable: true })
  finishedAt: Date | null;
}

/** The engine's answer for one open PO in a run: tag, recommendation, numbers; detail = lines, timeline, options. */
@Entity({ name: TABLES.OPW_ENGINE_POS })
@Index('idx_opw_engine_pos_run_po', ['runId', 'poUid'])
export class OpwEnginePo {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'run_id', type: 'int' })
  runId: number;

  /** master_purchase_orders.uid (no foreign key: results are kept as they were). */
  @Column({ name: 'po_uid', type: 'int' })
  poUid: number;

  @Column({ name: 'po_number', type: 'varchar', length: 255 })
  poNumber: string;

  @Column({ name: 'facility_code', type: 'varchar', length: 100, collation: 'utf8mb4_bin', nullable: true })
  facilityCode: string | null;

  /** OPW_ENGINE.TAG. */
  @Column({ name: 'tag', type: 'varchar', length: 20 })
  tag: string;

  /** OPW_ENGINE.OPTION recommended (null = nothing to do). */
  @Column({ name: 'recommended', type: 'varchar', length: 30, nullable: true })
  recommended: string | null;

  /** Day the recommended plan dispatches (IST). */
  @Column({ name: 'dispatch_day', type: 'date', nullable: true })
  dispatchDay: string | null;

  @Column({ name: 'mode', type: 'varchar', length: 10, nullable: true })
  mode: string | null;

  @Column({ name: 'remaining_units', type: 'int', default: 0 })
  remainingUnits: number;

  @Column({ name: 'remaining_value', type: 'decimal', precision: 14, scale: 2, default: 0 })
  remainingValue: string;

  /** Units / value the recommended plan sends. */
  @Column({ name: 'send_units', type: 'int', default: 0 })
  sendUnits: number;

  @Column({ name: 'send_value', type: 'decimal', precision: 14, scale: 2, default: 0 })
  sendValue: string;

  /** Value lost with the recommended plan (Rs). */
  @Column({ name: 'loss_value', type: 'decimal', precision: 14, scale: 2, default: 0 })
  lossValue: string;

  @Column({ name: 'detail', type: 'json', nullable: true })
  detail: Record<string, unknown> | null;
}

/**
 * Step 5 (2026-12-07): planners' virtual stock = units promised (production, a purchase not in Uniware yet) per MOTHER
 * warehouse x SKU, one entry each (the latest promise). The engine counts it as stock coming on received_by + putaway
 * days while the date has not passed; switched off, never deleted; every change in opw_change_logs.
 */
@Entity({ name: TABLES.OPW_VIRTUAL_STOCK })
@Index('uq_opw_virtual_stock_wh_sku', ['facilityId', 'skuId'], { unique: true })
export class OpwVirtualStock {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'facility_id', type: 'int' })
  facilityId: number;

  @Column({ name: 'sku_id', type: 'bigint' })
  skuId: string;

  @Column({ name: 'qty', type: 'int' })
  qty: number;

  @Column({ name: 'received_by', type: 'date' })
  receivedBy: string;

  @Column({ name: 'note', type: 'varchar', length: 500, nullable: true })
  note: string | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;

  @ManyToOne(() => MasterFacility, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'facility_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_virtual_stock_facility' })
  facility?: MasterFacility;

  @ManyToOne(() => MasterSku, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'sku_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_virtual_stock_sku' })
  sku?: MasterSku;
}

/** Step 5: planners' remark per MOTHER warehouse x SKU (SKU short tab); history in opw_change_logs. */
@Entity({ name: TABLES.OPW_SKU_REMARKS })
@Index('uq_opw_sku_remarks_wh_sku', ['facilityId', 'skuId'], { unique: true })
export class OpwSkuRemark {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'facility_id', type: 'int' })
  facilityId: number;

  @Column({ name: 'sku_id', type: 'bigint' })
  skuId: string;

  @Column({ name: 'remark', type: 'varchar', length: 500, nullable: true })
  remark: string | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;

  @ManyToOne(() => MasterFacility, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'facility_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_sku_remarks_facility' })
  facility?: MasterFacility;

  @ManyToOne(() => MasterSku, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'sku_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_sku_remarks_sku' })
  sku?: MasterSku;
}

/**
 * Step 7 (2026-12-07): a planner's final action on an open PO, with the engine's recommendation at that moment. A
 * decision record only: nothing is written to Uniware or the PO tables; the engine respects the current one on its next
 * run. A new action switches the old one off (is_current 0): never deleted (= the activity log + accuracy).
 */
@Entity({ name: TABLES.OPW_FINAL_ACTIONS })
@Index('idx_opw_final_actions_po', ['poUid', 'isCurrent'])
@Index('idx_opw_final_actions_created', ['createdAt'])
export class OpwFinalAction {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** master_purchase_orders.uid (no foreign key, as the engine tables). */
  @Column({ name: 'po_uid', type: 'int' })
  poUid: number;

  @Column({ name: 'po_number', type: 'varchar', length: 255 })
  poNumber: string;

  @Column({ name: 'facility_code', type: 'varchar', length: 100, collation: 'utf8mb4_bin', nullable: true })
  facilityCode: string | null;

  /** The engine run the person looked at. */
  @Column({ name: 'run_id', type: 'int', nullable: true })
  runId: number | null;

  /** OPW_ENGINE.OPTION the engine recommended then (null = none). */
  @Column({ name: 'recommended', type: 'varchar', length: 30, nullable: true })
  recommended: string | null;

  @Column({ name: 'recommended_text', type: 'varchar', length: 200, nullable: true })
  recommendedText: string | null;

  @Column({ name: 'recommended_loss', type: 'decimal', precision: 14, scale: 2, nullable: true })
  recommendedLoss: string | null;

  /** OPW_ENGINE.OPTION chosen. */
  @Column({ name: 'action', type: 'varchar', length: 30 })
  action: string;

  @Column({ name: 'action_text', type: 'varchar', length: 200 })
  actionText: string;

  @Column({ name: 'loss_value', type: 'decimal', precision: 14, scale: 2, nullable: true })
  lossValue: string | null;

  @Column({ name: 'hold_until', type: 'date', nullable: true })
  holdUntil: string | null;

  @Column({ name: 'recall_from', type: 'varchar', length: 100, nullable: true })
  recallFrom: string | null;

  @Column({ name: 'appointment_date', type: 'date', nullable: true })
  appointmentDate: string | null;

  @Column({ name: 'is_override', type: 'boolean', default: false })
  isOverride: boolean;

  @Column({ name: 'reason', type: 'varchar', length: 100, nullable: true })
  reason: string | null;

  @Column({ name: 'remark', type: 'varchar', length: 1000, nullable: true })
  remark: string | null;

  /** single | bulk (OPW_FINAL.SOURCE). */
  @Column({ name: 'source', type: 'varchar', length: 20 })
  source: string;

  @Column({ name: 'is_current', type: 'boolean', default: true })
  isCurrent: boolean;

  @Column({ name: 'user_id', type: 'int', nullable: true })
  userId: number | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;
}

/**
 * Board 2026-12-15: a planner escalates an open PO (= Priority in Open PO Working) or takes the escalation back. A record
 * only (never written to PO Overview / Uniware); a new row switches the old one off (never deleted). The current row with
 * escalated = 1 makes the PO Priority on the next engine run.
 */
@Entity({ name: TABLES.OPW_PO_ESCALATIONS })
@Index('idx_opw_po_escalations_po', ['poUid', 'isCurrent'])
export class OpwPoEscalation {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** master_purchase_orders.uid (no foreign key, as the other opw PO tables). */
  @Column({ name: 'po_uid', type: 'int' })
  poUid: number;

  @Column({ name: 'po_number', type: 'varchar', length: 255 })
  poNumber: string;

  /** 1 = escalated, 0 = escalation taken back. */
  @Column({ name: 'escalated', type: 'boolean' })
  escalated: boolean;

  @Column({ name: 'note', type: 'varchar', length: 500 })
  note: string;

  @Column({ name: 'is_current', type: 'boolean', default: true })
  isCurrent: boolean;

  @Column({ name: 'user_id', type: 'int', nullable: true })
  userId: number | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;
}

/**
 * Rollout step A (2026-12-16): a planner's own working / dispatch date for an open PO. A record only (never PO Overview,
 * the PO tables or Uniware). A new value or a reset (date NULL) switches the old row off; rows never deleted. An edit
 * counts only while the PO's deadline is still the one it was made on (deadline_at_edit): a new appointment = calculated
 * again (user 2026-12-16).
 */
@Entity({ name: TABLES.OPW_PO_DATE_EDITS })
@Index('idx_opw_po_date_edits_po', ['poUid', 'field', 'isCurrent'])
export class OpwPoDateEdit {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** master_purchase_orders.uid (no foreign key, as the other opw PO tables). */
  @Column({ name: 'po_uid', type: 'int' })
  poUid: number;

  @Column({ name: 'po_number', type: 'varchar', length: 255 })
  poNumber: string;

  /** working | dispatch */
  @Column({ name: 'field', type: 'varchar', length: 10 })
  field: string;

  /** The planner's date; NULL = reset to the calculated date. */
  @Column({ name: 'date', type: 'date', nullable: true })
  date: string | null;

  /** The PO's deadline when the edit was made. */
  @Column({ name: 'deadline_at_edit', type: 'date', nullable: true })
  deadlineAtEdit: string | null;

  @Column({ name: 'is_current', type: 'boolean', default: true })
  isCurrent: boolean;

  @Column({ name: 'user_id', type: 'int', nullable: true })
  userId: number | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;
}

/** 2026-12-08: days to move stock from a MOTHER warehouse to another warehouse (PM: depends on location); a pair not set = setting transferDays. */
@Entity({ name: TABLES.OPW_TRANSFER_DAYS })
@Index('uq_opw_transfer_days_pair', ['fromFacilityId', 'toFacilityId'], { unique: true })
export class OpwTransferDay {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'from_facility_id', type: 'int' })
  fromFacilityId: number;

  @Column({ name: 'to_facility_id', type: 'int' })
  toFacilityId: number;

  @Column({ name: 'days', type: 'smallint', nullable: true })
  days: number | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;

  @ManyToOne(() => MasterFacility, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'from_facility_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_transfer_days_from' })
  fromFacility?: MasterFacility;

  @ManyToOne(() => MasterFacility, { onDelete: 'RESTRICT', onUpdate: 'CASCADE' })
  @JoinColumn({ name: 'to_facility_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_opw_transfer_days_to' })
  toFacility?: MasterFacility;
}

/** Rollout item 7 (2026-12-16): short qty of ticked POs sent to a manufacturer; engine counts it while 'requested'. */
@Entity({ name: TABLES.OPW_MFG_REQUESTS })
@Index('idx_opw_mfg_requests_wh_sku', ['facilityCode', 'skuCode', 'status'])
@Index('idx_opw_mfg_requests_mail', ['status', 'mailedAt'])
export class OpwMfgRequest {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** Mother warehouse code (master_facilities.code). */
  @Column({ name: 'facility_code', type: 'varchar', length: 100 })
  facilityCode: string;

  /** PEP code (master_skus.pep_code). */
  @Column({ name: 'sku_code', type: 'varchar', length: 100 })
  skuCode: string;

  @Column({ name: 'qty', type: 'int' })
  qty: number;

  @Column({ name: 'needed_by', type: 'date' })
  neededBy: string;

  /** Old requests only (2026-12-17: the planning team picks the manufacturer; new requests leave it empty). */
  @Column({ name: 'manufacturer', type: 'varchar', length: 255, nullable: true })
  manufacturer: string | null;

  /** master_purchase_orders.uid of the POs it covers. */
  @Column({ name: 'po_uids', type: 'json' })
  poUids: number[];

  @Column({ name: 'note', type: 'varchar', length: 500, nullable: true })
  note: string | null;

  /** requested | cancelled */
  @Column({ name: 'status', type: 'varchar', length: 20, default: 'requested' })
  status: string;

  @Column({ name: 'user_id', type: 'int', nullable: true })
  userId: number | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'cancelled_at', type: 'datetime', precision: 6, nullable: true })
  cancelledAt: Date | null;

  @Column({ name: 'cancelled_by', type: 'int', nullable: true })
  cancelledBy: number | null;

  /** 2026-12-17: when it went to the planning team by email (one email per request or in a summary); null = not yet. */
  @Column({ name: 'mailed_at', type: 'datetime', precision: 6, nullable: true })
  mailedAt: Date | null;

  /** The planning team's answer in POST_FG: planned | cannot (null = no answer yet). */
  @Column({ name: 'planning_status', type: 'varchar', length: 20, nullable: true })
  planningStatus: string | null;

  /** Planned: the day the stock reaches the warehouse (the engine counts it then, instead of needed-by). */
  @Column({ name: 'planned_date', type: 'date', nullable: true })
  plannedDate: string | null;

  /** Planned: units (the engine counts these instead of qty). */
  @Column({ name: 'planned_qty', type: 'int', nullable: true })
  plannedQty: number | null;

  @Column({ name: 'planning_note', type: 'varchar', length: 500, nullable: true })
  planningNote: string | null;

  @Column({ name: 'replied_by', type: 'int', nullable: true })
  repliedBy: number | null;

  @Column({ name: 'replied_at', type: 'datetime', precision: 6, nullable: true })
  repliedAt: Date | null;
}

/** One "Create picklist in Uniware" press (rollout item 9, 2026-12-17; migration OpwPicklists). Never deleted. */
@Entity({ name: TABLES.OPW_PICKLISTS })
@Index('idx_opw_picklists_wh', ['facilityCode', 'createdAt'])
export class OpwPicklist {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** The Uniware facility (the POs' warehouse; one picklist = one facility). */
  @Column({ name: 'facility_code', type: 'varchar', length: 100 })
  facilityCode: string;

  /** INVOICING | STAGING | STAGING_TO_INVOICING (the setting at the time). */
  @Column({ name: 'destination', type: 'varchar', length: 30 })
  destination: string;

  /** running | created | failed */
  @Column({ name: 'status', type: 'varchar', length: 20, default: 'running' })
  status: string;

  @Column({ name: 'po_uids', type: 'json' })
  poUids: number[];

  /** Per PO: sale order, state, packages used / made, skipped reason. */
  @Column({ name: 'lines', type: 'json', nullable: true })
  lines: unknown[] | null;

  /** The shipping package codes sent in the picklist call. */
  @Column({ name: 'package_codes', type: 'json', nullable: true })
  packageCodes: string[] | null;

  /** Uniware's picklist code (picklist.code). */
  @Column({ name: 'picklist_code', type: 'varchar', length: 100, nullable: true })
  picklistCode: string | null;

  @Column({ name: 'error', type: 'varchar', length: 2000, nullable: true })
  error: string | null;

  @Column({ name: 'user_id', type: 'int', nullable: true })
  userId: number | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  @Column({ name: 'finished_at', type: 'datetime', precision: 6, nullable: true })
  finishedAt: Date | null;
}

/** Decide per SKU (2026-12-30): what was chosen for each SKU of a final action. One PO = one dispatch, never a split. */
@Entity({ name: TABLES.OPW_FINAL_ACTION_SKUS })
@Index('idx_opw_final_action_skus_final', ['finalId'])
export class OpwFinalActionSku {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  /** opw_final_actions.id (no foreign key, as the other opw tables). */
  @Column({ name: 'final_id', type: 'int' })
  finalId: number;

  @Column({ name: 'sku_code', type: 'varchar', length: 100 })
  skuCode: string;

  /** OPW_SKU_DECISION.CHOICE. */
  @Column({ name: 'choice', type: 'varchar', length: 20 })
  choice: string;

  @Column({ name: 'send_qty', type: 'int' })
  sendQty: number;

  @Column({ name: 'cancel_qty', type: 'int' })
  cancelQty: number;

  @Column({ name: 'until_day', type: 'date', nullable: true })
  untilDay: string | null;

  @Column({ name: 'from_code', type: 'varchar', length: 100, nullable: true })
  fromCode: string | null;

  @Column({ name: 'loss_value', type: 'decimal', precision: 14, scale: 2 })
  lossValue: string;
}
