import { D2C_VENDOR_ITEMS } from '../../constants';
import { decodeText, tokenizeCsv } from '../intransit/io';
import { unpack } from '../intransit/sources/files';
import { createJob, UniwareApi, waitForJob } from '../intransit/sources/uniware';

/*
 * A vendor's list at a warehouse (2026-12-15, read only): Uniware's export job "Vendor Item Master" with Facility = the
 * warehouse (probe 2026-12-15: KOL_WAREHOUSE 731 rows in 21 s; headers "Vendor Code","Vendor SkuCode","Product Code",
 * "Enabled" with 'true' / 'false'). The whole warehouse comes back; the vendor is picked here (any case). A product is
 * matched on its Product Code, never the Vendor SkuCode (they can differ). Same job helpers as the Item Master
 * (uniware-sku-sync/item-master.ts).
 */

export interface VendorCatalog {
  /** Rows of this vendor. */
  rows: number;
  /** Product codes on the vendor's list (lower case). */
  present: Set<string>;
  /** Products whose only rows are switched off (lower case); empty when the file has no Enabled column. */
  disabled: Set<string>;
  hasEnabled: boolean;
}

const H = D2C_VENDOR_ITEMS.HEADERS;
/** A UTF-8 byte-order mark (Excel / Uniware files may start with one). */
const BOM = String.fromCharCode(0xfeff);

/** Reads the export (bytes as downloaded, or text) for one vendor. Throws when the vendor or product column is missing. */
export const parseVendorCatalog = (raw: Uint8Array | string, vendor: string): VendorCatalog => {
  const text = typeof raw === 'string' ? raw : decodeText(raw);
  const table = tokenizeCsv(text.startsWith(BOM) ? text.slice(1) : text);
  const header = (table[0] ?? []).map((h) => (h.startsWith(BOM) ? h.slice(1) : h).trim().toLowerCase());
  const col = (names: readonly string[]) => header.findIndex((h) => names.includes(h));
  const vi = col(H.VENDOR);
  const si = col(H.SKU);
  const ei = col(H.ENABLED);
  if (vi < 0 || si < 0) {
    throw new Error(`${D2C_VENDOR_ITEMS.EXPORT.JOB} export: ${vi < 0 ? 'no Vendor Code column' : 'no Product Code column'} (header: ${header.join(', ').slice(0, 200) || 'empty'})`);
  }
  const want = vendor.trim().toLowerCase();
  const present = new Set<string>();
  const on = new Set<string>();
  const off = new Set<string>();
  let rows = 0;
  for (const r of table.slice(1)) {
    if ((r[vi] ?? '').trim().toLowerCase() !== want) continue;
    const sku = (r[si] ?? '').trim().toLowerCase();
    if (!sku) continue;
    rows++;
    present.add(sku);
    if (ei >= 0 && (r[ei] ?? '').trim().toLowerCase() === 'false') off.add(sku);
    else on.add(sku);
  }
  return { rows, present, disabled: new Set([...off].filter((s) => !on.has(s))), hasEnabled: ei >= 0 };
};

/** How the step gets a warehouse's export (tests inject a fixture). `base` = ask for the base columns only. */
export type VendorCatalogFetcher = (facility: string, base?: boolean) => Promise<Uint8Array | string>;

/** The live export: one ONETIME job at the warehouse, waited for, downloaded (unzipped when zipped). */
export const uniwareVendorCatalogFetcher = (api: UniwareApi): VendorCatalogFetcher => async (facility, base = false) => {
  const { JOB, COLUMNS, BASE_COLUMNS } = D2C_VENDOR_ITEMS.EXPORT;
  const job = await createJob(api, { exportJobTypeName: JOB, exportColums: [...(base ? BASE_COLUMNS : COLUMNS)], exportFilters: [] }, facility);
  const filePath = await waitForJob(api, job, facility);
  return unpack(await api.download(filePath), `${JOB} export`);
};
