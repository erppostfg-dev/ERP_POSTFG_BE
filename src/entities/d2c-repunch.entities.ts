import { Column, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';
import { TABLES } from '../constants/db';
import { decimal } from './transformers';

/*
 * D2C Repunching (2026-12-17, constants/d2c-repunch.ts). The first four tables are COPIES the night job rebuilds from the
 * warehouse (never edited by hand); the sheet log is the old Google Sheet history (imported once); runs + log are the
 * console's own record of every attempt (his repunch_log.db imported at switch-over, then written here).
 */

/**
 * One repunched sale order (a sale order on MCAFFEINE_D2C / HYPHEN_D2C / DND_D2C), flattened with its latest repunch
 * shipment (rp_*) and the original order's latest shipment (orig_*), so every page reads one table (his `main`).
 * wh_reason / wh_requested_by = what the warehouse carries; reason / requested_by = that, else the sheet, else our log.
 */
@Entity({ name: TABLES.D2C_REPUNCH_ORDERS })
@Index('idx_d2c_rp_orders_doc', ['displayOrderCode'])
@Index('idx_d2c_rp_orders_created', ['createdAt'])
@Index('idx_d2c_rp_orders_reason', ['reason'])
@Index('idx_d2c_rp_orders_channel', ['channel'])
@Index('idx_d2c_rp_orders_requested', ['requestedBy'])
@Index('idx_d2c_rp_orders_group', ['rpCourierGroup'])
@Index('idx_d2c_rp_orders_status', ['rpStatus'])
export class D2cRepunchOrder {
  @PrimaryColumn({ name: 'sale_order_code', type: 'varchar', length: 80 })
  saleOrderCode: string;

  @Column({ name: 'display_order_code', type: 'varchar', length: 80 })
  displayOrderCode: string;

  @Column({ name: 'channel', type: 'varchar', length: 40, nullable: true })
  channel: string | null;

  /** `Created` = the real repunch time (Order Date is stamped once per batch). Tracking-recovered rows: the order date. */
  @Column({ name: 'created_at', type: 'datetime', nullable: true })
  createdAt: Date | null;

  @Column({ name: 'order_date', type: 'datetime', nullable: true })
  orderDate: Date | null;

  @Column({ name: 'wh_reason', type: 'varchar', length: 60, nullable: true })
  whReason: string | null;

  @Column({ name: 'wh_requested_by', type: 'varchar', length: 150, nullable: true })
  whRequestedBy: string | null;

  @Column({ name: 'reason', type: 'varchar', length: 100, nullable: true })
  reason: string | null;

  @Column({ name: 'requested_by', type: 'varchar', length: 150, nullable: true })
  requestedBy: string | null;

  @Column({ name: 'so_status', type: 'varchar', length: 40, nullable: true })
  soStatus: string | null;

  @Column({ name: 'facility', type: 'varchar', length: 60, nullable: true })
  facility: string | null;

  @Column({ name: 'state', type: 'varchar', length: 80, nullable: true })
  state: string | null;

  @Column({ name: 'city', type: 'varchar', length: 80, nullable: true })
  city: string | null;

  /** 0 = base code, 1 = _1, 2 = _2, NULL = anything else. */
  @Column({ name: 'suffix', type: 'int', nullable: true })
  suffix: number | null;

  @Column({ name: 'items', type: 'int', nullable: true })
  items: number | null;

  @Column({ name: 'value', type: 'decimal', precision: 12, scale: 2, nullable: true, transformer: decimal })
  value: number | null;

  /** Reason and email arrived swapped (an old script copy) and were put back. */
  @Column({ name: 'was_inverted', type: 'boolean', default: false })
  wasInverted: boolean;

  /** constants REPUNCH_SOURCE: pipeline / other. */
  @Column({ name: 'source', type: 'varchar', length: 16, default: 'other' })
  source: string;

  @Column({ name: 'gift_raw', type: 'varchar', length: 500, nullable: true })
  giftRaw: string | null;

  /** constants REPUNCH_ORIGIN: sale_orders / tracking. */
  @Column({ name: 'origin', type: 'varchar', length: 16 })
  origin: string;

  @Column({ name: 'rp_awb', type: 'varchar', length: 60, nullable: true }) rpAwb: string | null;
  @Column({ name: 'rp_courier', type: 'varchar', length: 80, nullable: true }) rpCourier: string | null;
  @Column({ name: 'rp_courier_group', type: 'varchar', length: 40, nullable: true }) rpCourierGroup: string | null;
  @Column({ name: 'rp_service_type', type: 'varchar', length: 40, nullable: true }) rpServiceType: string | null;
  @Column({ name: 'rp_status', type: 'varchar', length: 60, nullable: true }) rpStatus: string | null;
  @Column({ name: 'rp_courier_status', type: 'varchar', length: 60, nullable: true }) rpCourierStatus: string | null;
  @Column({ name: 'rp_dispatch', type: 'datetime', nullable: true }) rpDispatch: Date | null;
  @Column({ name: 'rp_delivered', type: 'datetime', nullable: true }) rpDelivered: Date | null;
  @Column({ name: 'rp_returned', type: 'datetime', nullable: true }) rpReturned: Date | null;
  @Column({ name: 'rp_ndr_attempts', type: 'int', nullable: true }) rpNdrAttempts: number | null;
  @Column({ name: 'rp_ndr_reason', type: 'varchar', length: 200, nullable: true }) rpNdrReason: string | null;

  @Column({ name: 'orig_so', type: 'varchar', length: 80, nullable: true }) origSo: string | null;
  @Column({ name: 'orig_channel', type: 'varchar', length: 40, nullable: true }) origChannel: string | null;
  @Column({ name: 'orig_courier', type: 'varchar', length: 80, nullable: true }) origCourier: string | null;
  @Column({ name: 'orig_courier_group', type: 'varchar', length: 40, nullable: true }) origCourierGroup: string | null;
  @Column({ name: 'orig_service_type', type: 'varchar', length: 40, nullable: true }) origServiceType: string | null;
  @Column({ name: 'orig_status', type: 'varchar', length: 60, nullable: true }) origStatus: string | null;
  @Column({ name: 'orig_courier_status', type: 'varchar', length: 60, nullable: true }) origCourierStatus: string | null;
  @Column({ name: 'orig_ndr_reason', type: 'varchar', length: 200, nullable: true }) origNdrReason: string | null;
  @Column({ name: 'orig_order_date', type: 'datetime', nullable: true }) origOrderDate: Date | null;
  @Column({ name: 'orig_delivered', type: 'datetime', nullable: true }) origDelivered: Date | null;

  @Column({ name: 'copied_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  copiedAt: Date;
}

/** One courier row (AWB) of a repunch or of its original (same display code). Replaced per display code by the copy. */
@Entity({ name: TABLES.D2C_REPUNCH_TRACKING })
@Index('idx_d2c_rp_tracking_doc', ['displayOrderCode'])
@Index('idx_d2c_rp_tracking_soc', ['saleOrderCode'])
export class D2cRepunchTracking {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'awb', type: 'varchar', length: 60, nullable: true }) awb: string | null;
  @Column({ name: 'display_order_code', type: 'varchar', length: 80 }) displayOrderCode: string;
  @Column({ name: 'sale_order_code', type: 'varchar', length: 80 }) saleOrderCode: string;
  @Column({ name: 'channel', type: 'varchar', length: 40, nullable: true }) channel: string | null;
  @Column({ name: 'brand', type: 'varchar', length: 40, nullable: true }) brand: string | null;
  /** uni_Shipping_Provider (the booking account, e.g. M_SHIPROCKET). */
  @Column({ name: 'courier', type: 'varchar', length: 80, nullable: true }) courier: string | null;
  /** uni_Shipping_Courier (the carrier: the courier group is looked up on THIS). */
  @Column({ name: 'courier_detail', type: 'varchar', length: 80, nullable: true }) courierDetail: string | null;
  @Column({ name: 'cp_courier', type: 'varchar', length: 80, nullable: true }) cpCourier: string | null;
  @Column({ name: 'final_status', type: 'varchar', length: 60, nullable: true }) finalStatus: string | null;
  @Column({ name: 'courier_status', type: 'varchar', length: 60, nullable: true }) courierStatus: string | null;
  @Column({ name: 'package_status', type: 'varchar', length: 40, nullable: true }) packageStatus: string | null;
  @Column({ name: 'so_status', type: 'varchar', length: 40, nullable: true }) soStatus: string | null;
  @Column({ name: 'order_date', type: 'datetime', nullable: true }) orderDate: Date | null;
  @Column({ name: 'dispatch_date', type: 'datetime', nullable: true }) dispatchDate: Date | null;
  @Column({ name: 'delivery_time', type: 'datetime', nullable: true }) deliveryTime: Date | null;
  @Column({ name: 'return_date', type: 'datetime', nullable: true }) returnDate: Date | null;
  @Column({ name: 'cp_delivered_at', type: 'datetime', nullable: true }) cpDeliveredAt: Date | null;
  @Column({ name: 'cp_rto_at', type: 'datetime', nullable: true }) cpRtoAt: Date | null;
  @Column({ name: 'cp_first_attempt', type: 'datetime', nullable: true }) cpFirstAttempt: Date | null;
  @Column({ name: 'ndr_attempts', type: 'int', nullable: true }) ndrAttempts: number | null;
  @Column({ name: 'ndr_reason', type: 'varchar', length: 200, nullable: true }) ndrReason: string | null;
  @Column({ name: 'cancellation_reason', type: 'varchar', length: 200, nullable: true }) cancellationReason: string | null;
  @Column({ name: 'return_reason', type: 'varchar', length: 200, nullable: true }) returnReason: string | null;
  @Column({ name: 'facility', type: 'varchar', length: 60, nullable: true }) facility: string | null;
  @Column({ name: 'city', type: 'varchar', length: 80, nullable: true }) city: string | null;
  @Column({ name: 'state', type: 'varchar', length: 80, nullable: true }) state: string | null;
  @Column({ name: 'pincode', type: 'varchar', length: 12, nullable: true }) pincode: string | null;
  /** On a D2C target channel = the repunch shipment; else the original order's. */
  @Column({ name: 'is_repunch', type: 'boolean', default: false }) isRepunch: boolean;
  @Column({ name: 'courier_group', type: 'varchar', length: 40, nullable: true }) courierGroup: string | null;
  @Column({ name: 'service_type', type: 'varchar', length: 40, nullable: true }) serviceType: string | null;
}

/** Refunds, one row per KEY FORM (MCaff7856648 and 7856648 both point at it): the refund guard costs no call. */
@Entity({ name: TABLES.D2C_REPUNCH_REFUNDS })
@Index('idx_d2c_rp_refunds_key', ['lookupKey'])
export class D2cRepunchRefund {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'lookup_key', type: 'varchar', length: 80 }) lookupKey: string;
  @Column({ name: 'platform_order_number', type: 'varchar', length: 80, nullable: true }) platformOrderNumber: string | null;
  @Column({ name: 'status', type: 'varchar', length: 30, nullable: true }) status: string | null;
  @Column({ name: 'refund_type', type: 'varchar', length: 30, nullable: true }) refundType: string | null;
  @Column({ name: 'amount', type: 'decimal', precision: 12, scale: 2, nullable: true, transformer: decimal }) amount: number | null;
  /** Free text in at least 3 formats: shown, never parsed. */
  @Column({ name: 'refunded_at', type: 'varchar', length: 40, nullable: true }) refundedAt: string | null;
  @Column({ name: 'is_chargeback', type: 'varchar', length: 10, nullable: true }) isChargeback: string | null;
  @Column({ name: 'source', type: 'varchar', length: 40, nullable: true }) source: string | null;
  @Column({ name: 'refund_id', type: 'varchar', length: 80, nullable: true }) refundId: string | null;
}

