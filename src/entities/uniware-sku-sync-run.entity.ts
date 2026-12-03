import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { TABLES } from '../constants/db';
import { UNIWARE_SKU_SYNC_MODE, UNIWARE_SKU_SYNC_STATUS, UniwareSkuSyncMode, UniwareSkuSyncStatus } from '../constants/uniware-sku-sync';

/**
 * uniware_sku_sync_runs (2026-12-02, owner; migration CommonRegistry): one row per Uniware Item Master -> SKU sync run
 * (modules/uniware-sku-sync), nightly or "Sync now". summary = the counts, report = the lists (each capped at
 * UNIWARE_SKU_SYNC.REPORT_LIST_MAX entries; the counts stay exact). A report run has the same report and wrote nothing.
 */
@Entity({ name: TABLES.UNIWARE_SKU_SYNC_RUNS })
@Index('idx_uniware_sku_sync_runs_started', ['startedAt'])
export class UniwareSkuSyncRun {
  @PrimaryGeneratedColumn({ name: 'id', type: 'int' })
  id: number;

  @Column({ name: 'mode', type: 'enum', enum: Object.values(UNIWARE_SKU_SYNC_MODE) })
  mode: UniwareSkuSyncMode;

  @Column({ name: 'status', type: 'enum', enum: Object.values(UNIWARE_SKU_SYNC_STATUS), default: UNIWARE_SKU_SYNC_STATUS.RUNNING })
  status: UniwareSkuSyncStatus;

  /** "nightly", or the email of the person who pressed Sync now. */
  @Column({ name: 'triggered_by', type: 'varchar', length: 150 })
  triggeredBy: string;

  /** The app's database the run read / wrote (prod; a report run may be on dev). */
  @Column({ name: 'database_name', type: 'varchar', length: 64 })
  databaseName: string;

  @Column({ name: 'started_at', type: 'datetime' })
  startedAt: Date;

  @Column({ name: 'finished_at', type: 'datetime', nullable: true })
  finishedAt: Date | null;

  @Column({ name: 'summary', type: 'json', nullable: true })
  summary: Record<string, number> | null;

  @Column({ name: 'report', type: 'json', nullable: true })
  report: Record<string, unknown> | null;

  @Column({ name: 'error', type: 'varchar', length: 1000, nullable: true })
  error: string | null;
}
