/*
 * Pincode master (2026-12-08, user: "do the pincode fill, then we don't need to do anything"; backlog M6). Bulk order
 * addresses were typed by hand and Uniware refused states like "jammu" / "Kolkata" (MKT-2026-0016, MKT-2026-0099).
 * master_pincodes = one row per pincode (India Post "All India Pincode Directory", data.gov.in, Open Government Data
 * Licence - India): the state written on an address is the master's for a known pincode; the city is filled when empty.
 */

/** The directory's state names (statename, upper case) -> the names we save (and send to Uniware). Others: Title Case. */
export const PINCODE_STATE_NAME: Record<string, string> = {
  'ANDAMAN & NICOBAR ISLANDS': 'Andaman and Nicobar Islands',
  CHATTISGARH: 'Chhattisgarh',
  'DADRA & NAGAR HAVELI': 'Dadra and Nagar Haveli and Daman and Diu',
  'DAMAN & DIU': 'Dadra and Nagar Haveli and Daman and Diu',
  'JAMMU & KASHMIR': 'Jammu and Kashmir',
  PONDICHERRY: 'Puducherry',
};
/** Districts the directory still lists under Jammu & Kashmir that are Ladakh since 2019. */
export const PINCODE_LADAKH_DISTRICTS = ['leh', 'kargil'];
export const PINCODE_LADAKH = 'Ladakh';
/** Directory rows with no state. */
export const PINCODE_NO_STATE = ['NULL', 'NA', ''];

export const PINCODES = {
  /** Directory columns (row 1 of the CSV). */
  COL: { PINCODE: 'pincode', DISTRICT: 'Districtname', STATE: 'statename' },
  /** Rows written per INSERT by the loader. */
  BATCH: 1000,
  /** The server keeps the whole list in memory (~19K pincodes) and reads it again after this long. */
  EMPTY_RETRY_MS: 60_000, // list empty / unreadable (before the load or the migration): read again after a minute
  REFRESH_MS: 6 * 60 * 60_000,
  ROUTE: '/pincodes/:pincode',
} as const;
