import { DataSource } from 'typeorm';
import { CHANNEL_MASTER_IDS, ChannelName, PO_VERIFY_ACTION, TABLES } from '../../constants';
import { DetailsChannel, MasterChannel, MasterChannelSku, MasterFacility, MasterPurchaseOrder, MasterSku } from '../../entities';
import { CACHE_NS } from '../../constants/cache';
import { cached } from '../cache/cache.service';
import { cachedPepSkus } from '../masters/masters.cache';
import { CodeIndex, codeIndex, EXACT_MATCH, matchKey } from '../masters/master-match';
import { facilityPickOn } from '../facility-pick/facility-pick.settings';

export { matchKey };

/**
 * The master data one channel's POs are validated against, read once per run (read-only).
 * Keys are trimmed and lower-cased, so matching is case-insensitive (Zepto's codes are upper case in the master).
 */
export interface ChannelMasterData {
  channel: MasterChannel;
  /** ACTIVE master_channel_skus rows of this channel, by channel_code. Several rows for one code = ambiguous. */
  skusByCode: Map<string, MasterChannelSku[]>;
  /** The same rows by pep_code: what a reviewer can map a line to. */
  skusByPep: Map<string, MasterChannelSku[]>;
  /** The same rows by ean_code (SKU_ANY_CODE channels, e.g. Slikk sending an EAN its channel_code row does not hold). */
  skusByEan: Map<string, MasterChannelSku[]>;
  /** details_channels rows (delivery locations) of this channel that are active. */
  locations: DetailsChannel[];
  /** master_facilities by id, code and alias: the Uniware facility code of a location. */
  facilities: CodeIndex<MasterFacility>;
  /**
   * Release B (2026-12-07): the bill-to GSTINs of each facility's entities in the registry (Pre-FG owns them;
   * common_facility_entities through master_facilities.common_facility_id), by master_facilities.id, upper case.
   * A facility missing here has none there (the Address Mismatch check then falls back as before).
   */
  facilityGstins: Map<number, string[]>;
  /** master_skus by pep_code: name, brand, GST, MRP. */
  skus: Map<string, MasterSku>;
  /** 'Pick the facility on each PO' is on for this channel (2026-12-24; absent = off). */
  facilityPick?: boolean;
  /** Is this PO number already saved for this channel? */
  poExists: (poNumber: string) => Promise<boolean>;
}

const groupBy = <T>(rows: T[], key: (row: T) => string): Map<string, T[]> => {
  const map = new Map<string, T[]>();
  for (const row of rows) map.set(key(row), [...(map.get(key(row)) ?? []), row]);
  return map;
};

/** Reads (never writes) the master data, one channel at a time; master_skus is shared by all channels. */
export class MasterDataReader {
  private skus?: Map<string, MasterSku>;
  private facilities?: CodeIndex<MasterFacility>;
  private facilityGstins?: Map<number, string[]>;
  private readonly byChannel = new Map<ChannelName, ChannelMasterData | null>();

  constructor(private readonly db: DataSource) {}

  /** null when the channel has no master_channels row (or no id in constants/validation.ts). */
  async forChannel(name: ChannelName): Promise<ChannelMasterData | null> {
    if (!this.byChannel.has(name)) this.byChannel.set(name, await this.load(name));
    return this.byChannel.get(name) ?? null;
  }

  private async load(name: ChannelName): Promise<ChannelMasterData | null> {
    const id = CHANNEL_MASTER_IDS[name];
    const channel = id === undefined ? null : await this.db.getRepository(MasterChannel).findOneBy({ id });
    if (!channel) return null;
    this.skus ??= new Map((await this.db.getRepository(MasterSku).find()).map((s) => [matchKey(s.pepCode), s]));
    // switched-off mappings are not used (2026-10-28): a PO line with that code goes to review
    const channelSkus = await this.db.getRepository(MasterChannelSku).findBy({ channelId: id, isActive: true });
    const locations = await this.db.getRepository(DetailsChannel).findBy({ channelId: id, isActive: true });
    this.facilities ??= codeIndex(await this.db.getRepository(MasterFacility).find(), EXACT_MATCH);
    this.facilityGstins ??= gstinMap(await facilityGstinRows(this.db));
    return { ...build(this.db, channel, channelSkus, locations, this.facilities, this.facilityGstins, this.skus), facilityPick: await facilityPickOn(this.db, name) };
  }
}

type GstinRow = { id: number | string; gstin: string };