/** Courier (uni_Shipping_Courier, lower case) -> one of ~9 groups (Delhivery, Shadowfax, ... Others). */
@Entity({ name: TABLES.D2C_REPUNCH_COURIER_GROUPS })
export class D2cRepunchCourierGroup {
  @PrimaryColumn({ name: 'courier', type: 'varchar', length: 120 }) courier: string;
  @Column({ name: 'courier_group', type: 'varchar', length: 40, nullable: true }) courierGroup: string | null;
  @Column({ name: 'service_type', type: 'varchar', length: 40, nullable: true }) serviceType: string | null;
}

/** The old Google Sheet "Repunch Order Backup": one row per attempt (also the skipped / failed ones Uniware never saw). */
@Entity({ name: TABLES.D2C_REPUNCH_SHEET_LOG })
@Index('idx_d2c_rp_sheet_doc', ['displayOrderCode'])
@Index('idx_d2c_rp_sheet_outcome', ['outcome'])
export class D2cRepunchSheetLog {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'display_order_code', type: 'varchar', length: 80 }) displayOrderCode: string;
  @Column({ name: 'reason', type: 'varchar', length: 100, nullable: true }) reason: string | null;
  @Column({ name: 'requested_by', type: 'varchar', length: 150, nullable: true }) requestedBy: string | null;
  @Column({ name: 'refund_already', type: 'varchar', length: 100, nullable: true }) refundAlready: string | null;
  /** SUCCESS / SKIPPED / DELIVERED / ... (the sheet's short verdict). */
  @Column({ name: 'outcome', type: 'varchar', length: 40, nullable: true }) outcome: string | null;
  @Column({ name: 'status_detail', type: 'varchar', length: 1000, nullable: true }) statusDetail: string | null;
  /** From DD.MM.YYYY; NULL when unreadable (raw_date keeps the text). */
  @Column({ name: 'requested_on', type: 'date', nullable: true }) requestedOn: string | null;
  @Column({ name: 'raw_date', type: 'varchar', length: 40, nullable: true }) rawDate: string | null;
  @Column({ name: 'imported_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' }) importedAt: Date;
}

