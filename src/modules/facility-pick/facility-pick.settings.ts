import { DataSource, In } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { CHANNEL_MASTER_IDS, ChannelName, ERROR_CODES, FACILITY_PICK, FacilityPickSettings, LOG_SOURCE } from '../../constants';
import { AppState, MasterChannel } from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { channelOfDisplayName } from '../po-intake-control/intake-settings.service';

/*
 * The per-channel 'Pick the facility on each PO' switch (2026-12-24): one app_state row (no migration), all channels OFF
 * when nothing is stored. Read by the master data of a channel (validation) and by the PO panels.
 */

type Stored = { channels?: string[]; updatedBy?: string | null; updatedAt?: string | null; history?: FacilityPickSettings['history'] };

const read = async (db: DataSource): Promise<Stored> => ((await db.getRepository(AppState).findOneBy({ key: FACILITY_PICK.KEY }))?.value ?? {});

/** Is the switch on for this channel (one row read by key). */
export const facilityPickOn = async (db: DataSource, channel: ChannelName): Promise<boolean> => (await read(db)).channels?.includes(channel) ?? false;

/** Same, for a po_uploads.channel (the master DISPLAY name, e.g. 'BigBasket'): mapped to its channel key first. */
export const facilityPickOnUpload = async (displayName: string | null): Promise<boolean> => {
  const channel = await channelOfDisplayName(displayName);
  return channel ? facilityPickOn(AppDataSource, channel as ChannelName) : false;
};

const allChannels = Object.keys(CHANNEL_MASTER_IDS) as ChannelName[];

export const getFacilityPick = async (): Promise<FacilityPickSettings> => {
  const v = await read(AppDataSource);
  const rows = await AppDataSource.getRepository(MasterChannel).find({ select: ['id', 'displayName'], where: { id: In(Object.values(CHANNEL_MASTER_IDS)) } });
  const label = new Map(rows.map((r) => [r.id, r.displayName]));
  return {
    channels: allChannels
      .filter((c) => label.has(CHANNEL_MASTER_IDS[c]))
      .map((c) => ({ channel: c, label: label.get(CHANNEL_MASTER_IDS[c]) ?? c, on: v.channels?.includes(c) ?? false }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    updatedBy: v.updatedBy ?? null,
    updatedAt: v.updatedAt ?? null,
    history: (v.history ?? []).slice(0, FACILITY_PICK.HISTORY_MAX),
  };
};

/** PUT: one channel on / off; kept in the row's short history. */
export const saveFacilityPick = async (channel: unknown, on: unknown, by: { email: string }): Promise<FacilityPickSettings> => {
  if (typeof channel !== 'string' || !allChannels.includes(channel as ChannelName)) throw appError(ERROR_CODES.FACILITY_PICK_BAD, `unknown channel ${String(channel)}`);
  if (typeof on !== 'boolean') throw appError(ERROR_CODES.FACILITY_PICK_BAD, 'on must be true or false');
  const v = await read(AppDataSource);
  const now = new Set(v.channels ?? []);
  if (now.has(channel) === on) return getFacilityPick();
  if (on) now.add(channel); else now.delete(channel);
  const at = new Date().toISOString();
  const next: Stored = {
    channels: [...now], updatedBy: by.email, updatedAt: at,
    history: [{ channel: channel as ChannelName, to: on, by: by.email, at }, ...(v.history ?? [])].slice(0, FACILITY_PICK.HISTORY_MAX),
  };
  await AppDataSource.getRepository(AppState).save({ key: FACILITY_PICK.KEY, value: next, updatedAt: new Date() });
  log.info(LOG_SOURCE.APP, `[facility-pick] ${by.email}: ${channel}=${on}`);
  return getFacilityPick();
};
