/*
 * PO upload in the PEPIMS format (2026-12-30, the team: raw material POs and POs made by hand were typed into PEPIMS only).
 * PO Overview > Upload PO: one Excel / CSV with a row per product, several POs per file, checked first (nothing saved),
 * then saved ALL OR NOTHING straight into PO Overview: no sale order code, no Uniware, no price check. Our own sales
 * channels are refused (they have their own way in, with the price check). May be removed later: everything is in
 * constants / modules / routes "manual-po" + the switch below.
 */
export const MANUAL_PO = {
  BASE: '/manual-pos',
  ROUTES: { FORMAT: '/format', CHECK: '/check', APPLY: '/', SETTINGS: '/settings' },
  /** app_state key of the ON / OFF switch (no row = ON). */
  SETTINGS_KEY: 'manual-po:settings',
  MAX_ROWS: 2000,
  FILE_NAME_MAX: 200,
  TEXT_MAX: 255,
  QTY_MAX: 10_000_000,
  MONEY_MAX: 1_000_000_000,
  /** "Total" row against the sum of its lines: quantity exact, money within this (Rs, rounding). */
  TOTAL_TOLERANCE: 1,
  /** A PO date further than this from today is a typing mistake. */
  DATE_DAYS: 366,
  /** Sr/ No of the row that closes a PO. */
  TOTAL_WORD: /^(grand\s*)?total$/i,
  REMARK: (file: string) => `Added by hand (PO format)${file ? `: ${file}` : ''}`,
} as const;

export type ManualPoField = 'platform' | 'location' | 'poDate' | 'poNumber' | 'srNo' | 'productName' | 'skuCode' | 'labelCode' | 'qty' | 'gmv' | 'poValue';

/** The file's columns in order; names = PEPIMS's own bulk template (user, 2026-12-30); `also` = the names of the team's first file (still read). */
export const MANUAL_PO_COLUMNS: readonly { key: ManualPoField; label: string; also: readonly string[]; help: string; example: string }[] = [
  { key: 'platform', label: 'Channel', also: ['Platform'], help: 'Who the PO is for (vendor, buyer, person). Not one of our sales channels.', example: 'Archeesh Health Care' },
  { key: 'location', label: 'Location', also: [], help: 'Where it goes.', example: 'Mumbai HO' },
  { key: 'poDate', label: 'PO Date (YYYY-MM-DD)', also: ['PO Date'], help: 'Write it as 2026-12-29 (year-month-day). The same on every row of the PO.', example: '2026-12-29' },
  { key: 'poNumber', label: 'PO Number', also: [], help: 'The same on every row of the PO. A PO number already in POST FG is refused.', example: 'AHPL/PO/2026-27/1064' },
  { key: 'srNo', label: 'Sr/ No', also: ['Sr No', 'Sr. No'], help: '1, 2, 3 ... "Total" on the last row of a PO (optional: checked against the lines).', example: '1' },
  { key: 'productName', label: 'SKU Name', also: ['Product Name'], help: 'Name of the product or material.', example: 'AOS L46 235KGS' },
  { key: 'skuCode', label: 'SKU Code', also: [], help: 'Our SKU code.', example: 'RMRAW004' },
  { key: 'labelCode', label: 'Channel SKU Code', also: ['Label Code'], help: 'Barcode / label code.', example: '8906129576711' },
  { key: 'qty', label: 'Qty', also: ['Quantity'], help: 'Whole number above 0.', example: '80' },
  { key: 'gmv', label: 'GMV', also: ['Total GMV'], help: 'Rupees for the whole line, above 0.', example: '1' },
  { key: 'poValue', label: 'PO Value', also: [], help: 'Rupees for the whole line, above 0.', example: '1' },
];

/** Brand of a code that is not in our SKU master, as PEPIMS decides it (first 3 letters). */
export const MANUAL_PO_BRAND = { PREFIX: { HYP: 'Hyphen' } as Record<string, string>, OTHER: 'MCaffeine' } as const;