/** One repunch run (Engine or Rapid): a pasted list worked through by the worker. */
@Entity({ name: TABLES.D2C_REPUNCH_RUNS })
@Index('idx_d2c_rp_runs_started', ['startedAt'])
export class D2cRepunchRun {
  @PrimaryColumn({ name: 'run_id', type: 'varchar', length: 32 }) runId: string;
  @Column({ name: 'requested_by', type: 'varchar', length: 150 }) requestedBy: string;
  @Column({ name: 'reason', type: 'varchar', length: 100, nullable: true }) reason: string | null;
  /** engine / rapid (NULL on imported console runs). */
  @Column({ name: 'kind', type: 'varchar', length: 10, nullable: true }) kind: string | null;
  @Column({ name: 'started_at', type: 'datetime' }) startedAt: Date;
  @Column({ name: 'finished_at', type: 'datetime', nullable: true }) finishedAt: Date | null;
  /** queued / running / done / stopped / error */
  @Column({ name: 'state', type: 'varchar', length: 12 }) state: string;
  @Column({ name: 'total', type: 'int', default: 0 }) total: number;
  @Column({ name: 'done', type: 'int', default: 0 }) done: number;
  @Column({ name: 'succeeded', type: 'int', default: 0 }) succeeded: number;
  @Column({ name: 'skipped', type: 'int', default: 0 }) skipped: number;
  @Column({ name: 'failed', type: 'int', default: 0 }) failed: number;
  @Column({ name: 'note', type: 'varchar', length: 1000, nullable: true }) note: string | null;
  /** The pasted codes, JSON. */
  @Column({ name: 'codes', type: 'text', nullable: true }) codes: string | null;
  /** constants REPUNCH_ROW_ORIGIN: console (imported) / postfg. */
  @Column({ name: 'origin', type: 'varchar', length: 16, default: 'postfg' }) origin: string;
}

