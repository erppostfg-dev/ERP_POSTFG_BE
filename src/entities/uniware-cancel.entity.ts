import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { TABLES } from '../constants/db';
import { SO_ACTION, SO_CANCEL_HOW, SO_CANCEL_STATUS, SoAction, SoCancelHow, SoCancelStatus } from '../constants/so-actions';

/**
 * uniware_cancels (2026-12-16, constants/so-actions.ts): one row per approved Cancel / Re-punch of a sale order = the old
 * code that must be cancelled in Uniware (by the API or by hand) and how that was confirmed. While a row is open the
 * PO's new code is locked (no CSV download, mark uploaded, Create in Uniware). Kept as history; nothing is deleted.
 */
@Entity({ name: TABLES.UNIWARE_CANCELS })
@Index('idx_uniware_cancels_status', ['status', 'id'])
@Index('idx_uniware_cancels_upload', ['uploadId', 'id'])
export class UniwareCancel {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'upload_id', type: 'bigint' })
  uploadId: string;

  @Column({ name: 'po_uid', type: 'bigint' })
  poUid: string;

  /** The approved request (po_review_submissions). */
  @Column({ name: 'submission_id', type: 'bigint' })
  submissionId: string;

  @Column({ name: 'action', type: 'enum', enum: Object.values(SO_ACTION) })
  action: SoAction;

  /** The OLD code to cancel in Uniware. */
  @Column({ name: 'sale_order_code', type: 'varchar', length: 45 })
  saleOrderCode: string;

  /** Re-punch: the new code waiting for it (null for a cancel). */
  @Column({ name: 'new_code', type: 'varchar', length: 45, nullable: true })
  newCode: string | null;

  @Column({ name: 'facility', type: 'varchar', length: 100, nullable: true })
  facility: string | null;

  @Column({ name: 'status', type: 'enum', enum: Object.values(SO_CANCEL_STATUS), default: SO_CANCEL_STATUS.BY_HAND })
  status: SoCancelStatus;

  @Column({ name: 'how', type: 'enum', enum: Object.values(SO_CANCEL_HOW), nullable: true })
  how: SoCancelHow | null;

  /** API tries so far. */
  @Column({ name: 'attempts', type: 'int', default: 0 })
  attempts: number;

  /** Uniware's answer when the API could not cancel it (then it waits for a hand cancel). */
  @Column({ name: 'error', type: 'text', nullable: true })
  error: string | null;

  @Column({ name: 'requested_by', type: 'int' })
  requestedBy: number;

  @Column({ name: 'requested_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  requestedAt: Date;

  /** Who ticked "cancelled by hand" (null otherwise). */
  @Column({ name: 'cancelled_by', type: 'int', nullable: true })
  cancelledBy: number | null;

  @Column({ name: 'cancelled_at', type: 'datetime', precision: 6, nullable: true })
  cancelledAt: Date | null;

  /** Last time a "by hand" row was read in Uniware. */
  @Column({ name: 'checked_at', type: 'datetime', precision: 6, nullable: true })
  checkedAt: Date | null;
}
