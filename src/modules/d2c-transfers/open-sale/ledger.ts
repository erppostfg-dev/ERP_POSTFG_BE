import { AppDataSource } from '../../../config/data-source';
import { D2C_STATE_KEY, TABLES } from '../../../constants';
import { OPEN_SALE_MAIL, OPEN_SALE_STATUS, OpenSaleMode, OpenSaleStatus } from '../../../constants/d2c-open-sale';
import { jsonOf } from '../settings';
import { ApplyResult } from './apply.service';

/*
 * The Open Sale mail record (plan v2 s.5): app_state 'd2c:open-sale-mail'. What each looked-at mail did, the last
 * applied report (to refuse older / repeated ones) and the Gmail ids already handled. No table.
 */

export interface OpenSaleEntry {
  gmailId: string;
  receivedAt: string;
  from: string;
  upTo: string | null;
  fileName: string | null;
  sha256: string | null;
  fileUrl: string | null;
  batchId: string | null;
  mode: OpenSaleMode;
  modeReason: string | null;
  status: OpenSaleStatus;
  reason: string | null;
  counts: ApplyResult['counts'] | null;
  transfers: ApplyResult['transfers'];
  problems: ApplyResult['problems'];
  notes: ApplyResult['notes'];
  cancelled: ApplyResult['cancelled'];
  kept: ApplyResult['kept'];
  at: string;
}

export interface OpenSaleRecord {
  lastCheckAt: string | null;
  lastError: string | null;
  lastApplied: { gmailId: string; receivedAt: string; upTo: string; sha256: string; batchId: string } | null;
  /** Gmail ids handled (any status but failed), newest last. */
  seen: string[];
  /** Mails with the subject from someone not trusted: the address only. */
  ignored: { gmailId: string; from: string; at: string }[];
  /** Failures already notified (first failure only). */
  failedNotified: string[];
  mails: OpenSaleEntry[];
}

export const EMPTY_RECORD: OpenSaleRecord = { lastCheckAt: null, lastError: null, lastApplied: null, seen: [], ignored: [], failedNotified: [], mails: [] };

export const readRecord = async (): Promise<OpenSaleRecord> => {
  const [row] = await AppDataSource.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [D2C_STATE_KEY.OPEN_SALE_MAIL]);
  return { ...EMPTY_RECORD, ...jsonOf<Partial<OpenSaleRecord>>(row?.value, {}) };
};

export const saveRecord = (r: OpenSaleRecord) => AppDataSource.query(
  `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), NOW())
   ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
  [D2C_STATE_KEY.OPEN_SALE_MAIL, JSON.stringify(r)],
);

/** Entries a newer look at the same mail replaces: a failure, and a dry run (only a preview; user, 2026-12-11). */
const REPLACED_BY_A_NEWER_LOOK: readonly OpenSaleStatus[] = [OPEN_SALE_STATUS.FAILED, OPEN_SALE_STATUS.DRY_RUN];

/**
 * The record with one more entry (newest first, sizes kept). An earlier failed or dry-run entry of the same mail is
 * dropped, so the page shows the latest result only. A failed mail is not "seen", so it is tried again; nor is a mail
 * looked at by a dry run someone asked for (the real run must still use it).
 */
export const withEntry = (r: OpenSaleRecord, e: OpenSaleEntry, markSeen = true): OpenSaleRecord => {
  const mails = [e, ...r.mails.filter((m) => !(m.gmailId === e.gmailId && REPLACED_BY_A_NEWER_LOOK.includes(m.status)))].slice(0, OPEN_SALE_MAIL.KEEP_MAILS);
  const seen = !markSeen || e.status === OPEN_SALE_STATUS.FAILED ? r.seen : [...r.seen.filter((id) => id !== e.gmailId), e.gmailId].slice(-OPEN_SALE_MAIL.KEEP_SEEN);
  return { ...r, mails, seen };
};

/** A fresh entry with nothing done yet. */
export const entryOf = (base: Pick<OpenSaleEntry, 'gmailId' | 'receivedAt' | 'from' | 'upTo' | 'mode' | 'modeReason'>): OpenSaleEntry => ({
  ...base, fileName: null, sha256: null, fileUrl: null, batchId: null, status: OPEN_SALE_STATUS.FAILED, reason: null, counts: null,
  transfers: [], problems: [], notes: [], cancelled: [], kept: [], at: new Date().toISOString(),
});
