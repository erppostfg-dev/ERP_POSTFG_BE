import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { TABLES } from '../constants/db';
import { FACILITY_SOURCE, FacilitySource } from '../constants/facility-pick';

/**
 * po_facility_exceptions (2026-12-24, constants/facility-pick.ts): one row each time a PO is shipped from another
 * warehouse than its location's master warehouse (picked in review, or changed in Processed before the CSV was used).
 * For the facility analytics (week / channel / location / reason / person) and the PO timeline. Nothing is deleted.
 */
@Entity({ name: TABLES.PO_FACILITY_EXCEPTIONS })
@Index('idx_po_facility_exceptions_created', ['createdAt'])
@Index('idx_po_facility_exceptions_upload', ['uploadId', 'id'])
export class PoFacilityException {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'upload_id', type: 'bigint' })
  uploadId: string;

  @Column({ name: 'po_uid', type: 'bigint', nullable: true })
  poUid: string | null;

  @Column({ name: 'channel', type: 'varchar', length: 100 })
  channel: string;

  @Column({ name: 'po_number', type: 'varchar', length: 100 })
  poNumber: string;

  /** details_channels.id of the PO's location. */
  @Column({ name: 'location_id', type: 'int', nullable: true })
  locationId: number | null;

  @Column({ name: 'location_code', type: 'varchar', length: 100, nullable: true })
  locationCode: string | null;

  /** The location's warehouse in the master at that time. */
  @Column({ name: 'master_facility', type: 'varchar', length: 100, nullable: true })
  masterFacility: string | null;

  /** The warehouse the PO ships from instead (before -> after for a Processed change). */
  @Column({ name: 'from_facility', type: 'varchar', length: 100, nullable: true })
  fromFacility: string | null;

  @Column({ name: 'to_facility', type: 'varchar', length: 100 })
  toFacility: string;

  /** FACILITY_PICK.REASONS key. */
  @Column({ name: 'reason', type: 'varchar', length: 40 })
  reason: string;

  @Column({ name: 'note', type: 'varchar', length: 500, nullable: true })
  note: string | null;

  /** 'Also update the channel master' was ticked / was applied. */
  @Column({ name: 'update_master', type: 'boolean', default: false })
  updateMaster: boolean;

  @Column({ name: 'master_updated', type: 'boolean', default: false })
  masterUpdated: boolean;

  @Column({ name: 'source', type: 'enum', enum: Object.values(FACILITY_SOURCE) })
  source: FacilitySource;

  @Column({ name: 'created_by', type: 'int', nullable: true })
  createdBy: number | null;

  @Column({ name: 'created_by_email', type: 'varchar', length: 255, nullable: true })
  createdByEmail: string | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;
}
