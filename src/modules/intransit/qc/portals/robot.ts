import type { Page } from 'playwright';
import type { LedgerEntry } from './ledger';
import type { PortalJob, PortalJobReport } from './types';

/*
 * What each portal's page robot does (zepto.ts, purplle.ts, instamart.ts; 2026-12-03). job.ts runs them: prepare the
 * request (form filled, nothing sent), then - only after the main process has claimed the day's ledger row - submit;
 * later collect the report the row names. look() only looks (QC_ROBOTS_LOOK_ONLY).
 */

export type CollectResult = { state: 'ready'; file: string } | { state: 'pending'; note?: string } | { state: 'failed'; message: string };

export interface PageRobot {
  /** The portal prepares the report in a list (collect later); false = the click itself hands over the file. */
  queued: boolean;
  /** Fill the request (nothing sent yet); returns what the list showed before (the ledger's rowHint). */
  prepare(page: Page, r: PortalJobReport, job: PortalJob): Promise<string>;
  /** Send the request; returns the file when the click hands it over at once. */
  submit(page: Page, r: PortalJobReport, job: PortalJob): Promise<string | null>;
  /** Look for the report the ledger row names until `untilMs`; download it when ready. */
  collect(page: Page, entry: LedgerEntry, r: PortalJobReport, job: PortalJob, untilMs: number): Promise<CollectResult>;
  /** Look only: what it would collect now, in words. */
  look(page: Page, r: PortalJobReport, job: PortalJob): Promise<string>;
}

export const reportFile = (job: PortalJob, file: string): string => `${job.outDir}/${file.replace(/\.csv$/i, '')}-portal`;
