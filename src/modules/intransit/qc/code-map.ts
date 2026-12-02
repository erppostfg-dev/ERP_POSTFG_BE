import { AppDataSource } from '../../../config/data-source';
import { QC_CHANNELS, QC_CODE_MAP_COLUMNS, QC_CODE_SOURCE, TABLES } from '../../../constants';

/*
 * QC Code Map.csv (the QC report's code master, 2026-12-02), read from the database (SELECTs only): one row per
 * (channel, code) or EAN, in the order the report tries them (qc/inventory.ts codeResolver):
 *   In-transit channel SKU map   intransit_channel_sku_map rows of the QC channels (is_active; Consider = No when 0)
 *   Channel SKU master           master_channel_skus rows of the QC channels (channel_code, ean_code; is_active)
 *   EAN (product master)         master_skus.ean_code (any channel)
 * Channel = the report's channel name (QC_CHANNELS), whatever spelling the master uses.
 */

const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());
const csvCell = (v: string): string => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** Report channel name of a master channel name (null = not a QC channel). */
const channelOf = (name: string): string | null => QC_CHANNELS.find((c) => c.master.includes(name.trim().toLowerCase()))?.name ?? null;

export const qcCodeMapFromDb = async (): Promise<string> => {
  const q = <T>(sql: string) => AppDataSource.query(sql) as Promise<T[]>;
  const names = [...new Set(QC_CHANNELS.flatMap((c) => c.master))];
  const list = names.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ');
  const rows: string[][] = [[...QC_CODE_MAP_COLUMNS]];

  const im = await q<{ channel: string; code: string; sku: string; consider: number }>(
    `SELECT channel, channel_sku_code code, sku_code sku, consider FROM ${TABLES.INTRANSIT_CHANNEL_SKU_MAP}
      WHERE is_active = 1 AND LOWER(TRIM(channel)) IN (${list}) ORDER BY id`);
  for (const r of im) {
    const ch = channelOf(s(r.channel));
    if (ch && s(r.code) && s(r.sku)) rows.push([ch, s(r.code), '', s(r.sku), QC_CODE_SOURCE.INTRANSIT_MAP, Number(r.consider) === 0 ? 'No' : '']);
  }
  const cm = await q<{ channel: string; code: string | null; ean: string | null; sku: string }>(
    `SELECT channel_name channel, channel_code code, ean_code ean, pep_code sku FROM ${TABLES.MASTER_CHANNEL_SKUS}
      WHERE is_active = 1 AND LOWER(TRIM(channel_name)) IN (${list}) ORDER BY id`);
  for (const r of cm) {
    const ch = channelOf(s(r.channel));
    if (ch && s(r.sku) && (s(r.code) || s(r.ean))) rows.push([ch, s(r.code), s(r.ean), s(r.sku), QC_CODE_SOURCE.CHANNEL_MASTER, '']);
  }
  const ms = await q<{ ean: string; sku: string }>(
    `SELECT ean_code ean, pep_code sku FROM ${TABLES.MASTER_SKUS} WHERE ean_code IS NOT NULL AND TRIM(ean_code) <> '' ORDER BY id`);
  for (const r of ms) rows.push(['', '', s(r.ean), s(r.sku), QC_CODE_SOURCE.EAN_PRODUCT, '']);
  return `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
};
