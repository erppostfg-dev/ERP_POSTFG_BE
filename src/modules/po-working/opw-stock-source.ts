import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { ERROR_CODES, OPW_STOCK } from '../../constants';
import { appError } from '../../utils/AppError';
import { decodeText } from '../intransit/io';
import { fetchInput, resolveStored } from '../intransit/s3/inputs';

/*
 * Where Open PO Working's daily stock comes from (step 2, 2026-12-07): the in-transit robot's daily Uniware files in S3
 * (inventory/Daily Inputs/<FY>/<Month>/<day>/<file>/...). READ ONLY: the robot's own resolver picks the newest copy of
 * each file on or before the day (a deleted copy = the older one), exactly what the in-transit report uses. Nothing in
 * S3 is written or moved. Kept apart from the loader so tests hand in their own files.
 */

export interface OpwDailyFile { name: string; day: string; key: string }
export interface OpwStockSource {
  /**
   * The newest copy of each of the three files on or before `day` (IST) + the purchase orders file when there is one
   * (optional, step 4). Throws OPW_STOCK_NO_FILES when one of the three is missing.
   */
  find(day: string): Promise<OpwDailyFile[]>;
  /** The file's text (UTF-8, BOM dropped). */
  read(file: OpwDailyFile): Promise<string>;
}

const NAMES = Object.values(OPW_STOCK.FILES) as string[];

export const s3StockSource: OpwStockSource = {
  find: async (day) => {
    const { files } = await resolveStored(day);
    const found: OpwDailyFile[] = [];
    for (const name of NAMES) {
      const f = files.find((x) => x.name === name);
      if (f?.key && f.date) found.push({ name, day: f.date, key: f.key });
    }
    const missing = NAMES.filter((n) => !found.some((f) => f.name === n));
    if (missing.length) throw appError(ERROR_CODES.OPW_STOCK_NO_FILES, missing.join(', '));
    const po = files.find((x) => x.name === OPW_STOCK.PURCHASE_FILE);
    if (po?.key && po.date) found.push({ name: OPW_STOCK.PURCHASE_FILE, day: po.date, key: po.key });
    return found;
  },
  read: async (file) => {
    // The robot's downloader writes to a file (checked, retried); we read it back and remove our own temp copy.
    const tmp = path.join(os.tmpdir(), `opw-stock-${randomUUID()}.csv`);
    try {
      await fetchInput(file.key, tmp);
      return decodeText(await fsp.readFile(tmp));
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
    }
  },
};
