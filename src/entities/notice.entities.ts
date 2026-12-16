import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';
import { TABLES } from '../constants/db';

/**
 * One notice (2026-11-10, constants/notices.ts): one row even when it goes to everyone (to_user_id NULL). Deleted 2
 * days after created_at. reply_to_id = the notice it answers (may be gone already).
 */
@Entity({ name: TABLES.NOTICES })
@Index('idx_notices_created', ['createdAt'])
@Index('idx_notices_expires', ['expiresAt'])
export class Notice {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'from_user_id', type: 'int' })
  fromUserId: number;

  /** NULL = everyone. */
  @Column({ name: 'to_user_id', type: 'int', nullable: true })
  toUserId: number | null;

  @Column({ name: 'text', type: 'varchar', length: 500 })
  text: string;

  /** An in-app page path, or NULL. */
  @Column({ name: 'link', type: 'varchar', length: 300, nullable: true })
  link: string | null;

  @Column({ name: 'reply_to_id', type: 'bigint', nullable: true })
  replyToId: string | null;

  /** The start of the notice it answers (kept here: that notice may be deleted first). */
  @Column({ name: 'reply_quote', type: 'varchar', length: 60, nullable: true })
  replyQuote: string | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  /*
   * 2026-12-09 groups: to_user_id NULL + all three NULL = everyone; otherwise the notice goes to every active person with
   * one of these roles OR in one of these PO Overview teams OR in this list (picked + @mentioned), ONCE each (worked out
   * when the bell is read: still one row per notice).
   */
  @Column({ name: 'to_roles', type: 'json', nullable: true })
  toRoles: string[] | null;

  @Column({ name: 'to_teams', type: 'json', nullable: true })
  toTeams: string[] | null;

  @Column({ name: 'to_users', type: 'json', nullable: true })
  toUsers: number[] | null;

  /** The people @mentioned in the text (also in to_users): their copy says "mentioned you". */
  @Column({ name: 'mentions', type: 'json', nullable: true })
  mentions: number[] | null;

  /** Important: red, its own sound, stays on screen until OK. */
  @Column({ name: 'important', type: 'boolean', default: false })
  important: boolean;

  /** Important + "also email" (NOTICES.EMAIL): emailed after 15 min to whoever has not seen it. */
  @Column({ name: 'email_wanted', type: 'boolean', default: false })
  emailWanted: boolean;

  /** The email job took it (sent, or nobody left to email). */
  @Column({ name: 'emailed_at', type: 'datetime', precision: 6, nullable: true })
  emailedAt: Date | null;

  /**
   * Shown until then, deleted after (sender picks 1 / 2 / 7 days). NULL = created_at + 2 days (rows written by the old
   * code while dev / prod still run it after the migration: nullable so that code keeps working).
   */
  @Column({ name: 'expires_at', type: 'datetime', precision: 6, nullable: true })
  expiresAt: Date | null;
}

/** 2026-12-09: who has seen which notice (one row per person per notice they opened): "Seen 7 of 12" + who to email. */
@Entity({ name: TABLES.NOTICE_READS })
@Index('idx_notice_reads_user', ['userId'])
export class NoticeRead {
  @PrimaryColumn({ name: 'notice_id', type: 'bigint' })
  noticeId: string;

  @PrimaryColumn({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ name: 'read_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  readAt: Date;

  /** fk_notice_reads_notice: gone with its notice. */
  @ManyToOne(() => Notice, { onDelete: 'CASCADE', onUpdate: 'NO ACTION' })
  @JoinColumn({ name: 'notice_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_notice_reads_notice' })
  notice?: Notice;
}

/** The newest notice id each person has seen (opened the bell): everything up to it counts as read. */
@Entity({ name: TABLES.NOTICE_SEEN })
export class NoticeSeen {
  @PrimaryColumn({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ name: 'seen_id', type: 'bigint' })
  seenId: string;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}

/**
 * 2026-12-16 Web Push (NOTICES.PUSH): one browser of one person that turned on pop-ups with POST FG closed. endpoint +
 * p256dh + auth = what the browser gave (the push service address and its encryption keys); endpoint_hash = sha256 of
 * the endpoint (unique: the same browser signing in as someone else moves the row); app_key = which server keys made it.
 */
@Entity({ name: TABLES.PUSH_SUBSCRIPTIONS })
@Index('idx_push_subscriptions_user', ['userId'])
@Index('uq_push_subscriptions_endpoint', ['endpointHash'], { unique: true })
export class PushSubscription {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id: string;

  @Column({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ name: 'app_key', type: 'char', length: 16 })
  appKey: string;

  @Column({ name: 'endpoint_hash', type: 'char', length: 64 })
  endpointHash: string;

  @Column({ name: 'endpoint', type: 'varchar', length: 1000 })
  endpoint: string;

  @Column({ name: 'p256dh', type: 'varchar', length: 200 })
  p256dh: string;

  @Column({ name: 'auth', type: 'varchar', length: 200 })
  auth: string;

  @Column({ name: 'user_agent', type: 'varchar', length: 300, nullable: true })
  userAgent: string | null;

  /** Failed sends in a row (not 'gone'); removed after NOTICES.PUSH.FAIL_MAX. */
  @Column({ name: 'fail_count', type: 'int', default: 0 })
  failCount: number;

  @Column({ name: 'last_error', type: 'varchar', length: 300, nullable: true })
  lastError: string | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  createdAt: Date;

  /** Turned on / seen again from that browser (each POST FG page load refreshes it). */
  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}
