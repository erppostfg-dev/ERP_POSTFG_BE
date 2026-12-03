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
