import { ERROR_CODES, ITEM_MASTER_COLUMNS as COL, ITEM_MASTER_REQUIRED, UNIWARE_SKU_SYNC } from '../../constants';
import { appError } from '../../utils/AppError';
import { decodeText, tokenizeCsv } from '../intransit/io';
import { unpack } from '../intransit/sources/files';
import { createJob, UniwareApi, waitForJob } from '../intransit/sources/uniware';
import type { Part } from '../intransit/masters-import';

/*
 * Uniware's Item Master (2026-12-02, owner): the export job "Item Master" (export/job/create + export/job/status, the
 * same client and job helpers as the in-transit Uniware exports, sources/uniware.ts), read into one item per SKU code.
 * A BUNDLE comes once per part (Component Product Code / Component Quantity); every other column repeats. All values
 * are kept as Uniware wrote them (trimmed; '' = blank): the sync's rules decide what a blank means.
 */

export interface ItemMasterItem {
  code: string;
  name: string;
  categoryCode: string;
  /** "Category Name" (PACKAGING_MATERIAL, DRY, SINGLE ...). */
  category: string;
  brand: string;
  mrp: string;
  ean: string;
  hsn: string;
  taxTypeCode: string;
  /** "GST Tax Type Code" (18, 05, GST2_5, DEFAULT_GST ...). */
  gstCode: string;
  enabled: boolean;
  /** SIMPLE | BUNDLE */
  type: string;
  skuType: string;
  skuCategory: string;
  updated: string;
  /** A BUNDLE's parts in Uniware's order (a part listed twice: the first row counts). */
  components: Part[];
}

export interface ItemMaster {
  items: ItemMasterItem[];
  /** Data rows of the file (a bundle counts once per part). */
  rows: number;
}

/** Reads the Item Master CSV (bytes as downloaded, or text). Refused when a column the sync needs is missing. */
export const parseItemMaster = (raw: Uint8Array | string): ItemMaster => {
  const table = tokenizeCsv(typeof raw === 'string' ? raw.replace(/^\uFEFF/, '') : decodeText(raw));
  const header = (table[0] ?? []).map((h) => h.replace(/^\uFEFF/, '').trim());
  const missing = ITEM_MASTER_REQUIRED.filter((c) => !header.includes(c));
  if (!table.length || missing.length) throw appError(ERROR_CODES.UNIWARE_SKU_SYNC_BAD_FILE, `columns missing: ${missing.join(', ') || 'the whole header'}`);
  const at = (r: string[], col: string): string => {
    const i = header.indexOf(col);
    return i < 0 ? '' : (r[i] ?? '').trim();
  };
  const byCode = new Map<string, ItemMasterItem>();
  let rows = 0;
  for (const r of table.slice(1)) {
    if (!r.some((c) => c.trim())) continue;
    rows++;
    const code = at(r, COL.CODE);
    if (!code) continue;
    const key = code.toLowerCase();
    let item = byCode.get(key);
    if (!item) {
      item = {
        code, name: at(r, COL.NAME), categoryCode: at(r, COL.CATEGORY_CODE), category: at(r, COL.CATEGORY), brand: at(r, COL.BRAND), mrp: at(r, COL.MRP),
        ean: at(r, COL.EAN), hsn: at(r, COL.HSN), taxTypeCode: at(r, COL.TAX_TYPE), gstCode: at(r, COL.GST), enabled: at(r, COL.ENABLED).toLowerCase() === 'true',
        type: at(r, COL.TYPE).toUpperCase(), skuType: at(r, COL.SKU_TYPE), skuCategory: at(r, COL.SKU_CATEGORY), updated: at(r, COL.UPDATED), components: [],
      };
      byCode.set(key, item);
    }
    const part = at(r, COL.COMPONENT);
    if (part && !item.components.some((p) => p.sku.toLowerCase() === part.toLowerCase())) {
      const qty = Number(at(r, COL.COMPONENT_QTY));
      item.components.push({ sku: part, qty: Number.isInteger(qty) && qty > 0 ? qty : 1 });
    }
  }
  return { items: [...byCode.values()], rows };
};

/** How the sync gets the Item Master (tests inject a fixture instead). */
export type ItemMasterFetcher = () => Promise<Uint8Array | string>;

/**
 * The live Item Master: one ONETIME export job with Facility UNIWARE_SKU_SYNC.FACILITY (a real facility: with
 * TEST_FACILITY Uniware cancels the job), waited for, downloaded (unzipped when zipped). The client logs in with the
 * password grant only (one live token per Uniware user; a refresh grant would end the token others hold).
 */
export const uniwareItemMasterFetcher = (api: UniwareApi): ItemMasterFetcher => async () => {
  const { exportJobTypeName, exportColums } = UNIWARE_SKU_SYNC.EXPORT;
  const job = await createJob(api, { exportJobTypeName, exportColums: [...exportColums], exportFilters: [] }, UNIWARE_SKU_SYNC.FACILITY);
  const filePath = await waitForJob(api, job, UNIWARE_SKU_SYNC.FACILITY);
  return unpack(await api.download(filePath), 'Item Master export');
};
