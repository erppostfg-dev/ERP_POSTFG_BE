/*
 * Partial picklists upload (2026-12-31, PM: the warehouse team marks a partial picklist with "/ PP" after its number in
 * PEPIMS; their sheet reads it). PO Overview > Warehouse tab: a file with PO Number, Pick List No, UID (optional) fills
 * "Pick List No" of those POs, always ending in " / PP". Good rows are saved, wrong ones listed.
 */
export const PARTIAL_PICKLISTS = {
  BASE: '/partial-picklists',
  ROUTES: { CHECK: '/check', APPLY: '/' },
  /** The PO Overview field it fills (warehouse group). */
  FIELD: 'pickListNo',
  MARK: ' / PP',
  /** Any way the team writes the mark: PKV1/PP, PKV1 / PP, PKV1 - (PP), PKV1 (PP). */
  MARK_RE: /\s*(?:[/-]\s*)?\(?\s*PP\s*\)?\s*$/i,
  MAX_ROWS: 500,
  PICKLIST_MAX: 200,
  FILE_NAME_MAX: 200,
  /** A long PO number Excel turned into 5.25991E+13: its digits are lost. */
  SHORTENED_RE: /^\d(\.\d+)?e\+?\d+$/i,
  REMARK: (file: string) => `Partial picklists upload${file ? `: ${file}` : ''}`,
} as const;

export const PARTIAL_PICKLIST_STATUS = { CHANGE: 'change', SAME: 'same', ERROR: 'error' } as const;
export type PartialPicklistStatus = (typeof PARTIAL_PICKLIST_STATUS)[keyof typeof PARTIAL_PICKLIST_STATUS];
