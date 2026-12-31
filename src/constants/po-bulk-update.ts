/*
 * PO Overview > a team's tab > Bulk update (2026-12-31, COPT team: appointment and other dates for many POs at once): a file
 * with PO Number, UID (optional) and any of the person's own columns. An empty cell changes nothing. Good rows are saved,
 * wrong ones listed.
 */
export const PO_BULK_UPDATE = {
  BASE: '/po-bulk-update',
  ROUTES: { CHECK: '/check', APPLY: '/' },
  MAX_ROWS: 500,
  FILE_NAME_MAX: 200,
  /** Never by file: the sale order codes (Uniware sync, re-punch and invoices hang on them). */
  NOT_BY_FILE: ['orderNo1', 'orderNo2', 'orderNo3'] as readonly string[],
  /** Text column that holds a date. */
  DATE_TEXT_FIELDS: ['labelsLink'] as readonly string[],
  /** The row's remark for a changed Current Appointment Date (from the remark list). */
  APPOINTMENT_REMARK: 'appointmentRemark',
  APPOINTMENT_REMARK_LABEL: 'Appointment Change Remark',
  REMARK: (file: string) => `Bulk update${file ? `: ${file}` : ''}`,
} as const;

export const PO_BULK_STATUS = { CHANGE: 'change', SAME: 'same', ERROR: 'error' } as const;
export type PoBulkStatus = (typeof PO_BULK_STATUS)[keyof typeof PO_BULK_STATUS];
