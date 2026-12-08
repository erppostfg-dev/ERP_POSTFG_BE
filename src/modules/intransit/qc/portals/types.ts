import type { QcPortal, QcPortalReportKind, QcPortalStatus } from '../../../../constants';
import type { LedgerEntry } from './ledger';

/*
 * A portal robot job (run-worker kind 'qc-portal', 2026-12-03) and what it hands back. The worker never touches the
 * database: before it clicks Request it ASKS the main process to claim the day's ledger row and waits for the answer
 * (WorkerAsk / WorkerAnswer over IPC); after the click it tells it the click time (op 'update').
 */

export interface PortalJobReport {
  report: QcPortalReportKind;
  /** request = claim + click, then look for the report; collect = only look for the report the ledger row names. */
  action: 'request' | 'collect';
  /** The ledger row to claim (request) or the one already there (collect). */
  entry: LedgerEntry;
}

export interface PortalCreds {
  user: string;
  password?: string;
  pan?: string;
}

export interface PortalJob {
  kind: 'qc-portal';
  portal: QcPortal;
  /** collect = never claim or click (the second look after the wait). */
  mode: 'full' | 'collect';
  lookOnly: boolean;
  reports: PortalJobReport[];
  creds: PortalCreds;
  /** The saved login is read from and written to this folder. */
  cacheDir: string;
  /** Downloaded files go here. */
  outDir: string;
  asOf: string;
  /** How long to look for a ready report row (ms). */
  lookMs: number;
  browser: 'new' | 'shell';
  light: boolean;
}

export interface PortalJobOutcome {
  report: QcPortalReportKind;
  status: QcPortalStatus;
  message?: string;
  /** The downloaded file (in outDir) when status is fetched. */
  file?: string;
  clickedAt?: string;
  /** IST hh:mm a mailed login code was used. */
  codeUsedAt?: string;
}

export interface PortalJobResult {
  portal: QcPortal;
  outcomes: PortalJobOutcome[];
  /** Worker memory at the end (MB), for the log. */
  rssMb?: number;
}

export type WorkerAsk =
  | { type: 'ask'; id: number; op: 'claim'; entry: LedgerEntry }
  | { type: 'ask'; id: number; op: 'update'; key: string; patch: Partial<LedgerEntry> }
  /** Before a login with a mailed code: may it (the day's cap, a block)? Counted when ok (2026-12-08). */
  | { type: 'ask'; id: number; op: 'login' }
  /** The portal showed a CAPTCHA / Cloudflare page: no more visits today. */
  | { type: 'ask'; id: number; op: 'block'; why: string };

export interface WorkerAnswer {
  type: 'answer';
  id: number;
  ok: boolean;
  /** claim refused: the row already there (collect it), or null with a reason. */
  entry?: LedgerEntry | null;
  reason?: string;
}
