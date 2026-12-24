import { CHANNELS, ChannelName } from './channels';
import { ROLES } from './auth';

/*
 * Facility selection (PRD tab 'B2B Order Repunching' top section, 2026-12-24; trigger Flipkart Qcom, backlog C17):
 *   - a switch PER CHANNEL (Users & Roles > Settings > Facility): 'Pick the facility on each PO';
 *   - the reviewer may ship a PO from another warehouse than its location's master warehouse, for THIS PO only, with a
 *     reason; the PO + sale order CSV take it, the master is unchanged unless 'Also update the channel master' is ticked
 *     (applied when the PO is approved, by the approver; in Processed only Operations Manager / admin / developer);
 *   - in Processed the facility may be changed while the CSV was never downloaded, not uploaded and not created in
 *     Uniware (after that: re-punch for wrong facility);
 *   - every pick that differs from the master = one po_facility_exceptions row (analytics + timeline).
 * Nothing changes for a channel whose switch is off (default: all off).
 */
export const FACILITY_PICK = {
  KEY: 'facility-pick:settings',
  ROUTE_SETTINGS: '/facility-pick/settings',
  ROUTE_EDIT: '/:uploadId/facility',
  /**
   * Channels whose own-GSTIN reading ('Shipped From GSTIN') is new (2026-12-24): their Address Mismatch check runs only
   * with the switch on, so turning the code on changes nothing until the channel is switched on.
   */
  CHECK_ONLY_WHEN_ON: [CHANNELS.FLIPKART_QCOM] as readonly ChannelName[],
  REASONS: {
    wrong_master: 'The master maps this location to the wrong warehouse',
    billed_other: 'The PO is billed / shipped from another warehouse',
    stock_elsewhere: 'The stock is in another warehouse',
    channel_asked: 'The channel asked for another warehouse',
    other: 'Other',
  } as Record<string, string>,
  NOTE_MAX: 500,
  HISTORY_MAX: 20,
  LOG_FIELD: 'facility',
  LOG_REMARK: (reason: string, note: string | null) => `Facility changed: ${reason}${note ? `: ${note}` : ''}`,
  MASTER_REMARK: (channel: string, po: string, upload: string) => `From PO ${po} (${channel}, upload ${upload}): facility picked on the PO`,
  /** May tick 'Also update the channel master' in Processed (in review the approver applies it on approval). */
  MASTER_ROLES: [ROLES.ADMIN, ROLES.DEVELOPER, 'operations-manager'] as readonly string[],
  /** The CSV after a facility change in Processed: a new file next to the old one (the old one is kept). */
  /** The Uniware CSV column a facility change rewrites (UNIWARE_CSV.HEADERS). */
  CSV_COLUMN: 'Facility Code',
  CSV_NAME: (base: string, n: number) => base.replace(/\.csv$/i, `_facility${n}.csv`),
} as const;

export const FACILITY_SOURCE = { REVIEW: 'review', PROCESSED: 'processed' } as const;
export type FacilitySource = (typeof FACILITY_SOURCE)[keyof typeof FACILITY_SOURCE];

export interface FacilityPickSettings {
  channels: { channel: ChannelName; label: string; on: boolean }[];
  updatedBy: string | null;
  updatedAt: string | null;
  history: { channel: ChannelName; to: boolean; by: string; at: string }[];
}