/**
 * Every repunch ATTEMPT (his repunch_log): also the skipped ones (delivered, cooldown, refunded ...) that never reach
 * Uniware. new_so_code is unique: one sale order code is only ever punched once (last line of defence behind the
 * worker's duplicate check).
 */
@Entity({ name: TABLES.D2C_REPUNCH_LOG })
@Index('idx_d2c_rp_log_run', ['runId'])
@Index('idx_d2c_rp_log_doc', ['displayOrderCode'])
@Index('idx_d2c_rp_log_outcome', ['outcome'])
@Index('idx_d2c_rp_log_when', ['requestedAt'])
@Index('uq_d2c_rp_log_new_so', ['newSoCode'], { unique: true })
export class D2cRepunchLog {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'run_id', type: 'varchar', length: 32 }) runId: string;
  @Column({ name: 'display_order_code', type: 'varchar', length: 80 }) displayOrderCode: string;
  @Column({ name: 'original_so_code', type: 'varchar', length: 80, nullable: true }) originalSoCode: string | null;
  @Column({ name: 'attempted_so_code', type: 'varchar', length: 80, nullable: true }) attemptedSoCode: string | null;
  @Column({ name: 'new_so_code', type: 'varchar', length: 80, nullable: true }) newSoCode: string | null;
  @Column({ name: 'suffix', type: 'int', nullable: true }) suffix: number | null;
  @Column({ name: 'channel_from', type: 'varchar', length: 40, nullable: true }) channelFrom: string | null;
  @Column({ name: 'channel_to', type: 'varchar', length: 40, nullable: true }) channelTo: string | null;
  @Column({ name: 'reason', type: 'varchar', length: 100, nullable: true }) reason: string | null;
  @Column({ name: 'requested_by', type: 'varchar', length: 150 }) requestedBy: string;
  /** His console wrote 'web'. */
  @Column({ name: 'source', type: 'varchar', length: 16, default: 'web' }) source: string;
  /** constants REPUNCH_OUTCOME. */
  @Column({ name: 'outcome', type: 'varchar', length: 30 }) outcome: string;
  @Column({ name: 'outcome_detail', type: 'varchar', length: 1000, nullable: true }) outcomeDetail: string | null;
  @Column({ name: 'evidence', type: 'varchar', length: 1000, nullable: true }) evidence: string | null;
  /** The list date the newer-order guard used (audit: a dishonest date shows here). */
  @Column({ name: 'list_date', type: 'date', nullable: true }) listDate: string | null;
  @Column({ name: 'requested_at', type: 'datetime' }) requestedAt: Date;
  @Column({ name: 'completed_at', type: 'datetime', nullable: true }) completedAt: Date | null;
  @Column({ name: 'origin', type: 'varchar', length: 16, default: 'postfg' }) origin: string;
}
