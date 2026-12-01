import { Column, Entity, PrimaryColumn } from 'typeorm';
import { TABLES } from '../constants/db';

/**
 * po_uniware_state (2026-12-01, constants/po-uniware-sync.ts): what Uniware last said about a channel PO's sale order,
 * one row per PO (master_purchase_orders.uid), overwritten by every read that changes it (view_hash), never History.
 * Read-only for people (PO Overview "Uniware" column group); the team's own columns are never written from here.
 */
@Entity({ name: TABLES.PO_UNIWARE_STATE })
export class PoUniwareState {
  @PrimaryColumn({ name: 'po_uid', type: 'bigint' })
  poUid: string;

  @Column({ name: 'so_code', type: 'varchar', length: 100 })
  soCode: string;

  /** Uniware's sale order status (CREATED / PROCESSING / COMPLETE / CANCELLED ...). */
  @Column({ name: 'so_status', type: 'varchar', length: 40, nullable: true })
  soStatus: string | null;

  /** The warehouse step Uniware shows (Picking / Packed / RTS / Dispatched), on the team's ladder; null = not started. */
  @Column({ name: 'warehouse_step', type: 'varchar', length: 30, nullable: true })
  warehouseStep: string | null;

  @Column({ name: 'fully_dispatched', type: 'tinyint', width: 1, default: 0 })
  fullyDispatched: number;

  @Column({ name: 'qty_ordered', type: 'int', default: 0 })
  qtyOrdered: number;

  @Column({ name: 'qty_cancelled', type: 'int', default: 0 })
  qtyCancelled: number;

  @Column({ name: 'qty_dispatched', type: 'int', default: 0 })
  qtyDispatched: number;

  /** First read that saw a package at RTS or later (Uniware gives no RTS time). */
  @Column({ name: 'rts_seen_at', type: 'datetime', nullable: true })
  rtsSeenAt: Date | null;

  @Column({ name: 'dispatch_date', type: 'date', nullable: true })
  dispatchDate: string | null;

  @Column({ name: 'delivered_date', type: 'date', nullable: true })
  deliveredDate: string | null;

  @Column({ name: 'invoice_codes', type: 'varchar', length: 255, nullable: true })
  invoiceCodes: string | null;

  @Column({ name: 'invoice_date', type: 'date', nullable: true })
  invoiceDate: string | null;

  @Column({ name: 'invoice_value', type: 'decimal', precision: 14, scale: 2, nullable: true })
  invoiceValue: string | null;

  @Column({ name: 'couriers', type: 'varchar', length: 255, nullable: true })
  couriers: string | null;

  @Column({ name: 'awbs', type: 'varchar', length: 500, nullable: true })
  awbs: string | null;

  @Column({ name: 'courier_status', type: 'varchar', length: 100, nullable: true })
  courierStatus: string | null;

  @Column({ name: 'tracking_link', type: 'varchar', length: 1000, nullable: true })
  trackingLink: string | null;

  /** "COMPLETE | SP/1 DISPATCHED, SP/2 PACKED" */
  @Column({ name: 'packages_text', type: 'varchar', length: 255, nullable: true })
  packagesText: string | null;

  /** sha1 of the values above: an unchanged read writes nothing. */
  @Column({ name: 'view_hash', type: 'char', length: 40 })
  viewHash: string;

  @Column({ name: 'changed_at', type: 'datetime' })
  changedAt: Date;
}