/** Every facility's registry bill-to GSTINs in ONE query (no per-facility read). */
const facilityGstinRows = (db: DataSource): Promise<GstinRow[]> => db.query<GstinRow[]>(
  `SELECT f.id, e.bill_to_gstin gstin FROM ${TABLES.MASTER_FACILITIES} f JOIN ${TABLES.COMMON_FACILITY_ENTITIES} e ON e.facility_id = f.common_facility_id
    WHERE e.bill_to_gstin IS NOT NULL AND TRIM(e.bill_to_gstin) <> ''`);

const gstinMap = (rows: GstinRow[]): Map<number, string[]> => {
  const out = new Map<number, string[]>();
  for (const r of rows) {
    const g = r.gstin.replace(/\s+/g, '').toUpperCase();
    const list = out.get(Number(r.id)) ?? [];
    if (!list.includes(g)) list.push(g);
    out.set(Number(r.id), list);
  }
  return out;
};

const build = (
  db: DataSource, channel: MasterChannel, channelSkus: MasterChannelSku[], locations: DetailsChannel[],
  facilities: CodeIndex<MasterFacility>, facilityGstins: Map<number, string[]>, skus: Map<string, MasterSku>,
): ChannelMasterData => ({
  channel,
  skusByCode: groupBy(channelSkus, (s) => matchKey(s.channelCode)),
  skusByPep: groupBy(channelSkus, (s) => matchKey(s.pepCode)),
  skusByEan: groupBy(channelSkus.filter((s) => s.eanCode), (s) => matchKey(s.eanCode)),
  locations,
  facilities,
  facilityGstins,
  skus,
  // A PO sent back from verification (po-verify) is cancelled: it no longer counts as a duplicate of itself.
  poExists: async (poNumber) => (await countLivePos(db, channel.displayName, poNumber)) > 0,
});

/**
 * The same master data for the PO PANELS only (review, approval, verify: what a person LOOKS at), from the shared cache
 * (part 2, 2026-11-10): every panel open read all ~2,500 PEP SKUs + the channel's SKUs, locations and facilities. Kept
 * CACHE_TTL_SECONDS and dropped by every master add / edit / switch / approval (CACHE_NS.MASTERS), so the panel shows a
 * master change at once. Anything that DECIDES (pipeline, submit, approve, re-check, send back) keeps MasterDataReader:
 * always read fresh from the DB. The rows come back as JSON (dates as text); no check reads a master's dates.
 */
export const panelMasterFor = async (db: DataSource, name: ChannelName): Promise<ChannelMasterData | null> => {
  const id = CHANNEL_MASTER_IDS[name];
  if (id === undefined) return null;
  const rows = await cached(CACHE_NS.MASTERS, `panel:channel:${id}`, async () => {
    const channel = await db.getRepository(MasterChannel).findOneBy({ id });
    if (!channel) return { channel: null, channelSkus: [], locations: [] };
    const [channelSkus, locations] = await Promise.all([
      db.getRepository(MasterChannelSku).findBy({ channelId: id, isActive: true }),
      db.getRepository(DetailsChannel).findBy({ channelId: id, isActive: true }),
    ]);
    return { channel, channelSkus, locations };
  });
  if (!rows.channel) return null;
  const [skus, facilities, gstins] = await Promise.all([
    cachedPepSkus(),
    cached(CACHE_NS.MASTERS, 'panel:facilities', () => db.getRepository(MasterFacility).find()),
    cached(CACHE_NS.MASTERS, 'panel:facility-gstins', () => facilityGstinRows(db)),
  ]);
  return {
    ...build(db, rows.channel, rows.channelSkus, rows.locations, codeIndex(facilities, EXACT_MATCH), gstinMap(gstins), new Map(skus.map((s) => [matchKey(s.pepCode), s]))),
    facilityPick: await facilityPickOn(db, name),
  };
};

/**
 * Saved POs with this channel + PO number, leaving out those cancelled by a verification send-back
 * (po_verifications, 2026-10-22). Without that table (its migration not run yet) every saved PO counts, as before.
 */
const countLivePos = async (db: DataSource, channel: string, poNumber: string): Promise<number> => {
  const orders = db.getRepository(MasterPurchaseOrder);
  try {
    return await orders
      .createQueryBuilder('o')
      .where('o.channel = :channel AND o.poNumber = :poNumber', { channel, poNumber })
      .andWhere(`o.uid NOT IN (SELECT v.po_uid FROM ${TABLES.PO_VERIFICATIONS} v WHERE v.action = :sentBack AND v.po_uid IS NOT NULL)`, {
        sentBack: PO_VERIFY_ACTION.SENT_BACK,
      })
      .getCount();
  } catch (err) {
    if ((err as { code?: string }).code !== 'ER_NO_SUCH_TABLE') throw err;
    return orders.countBy({ channel, poNumber });
  }
};
