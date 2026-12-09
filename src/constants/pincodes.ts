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
  /** 2026-12-08: the states an address may carry (form dropdown). */
  STATES_ROUTE: '/states',
} as const;

/*
 * The states / union territories an address may carry (2026-12-08, user: "state = a dropdown"; MKT-2026-0160 typed
 * "Noida", 201318 not in the pincode list -> Uniware refused it 6 times). Spelled as master_pincodes (= what Uniware
 * took: "West Bengal" for MKT-2026-0099); all 36 are in the prod list.
 */
export const INDIAN_STATES = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
  'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
  'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
] as const;
/** Other spellings people type -> the list's name (compared without case, spaces, punctuation; "&" = "and"). */
export const STATE_ALIASES: Record<string, string> = {
  Orissa: 'Odisha', Pondicherry: 'Puducherry', Chattisgarh: 'Chhattisgarh', Uttaranchal: 'Uttarakhand', 'J&K': 'Jammu and Kashmir',
  'New Delhi': 'Delhi', 'NCT of Delhi': 'Delhi', 'Andaman and Nicobar': 'Andaman and Nicobar Islands',
  'Dadra and Nagar Haveli': 'Dadra and Nagar Haveli and Daman and Diu', 'Daman and Diu': 'Dadra and Nagar Haveli and Daman and Diu',
};
