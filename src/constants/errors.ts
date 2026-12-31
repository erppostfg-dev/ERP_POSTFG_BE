import { keysOf } from './keys';

/*
 * Every error code and its message, in one place. Code throws `appError(ERROR_CODES.X, ...)` (utils/AppError.ts) or
 * records `errorMessage(ERROR_CODES.X, ...)` as a reason; the API answers { error: { code, message, details } }
 * with the HTTP status given here.
 *
 * `status` is the HTTP status when the error reaches an API response; errors that only happen in the background
 * (Gmail sync, S3, OCR, scripts) use 500.
 */

const define = <A extends unknown[]>(status: number, message: (...args: A) => string) => ({ status, message });

export const ERRORS = {
  // --- API requests -----------------------------------------------------------------------------------------------
  ROUTE_NOT_FOUND: define(404, (method: string, url: string) => `Route not found: ${method} ${url}`),
  UPLOAD_REJECTED: define(400, (reason: string) => `Upload rejected: ${reason}`),
  WEBHOOK_SECRET_NOT_SET: define(500, () => 'WEBHOOK_SECRET is not set on the server'),
  WEBHOOK_SECRET_INVALID: define(401, () => 'Invalid webhook secret'),
  NO_FILES_UPLOADED: define(400, () => 'No files uploaded; send them in the "files" field'),
  VALIDATION_FAILED: define(400, () => 'Validation failed'),
  INTERNAL: define(500, () => 'Internal server error'),
  REQUEST_TIMEOUT: define(503, () => 'The server took too long to answer. Please try again in a minute; if it keeps happening, use Report a problem.'),

  // --- Request field checks (details of VALIDATION_FAILED) --------------------------------------------------------
  FIELD_NOT_EMAIL: define(400, (field: string) => `${field} must be an email`),
  FIELD_NOT_ISO_DATE: define(400, (field: string) => `${field} must be an ISO date`),
  FIELD_NOT_DAY: define(400, (field: string) => `${field} must be a date as YYYY-MM-DD`),
  FIELD_NOT_ONE_OF: define(400, (field: string, allowed: string) => `${field} must be one of: ${allowed}`),
  FIELD_NOT_INT_RANGE: define(400, (field: string, min: number, max: number) => `${field} must be a whole number from ${min} to ${max}`),
  FIELD_NOT_DATE: define(400, (field: string) => `${field} must be a date (yyyy-mm-dd or dd-mm-yyyy)`),
  FIELD_DATE_BEFORE_TODAY: define(400, (field: string) => `${field} cannot be before today`),
  FIELD_RANGE_REVERSED: define(400, (from: string, to: string) => `${from} must not be after ${to}`),
  FIELD_RANGE_TOO_LONG: define(400, (from: string, to: string, max: number) => `${from} to ${to} must be at most ${max} days`),
  FIELD_REQUIRED: define(400, (field: string) => `${field} is required`),
  FIELD_TOO_LONG: define(400, (field: string, max: number) => `${field} must be at most ${max} characters`),
  FIELD_NOT_TEXT: define(400, (field: string) => `${field} must be text`),
  FIELD_NOT_NUMBER: define(400, (field: string) => `${field} must be a number of 0 or more`),
  FIELD_NOT_LIST: define(400, (field: string) => `${field} must be a list`),
  FIELD_NOT_ID_LIST: define(400, (field: string, max: number) => `${field} must be a list of 1 to ${max} ids`),
  FIELD_NOT_BOOLEAN: define(400, (field: string) => `${field} must be true or false`),
  FIELD_NOT_OBJECT: define(400, (field: string) => `${field} must be an object`),
  FIELD_BAD_FORMAT: define(400, (field: string, rule: string) => `${field} must be ${rule}`),
  FIELD_NOT_POSITIVE: define(400, (field: string) => `${field} must be a number above 0`),
  FIELD_OUT_OF_RANGE: define(400, (field: string, min: number, max: number) => `${field} must be from ${min} to ${max}`),
  FIELD_ALREADY_EXISTS: define(400, (field: string, value: string) => `${value} already exists (${field})`),
  FIELD_NOT_FOUND: define(400, (field: string, value: string) => `${value} was not found (${field})`),
  // owner (Release B, 2026-12-07): a field another system owns (Uniware / Pre-FG) is locked too, saying who owns it
  FIELD_LOCKED: define(400, (field: string, owner?: string) => (owner
    ? `${field} comes from ${owner}: it cannot be edited here`
    : `${field} is a key and cannot be edited: switch the row off and add a new one`)),
  FIELD_NOT_EDITABLE: define(400, (field: string) => `${field} cannot be edited here`),

  // --- Configuration (.env) ---------------------------------------------------------------------------------------
  ENV_MISSING: define(500, (key: string) => `Missing required environment variable: ${key}`),
  GMAIL_SERVICE_ACCOUNT_KEY_MISSING: define(500, () => 'GMAIL_SERVICE_ACCOUNT_KEY_FILE is required when GMAIL_AUTH_MODE=service_account'),
  GMAIL_OAUTH_CONFIG_MISSING: define(
    500,
    () => 'GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET and GMAIL_OAUTH_REFRESH_TOKEN are required when GMAIL_AUTH_MODE=oauth',
  ),
  GMAIL_OAUTH_CLIENT_MISSING: define(500, () => 'Set GMAIL_OAUTH_CLIENT_ID and GMAIL_OAUTH_CLIENT_SECRET in .env first.'),
  GMAIL_WATCH_CONFIG_MISSING: define(500, () => 'GCP_PROJECT_ID and PUBSUB_TOPIC are required for the Gmail watch'),
  PUBSUB_SUBSCRIPTION_MISSING: define(500, () => 'PUBSUB_SUBSCRIPTION is required'),
  S3_DISABLED: define(500, () => 'S3_ENABLED is not true in .env'),
  S3_URL_INVALID: define(500, (url: string, bucket: string) => `Not an s3:// URL in bucket ${bucket}: ${url}`),
  DB_NOT_ALLOWED: define(
    500,
    (database: string, allowed: string) => `Database "${database}" is not allowed; the app may only use: ${allowed} (constants/db.ts)`,
  ),

  // --- Gmail ------------------------------------------------------------------------------------------------------
  GMAIL_LABEL_NOT_FOUND: define(
    500,
    (label: string, mailbox: string) => `Gmail label "${label}" not found in ${mailbox}. Create it or fix label-routes.ts.`,
  ),
  GMAIL_NO_REFRESH_TOKEN: define(
    500,
    () => 'No refresh token returned. Remove the app at https://myaccount.google.com/permissions and run again.',
  ),
  /** The intake endpoint answered 5xx: the email is retried. */
  PIPELINE_LIMIT_REACHED: define(503, (limit: number) => `PIPELINE_LIMIT ${limit} reached: intake stopped until the next start`),
  ROUTE_FORWARD_FAILED: define(502, (url: string, status: number, body: string) => `POST ${url} -> ${status}: ${body}`),

  // --- Storage / S3 -----------------------------------------------------------------------------------------------
  PATH_OUTSIDE_STORAGE: define(500, (file: string, storageDir: string) => `${file} is not under ${storageDir}`),

  // --- Login and page access -------------------------------------------------------------------------------------
  AUTH_NOT_CONFIGURED: define(500, (keys: string) => `Login is not configured: set ${keys} in .env`),
  UNAUTHENTICATED: define(401, () => 'Sign in to continue'),
  OAUTH_STATE_INVALID: define(400, () => 'The sign-in link expired or was not started here; sign in again'),
  GOOGLE_TOKEN_INVALID: define(401, () => 'Google sign-in could not be verified'),
  NOT_ALLOWED_DOMAIN: define(403, (domain: string) => `Only ${domain} accounts can sign in`),
  USER_NOT_FOUND: define(403, (email: string) => `${email} has no access to POST_FG yet; ask an admin`),
  // --- Uniware hand-off (2026-10-19) ---
  UNIWARE_CSV_NOT_READY: define(409, (ids: string) => `No Uniware CSV yet for upload(s) ${ids}: only completed POs have one`),
  UNIWARE_NOT_DOWNLOADED: define(409, (ids: string) => `Download the sale order CSV first: upload(s) ${ids} not downloaded yet`),
  UPLOAD_IDS_REQUIRED: define(400, () => 'Pick at least one PO (uploadIds)'),
  // --- Create in Uniware (2026-11-09, constants/uniware-create.ts) ---
  UNIWARE_CREATE_OFF: define(409, () => 'Create in Uniware is switched off on this server (UNIWARE_CREATE_ENABLED): download the CSV instead'),
  UNIWARE_CREATE_PAUSED: define(409, (reason: string | null) => `Create in Uniware is off right now: use the upload option (download the CSV, upload it in Uniware, mark it uploaded).${reason ? ` Reason: ${reason}` : ''}`),
  UNIWARE_CREATE_NO_PHONE: define(409, () => 'Create in Uniware needs UNIWARE_ORDER_PHONE (the phone on the sale order address): ask a developer'),
  UNIWARE_CREATE_TOO_MANY: define(400, (max: number) => `Pick at most ${max} POs to create in Uniware at once`),
  // Bulk Orders portal (2026-11-11, constants/bulk-orders.ts)
  BULK_ORDER_NOT_FOUND: define(404, (id: string) => `Bulk order ${id} not found`),
  D2C_REPUNCH_ORDER_NOT_FOUND: define(404, (code: string) => `No repunch or shipment found for ${code}`),
  D2C_REPUNCH_CREATE_OFF: define(409, () => 'Creating repunches from POST FG is switched off until the old Repunch Console and the sheet stop'),
  D2C_REPUNCH_NO_LOGIN: define(503, () => 'The Uniware login for repunching is not set'),
  D2C_REPUNCH_TICKET: define(400, (why: string) => why),
  /** 2026-12-22: long jobs (constants/long-jobs.ts). */
  LONG_JOB_NOT_FOUND: define(404, () => 'This check is no longer on the server (it finished more than 30 minutes ago, or the server restarted): please run it again'),
  LONG_JOB_BUSY: define(503, () => 'The server is running many big checks right now: please try again in a minute'),
  LONG_JOB_ONE_AT_A_TIME: define(409, () => 'You already have big checks running: wait for them to finish, then start the next one'),
  D2C_REPUNCH_RUN_NOT_FOUND: define(404, (id: string) => `No repunch run ${id}`),
  D2C_REPUNCH_NOT_RAPID: define(403, () => 'Rapid repunch is limited to named people (special permission "D2C Repunching: Rapid repunch"). Use the D2C Repunch Engine, which takes a date per order.'),
  STATE_NOT_IN_LIST: define(400, (field: string, typed: string) => `${field}: "${typed}" is not a state: pick the state from the list (e.g. Uttar Pradesh, not Noida)`),
  PINCODE_NOT_FOUND: define(404, (pin: string) => `Pincode ${pin} is not in our pincode list: type the city and state yourself`),
  BULK_TYPE_NOT_ALLOWED: define(403, (type: string, needed: string) => `You cannot ${needed} ${type} bulk orders: ask an admin for that role`),
  BULK_NO_ORDER_ACCESS: define(403, () => 'You have no access to bulk orders: ask an admin for a Bulk Orders role'),
  BULK_ORDER_NOT_PENDING: define(409, (po: string, status: string) => `${po} is no longer waiting for approval (now ${status.replace(/_/g, ' ')}): reload it`),
  BULK_NOT_APPROVER: define(403, () => 'Only a bulk order approver can approve or reject: ask an admin for the Approver role'),
  BULK_ORDER_CLOSED: define(409, (po: string, status: string) => `${po} is ${status}: nothing more can be added to it`),
  BULK_PAYMENT_NOT_TRACKED: define(409, (po: string) => `${po} has no payment check (it is off for its order type)`),
  BULK_NOT_PAYMENT_VERIFIER: define(403, () => 'Only people with "Bulk Orders: verify payments" (admin, developer, or a role it is switched on for) can verify payments'),
  BULK_PAYMENT_NO_PROOF: define(409, (po: string) => `${po} has no new proof of payment to check: verify / refuse needs an uploaded proof`),
  BULK_DOCUMENT_NOT_FOUND: define(404, (id: string) => `Document ${id} not found on this order`),
  BULK_CUSTOMER_NOT_FOUND: define(404, (id: string) => `Saved customer ${id} not found`),
  /** 2026-12-02 (user: "no duplicate customer codes"): one Uniware customer code per saved delivery address. */
  BULK_CUSTOMER_CODE_DIFFERS: define(409, (code: string) => `This delivery address already has the Uniware customer code ${code}: use it, or confirm to save the new code for this address instead`),
  BULK_NOT_SETTINGS_ADMIN: define(403, () => 'Only an admin can change the Bulk Orders settings'),
  /** 2026-12-18: lines are changed only before the sale order is made. */
  BULK_TRIM_NOT_ALLOWED: define(409, (po: string, status: string) => `${po} is ${status.replace(/_/g, ' ')}: lines can be lowered or removed only on an approved order before its sale order is made (reload it)`),
  BULK_ORDER_NOT_APPROVED: define(409, (po: string, status: string) => `${po} is ${status.replace(/_/g, ' ')}: only an approved or submitted order can be processed (reload it)`),
  /** v2 1c (2026-11-23): edit / cancel only while pending approval or submitted (before the sale order). */
  /** v2 piece 3: Remind not possible now (not waiting / too early / just reminded). */
  BULK_REMIND_NOT_NOW: define(409, (po: string, why: string) => `${po}: no reminder now (${why})`),
  BULK_ORDER_NOT_EDITABLE: define(409, (po: string, status: string) => `${po} can no longer be changed (now ${status.replace(/_/g, ' ')}): reload it`),
  BULK_PROCESS_TYPE_LATER: define(409, (type: string) => `${type} orders cannot be processed in POST_FG yet`),
  /** v2 piece 5a: Institutional customers. */
  BULK_INST_CUSTOMER_NOT_FOUND: define(404, (id: string) => `No Institutional customer ${id}`),
  /** v2 piece 5b: GSTIN verify on a customer without one. */
  /** 2026-11-24: payment details (link / QR / bank details) need the special permission. */
  BULK_NOT_PAYMENT_DETAILS: define(403, () => 'Adding payment details needs the permission "Bulk Orders: add payment details" (ask an admin)'),
  /** 2026-11-24: buyer organisations. */
  BULK_ORG_NOT_FOUND: define(404, (id: string) => `No buyer organisation ${id}`),
  BULK_ORG_EXISTS: define(409, (name: string) => `A buyer organisation named ${name} already exists`),
  BULK_ORG_USER_TAKEN: define(409, (email: string, org: string) => `${email} already belongs to the buyer organisation ${org}: remove them there first`),
  BULK_INST_CUSTOMER_NO_GSTIN: define(409, (name: string) => `${name} has no GSTIN to verify`),
  BULK_INST_CUSTOMER_EXISTS: define(409, (what: string) => `A customer with this ${what} already exists: open it instead`),
  BULK_UPLOAD_NOT_REOPENABLE: define(409, (po: string) => `${po} came from a bulk order: process it again in PO Processing & Review > Bulk Orders`),
  BULK_LOCATION_LABEL_TAKEN: define(409, (label: string) => `A saved location is already called "${label}": pick it, or use another name`),
  DATA_SYNC_RUNNING: define(409, (job: string) => `${job} is running now: wait for it to finish (Admin > Data sync shows it)`),
  DATA_SYNC_NOT_HERE: define(409, (db: string, target: string) => `Data sync writes only into ${target}; this server's database is ${db}, so nothing was run (open it on prod)`),
  // --- Uniware Item Master -> SKU sync (2026-12-02, constants/uniware-sku-sync.ts) ---
  UNIWARE_SKU_SYNC_RUNNING: define(409, (id: number) => `The Uniware SKU sync is running now (run #${id}): wait for it to finish (Admin > Data sync shows it)`),
  UNIWARE_SKU_SYNC_APPLY_NOT_HERE: define(409, (why: string) => `The Uniware SKU sync can only report here, not write: ${why}`),
  UNIWARE_SKU_SYNC_NO_LOGIN: define(409, (keys: string) => `The Uniware SKU sync needs the Uniware login in .env (${keys})`),
  UNIWARE_SKU_SYNC_RUN_NOT_FOUND: define(404, (id: string) => `Uniware SKU sync run ${id} not found`),
  UNIWARE_SKU_SYNC_BAD_FILE: define(500, (why: string) => `The Uniware Item Master export cannot be used: ${why}`),
  // --- Shared master registry (2026-12-02, constants/common-registry.ts) ---
  COMMON_USER_MAP_CONFLICT: define(409, (appUserId: number, email: string, linked: number, wanted: number) =>
    `Registry conflict: POST_FG user ${appUserId} (${email}) is linked to registry user ${linked}, not ${wanted}; fix common_user_app_map by hand (erp-common-db)`),
  // Release B (2026-12-07, owner): Uniware owns the shared SKU fields and is the only source of new SKUs; Pre-FG owns a
  // facility's entities (state, bill-to / ship-to GSTIN)
  PEP_SKU_ADD_MOVED: define(410, () => 'PEP SKUs are created in Uniware; the nightly Uniware sync adds them (Admin > Data sync shows its runs)'),
  PEP_SKU_ACTIVE_FROM_UNIWARE: define(409, () => 'A PEP SKU is switched on / off in Uniware (Enabled in the Item Master); the nightly Uniware sync brings it here'),
  SKU_NOT_IN_MASTER_YET: define(422, (codes: string) => `Not saved: ${codes} not in master_skus yet: they arrive with the next Uniware sync (Admin > Data sync)`),
  INTRANSIT_MASTERS_APPLY_REFUSED: define(409, () => 'npm run intransit:masters can only do its dry run now: new SKUs come from the Uniware sync, the other masters are changed on the In-transit Masters tab'),
  MASTERS_REPLACE_NEW_SKUS: define(409, (n: number, codes: string) => `${n} new SKU(s) in the new-SKUs file (${codes}): SKUs are created in Uniware and arrive with the Uniware sync; take them out of the file`),
  COMMON_FACILITY_FIELDS_PREFG: define(400, (cols: string) => `Column(s) ${cols} belong to Pre-FG (the facility's entities in the registry): take them out of the file`),
  COMMON_CODE_RENAME_REFUSED: define(400, (from: string, to: string, fix: string) => `Code ${from} -> ${to} not changed: codes are permanent; ${fix}`),
  UNIWARE_SYNC_TOO_SOON: define(409, (ago: number, by: string, left: number) => `Sync from Uniware was run ${ago} min ago by ${by}: available again in ${left} min (the server also syncs every 30 min by itself)`),
  UNIWARE_SYNC_OFF: define(409, () => 'Uniware sync is switched off (an admin turns it on in PO Overview)'),
  UNIWARE_SYNC_SWITCH_FORBIDDEN: define(403, (roles: string) => `Only ${roles} can switch the Uniware sync on or off`),
  // --- POs punched in Uniware outside POST_FG (2026-11-25) ---
  UNIWARE_OUTSIDE_TOO_SOON: define(409, (ago: number, by: string, left: number) => `Uniware was checked ${ago} min ago by ${by}: available again in ${left} min (the server also checks every 2 hours by itself)`),
  UNIWARE_OUTSIDE_NOT_FOUND: define(404, (id: string) => `Uniware finding ${id} not found`),
  UNIWARE_OUTSIDE_DONE: define(409, (id: string) => `Uniware finding ${id} was already resolved, or its PO moved on: refresh the list`),
  UNIWARE_OUTSIDE_BAD_ACTION: define(400, (action: string, kind: string) => `"${action}" does not fit a PO that is ${kind}`),
  // --- Notices (2026-11-10) ---
  NOTICES_OFF: define(409, () => 'Notices are switched off (Users & Roles -> Settings)'),
  NOTICE_EVERYONE_NOT_ALLOWED: define(403, () => 'Only an admin or a developer can send a notice to everyone'),
  NOTICE_DAILY_LIMIT: define(429, (max: number) => `You have sent ${max} notices in the last 24 hours: try again later`),
  NOTICE_GROUPS_NOT_ALLOWED: define(403, () => 'Only an admin or a developer can send a notice to a role or a team'),
  NOTICE_EMAIL_NOT_ALLOWED: define(403, () => 'Only an admin or a developer can email a notice'),
  NOTICE_NOT_FOUND: define(404, (id: string) => `Notice ${id} not found (taken back or older than its days)`),
  NOTICE_NOT_YOURS: define(403, () => 'Only the sender (or an admin / developer) can do this on a notice'),
  NOTICE_TAKE_BACK_LATE: define(409, (minutes: number) => `A notice can be taken back only in the first ${minutes} minutes`),
  PUSH_OFF: define(409, () => 'Pop-ups with POST FG closed are not set up on this server yet (VAPID keys missing)'),
  NOTICE_REPLY_NOT_ALLOWED: define(400, () => 'You can reply only to a notice sent to you (not to one sent to everyone, by you or by POST_FG)'),
  // --- Line items download (2026-10-26) ---
  LINE_ITEMS_TOO_MANY: define(400, (max: number) => `Pick at most ${max} POs for one line items download`),
  LINE_ITEMS_NOT_PROCESSED: define(409, (ids: string) => `Only processed POs have saved line items: upload(s) ${ids} are not processed`),
  LINE_ITEMS_NOT_IN_REVIEW: define(409, (ids: string) => `Only POs in review: upload(s) ${ids} are not in review`),
  // --- Manual upload (2026-10-22, constants/manual-upload.ts) ---
  MANUAL_CHANNEL_NOT_READABLE: define(400, (channel: string) => `Channel "${channel}" has no PO reader yet: only channels the app can read can be uploaded`),
  MANUAL_FILE_TYPE: define(400, (name: string) => `${name}: only PDF, Excel (.xlsx / .xls) or CSV files can be uploaded`),
  MANUAL_FILES_MISSING: define(400, (channel: string, need: string, got: string) => `${channel} needs ${need} for one PO; got ${got}`),
  MANUAL_AMAZON_FILE: define(400, (name: string) => `${name} is not an Amazon shipment file: it needs "Shipment ID FBA…" at the top and the "Merchant SKU … Shipped" lines`),
  MANUAL_DUPLICATE: define(409, (id: string, where: string) => `${id} is already ${where}: it is not processed twice`),
  /** details.copies = the copies found (2026-11-05): the screen asks Open it / Process again / Cancel. */
  MANUAL_ALREADY_IN: define(409, (what: string) => `${what} is already in POST_FG: open it, or choose Process again (the copy in review is then replaced)`),
  /** details.copies: Process again is not possible for at least one of them (sale order made, approval, running). */
  MANUAL_ALREADY_BLOCKED: define(409, (what: string, why: string) => `${what} cannot be processed again: ${why}`),
  // PO upload in the PEPIMS format (2026-12-30, constants/manual-po.ts)
  MANUAL_PO_OFF: define(409, () => 'The PO format upload is switched off (Users & Roles > Settings > PO intake)'),
  MANUAL_PO_EMPTY: define(400, () => 'The file has no PO rows'),
  MANUAL_PO_TOO_MANY: define(400, (rows: number, max: number) => `The file has ${rows} rows: at most ${max} per upload (split it)`),
  MANUAL_PO_HAS_ERRORS: define(422, (n: number) => `${n} PO(s) have problems: nothing was saved. Fix the file and upload it again`),
  MANUAL_PO_NO_WAREHOUSE: define(422, (n: number) => `Pick the warehouse of ${n} PO(s): nothing was saved`),
  MANUAL_PO_JUST_ADDED: define(409, () => 'One of these POs was just added by someone else: nothing was saved. Upload the file again to see which one'),
  // partial picklists upload (2026-12-31, constants/partial-picklists.ts)
  PARTIAL_PICKLISTS_EMPTY: define(400, () => 'The file has no rows'),
  PARTIAL_PICKLISTS_TOO_MANY: define(400, (rows: number, max: number) => `The file has ${rows} rows: at most ${max} per upload. Keep only the partial picklists in it`),
  // PO Overview bulk update (2026-12-31, constants/po-bulk-update.ts)
  PO_BULK_EMPTY: define(400, () => 'The file has no rows with a PO Number'),
  PO_BULK_TOO_MANY: define(400, (rows: number, max: number) => `The file has ${rows} rows: at most ${max} per upload (split it)`),
  // Channel Pulls (2026-10-30)
  CHANNEL_PULL_NOT_CONFIGURED: define(409, (what: string) => `${what} is not set up on this server (its login is missing in the settings)`),
  CHANNEL_PULL_NOT_FOUND: define(404, (key: string) => `No channel pull ${key}`),
  CHANNEL_PULL_NO_PROCESSING: define(409, (label: string) => `${label}: making POs from these is not switched on yet`),
  CHANNEL_PULL_NO_SCHEDULE: define(400, (label: string) => `${label}: its robot starts when its email comes; it has no schedule`),
  CHANNEL_PULL_NO_ROBOT: define(400, (key: string) => `${key} has no robot to run (it is pulled by its API)`),
  CHANNEL_PULL_NO_CONNECT: define(400, (key: string) => `${key} has no Connect & run (only Myntra STRs: its robot uses a person's Myntra login)`),
  CHANNEL_PULL_RUNNING: define(409, (what: string) => `${what} is already running: wait for it to finish`),
  MANUAL_AMAZON_STATUS: define(409, (id: string, status: string) => `${id} is ${status} at Amazon: cancelled / deleted / closed shipments are not made into POs`),
  MANUAL_MYNTRA_FILE: define(400, (name: string, why: string) => `${name} is not a Myntra STR file (${why}): upload the STR's CSV from the partner portal (STR Details > Download CSV), named <STR>-summary.csv`),
  MANUAL_FLIPKART_FILE: define(400, (name: string, why: string) => `${name} is not a Flipkart consignment file (${why}): upload the CSV from Seller Hub > Consignments > Download CSV, named Consignment_Details_<id>_<date>.csv`),
  MANUAL_FLIPKART_STATUS: define(409, (id: string, status: string) => `${id} is ${status} at Flipkart: cancelled consignments are not made into POs`),
  MANUAL_UPLOAD_NOT_FOUND: define(404, (id: string) => `No manual upload ${id}`),
  MANUAL_UPLOAD_WRONG_STATE: define(409, (id: string, status: string, action: string) => `Manual upload ${id} is ${status}: it cannot be ${action}`),
  // --- PO verification before Uniware (2026-10-22, constants/po-verify.ts) ---
  PO_NOT_VERIFIED: define(409, (ids: string) => `Verify the PO against the original first: upload(s) ${ids} not verified yet`),
  /** 2026-12-22 (PM: Finance verifies): verify / reject need the special permission 'PO verification: verify / reject'. */
  VERIFY_NOT_ALLOWED: define(403, () => 'Only Finance (or admin, developer, or a role with "PO verification: verify / reject") can verify or reject a PO'),
  VERIFY_NOT_READY: define(409, (id: string, status: string) => `Upload ${id} cannot be verified: it is ${status}, only processed (completed) POs are checked`),
  ALREADY_VERIFIED: define(409, (id: string) => `Upload ${id} is already verified`),
  INTAKE_CHANNEL_NOT_FOUND: define(404, (channel: string) => `No channel "${channel}" that comes by email or API`),
  VERIFY_CHANNEL_NOT_FOUND: define(404, (channel: string) => `No channel "${channel}" in master_channels`),
  ALREADY_IN_UNIWARE: define(409, (id: string) => `Upload ${id} is already marked uploaded into Uniware: undo that first, then send it back`),
  // --- Channel API connectors (2026-10-16) ---
  SPAPI_LOGIN_FAILED: define(502, (reason: string) => `Amazon SP-API login refused: ${reason} (check SPAPI_* in .env; the client secret expires 180 days after issue)`),
  SPAPI_CALL_FAILED: define(502, (status: number, path: string, reason: string) => `Amazon SP-API ${path} -> ${status}: ${reason}`),
  INBOUND_PLAN_NOT_FOUND: define(404, (id: string) => `No inbound plan ${id}`),
  INBOUND_SHIPMENT_NOT_FOUND: define(404, (id: string) => `No inbound shipment ${id}`),
  INBOUND_LIMIT_NOT_FOUND: define(404, (id: string) => `No stuck limit ${id}`),
  SPAPI_NOT_CONFIGURED: define(503, () => 'Amazon SP-API keys are not set on the server (SPAPI_* in .env)'),
  CONNECTOR_UNKNOWN: define(400, (key: string, known: string) => `No channel API connector "${key}" (known: ${known})`),
  // --- Users & Roles admin (2026-10-15) ---
  DEVELOPER_ONLY: define(403, () => 'Only developers see the server page'),
  NOT_A_USER_ADMIN: define(403, (roles: string) => `Only ${roles} can add or change users and roles`),
  ROUTE_UPLOAD_FILE: define(400, (reason: string) => `Upload rejected: ${reason}`),
  ROUTE_UPLOAD_INVALID: define(422, (rows: number) => `Nothing was saved: ${rows} row(s) have problems, see details`),
  OPW_RULES_NOT_ALLOWED: define(403, () => 'Only people with "Open PO Working: rules & masters" (admin, developer, or a role it is switched on for) can change the rules, masters and settings'),
  MASTER_ADD_NOT_ALLOWED: define(403, (who: string) => `Only ${who} can change this master`),
  MASTER_HISTORY_BAD_REQUEST: define(400, (what: string) => `Masters history: ${what}`),
  MASTER_ROW_NOT_FOUND: define(404, (type: string, id: string) => `No ${type} row ${id}`),
  /** 2026-12-17: common_skus has no category / subcategory / lifecycle_status yet (prod: erp-common-db/14_add_sku_fields.cjs). */
  SKU_SHARED_FIELDS_NOT_READY: define(409, () => 'Continue / Discontinued is not switched on yet: the shared SKU list does not have it (ask the ERP team)'),
  SKU_NOT_LINKED: define(409, (code: string) => `${code} is not linked to the shared SKU list yet: it is linked by the next Uniware sync`),
  MASTER_EDIT_CONFLICT: define(409, () => 'Someone else changed this row while you were editing: reload it and save again'),
  // Masters bulk upload (2026-11-27)
  MASTER_BULK_NOT_SUPPORTED: define(400, (type: string, ok: string) => `Bulk upload is not available for "${type}" yet (now: ${ok})`),
  MASTER_BULK_TOO_MANY: define(400, (rows: number, max: number) => `The file has ${rows} rows: at most ${max} per upload (split it)`),
  MASTER_BULK_HAS_ERRORS: define(422, (n: number) => `${n} row(s) have problems: nothing was saved. Fix them (see the list) and upload again`),
  // Open PO Working daily stock (2026-12-07, step 2)
  OPW_STOCK_NO_FILES: define(404, (missing: string) => `No daily Uniware file found in S3 for: ${missing} (the in-transit robot stores them every morning)`),
  OPW_STOCK_BAD_FILE: define(422, (file: string, why: string) => `${file}: ${why}`),
  OPW_STOCK_BUSY: define(409, () => 'The daily stock is being loaded right now: wait a minute and look again'),
  OPW_ENGINE_BUSY: define(409, () => 'The Open PO Working engine is running right now: wait a minute and look again'),
  OPW_ENGINE_NO_STOCK: define(409, () => 'No daily stock is loaded yet: load the daily stock first (Daily stock tab), then run the engine'),
  OPW_ENGINE_PO_NOT_FOUND: define(404, (uid: string) => `PO ${uid} is not in the latest engine run (it may not be open any more: run the engine again)`),
  // Open PO Working final actions (2026-12-07, step 7)
  OPW_RUN_CHANGED: define(409, (po: string) => `The engine ran again since you opened PO ${po} and its recommendation may have changed: look again, then take the action`),
  OPW_MFG_NOT_FOUND: define(404, (id: string) => `Manufacturer request ${id} was not found`),
  OPW_MFG_CLOSED: define(409, (id: string) => `Manufacturer request ${id} is already cancelled`),
  OPW_TRANSFER_RUN_CHANGED: define(409, () => 'The recommendations changed since you opened this list: refresh it, then tick the transfers again'),
  OPW_TRANSFER_BUSY: define(409, (route: string) => `A draft for ${route} with one of these SKUs was just made or is being made: refresh the list`),
  OPW_TRANSFER_NOT_FOUND: define(404, (id: string) => `Transfer request ${id} was not found`),
  OPW_TRANSFER_CLOSED: define(409, (id: string, why: string) => `Transfer request ${id} can't be decided: ${why}`),
  OPW_TRANSFER_NOT_ALLOWED: define(403, (id: string, why: string) => `You can't decide transfer request ${id}: ${why}`),
  OPW_TRANSFER_REFUSED: define(422, (why: string) => `The D2C draft could not be made: ${why}`),
  OPW_PICKLIST_OFF: define(409, () => 'Creating picklists in Uniware is switched off on this server (OPW_PICKLIST_ENABLED)'),
  OPW_ALLOCATE_OFF: define(409, () => 'Allocating stock in Uniware is switched off on this server (OPW_ALLOCATE_ENABLED)'),
  OPW_PICKLIST_NOT_ALLOWED: define(403, () => 'Only people with "Open PO Working: picklists in Uniware" (admin, developer, or a role it is switched on for) can create picklists'),
  OPW_PICKLIST_NOTHING: define(409, () => 'None of the ticked POs has a shipping package that can go into a picklist (see the preview)'),
  OPW_PICKLIST_NO_UNIWARE: define(503, () => 'Uniware is not set up on this server (UNIWARE_TENANT / UNIWARE_USERNAME / UNIWARE_PASSWORD): tell the developer'),
  OPW_PICKLIST_TEST_ONLY: define(409, (wh: string, test: string) => `Test mode is on here: picklists are made only in ${test}, not in ${wh}`),
  OPW_PICKLIST_BUSY: define(409, (wh: string) => `A picklist for ${wh} is being created right now: wait for it to finish`),
  OPW_PLANNING_NO_TO: define(409, () => 'No planning team email set: add the To addresses in Users & Roles > Settings > Open PO Working'),
  OPW_PLANNING_EMAILS_OFF: define(409, () => 'Planning emails are switched off in Users & Roles > Settings > Open PO Working'),
  OPW_FINAL_NOT_ALLOWED: define(400, (po: string, why: string) => `PO ${po}: ${why}`),
  USER_ID_NOT_FOUND: define(404, (id: string) => `No user ${id}`),
  // --- Feedback (2026-10-29, constants/feedback.ts) ---
  FEEDBACK_NOT_FOUND: define(404, (id: string) => `No feedback item ${id}`),
  FEEDBACK_NOT_ALLOWED: define(403, () => 'Only the person who added this item, the people added to it, or a developer / admin can change it'),
  FEEDBACK_IMAGE_LIMIT: define(400, (max: number, have: number) => `At most ${max} images per item (it has ${have})`),
  FEEDBACK_IMAGE_TYPE: define(400, (name: string) => `${name} is not a PNG, JPEG, WEBP or GIF image`),
  FEEDBACK_IMAGE_NOT_FOUND: define(404, (id: string) => `No image ${id} on this item`),
  USER_EXISTS: define(409, (email: string) => `${email} is already a user`),
  EMAIL_DOMAIN_NOT_ALLOWED: define(400, (domain: string) => `Only ${domain} email addresses can be added (they sign in with Google)`),
  ROLE_NOT_FOUND: define(400, (role: string) => `No role "${role}"`),
  ROLE_EXISTS: define(409, (role: string) => `A role "${role}" already exists`),
  ROLE_IS_SYSTEM: define(403, (role: string) => `"${role}" is a built-in role with full access; it cannot be changed here`),
  REVIEW_FIELD_LOCKED: define(403, (fields: string) => `Only the values with an error can be changed: ${fields} has no error (ask an admin for "PO Review: edit all fields")`),
  ROLE_PAGE_NOT_ALLOWED: define(400, (page: string) => `A role cannot be given ${page} here`),
  FACILITY_NOT_FOUND: define(400, (codes: string) => `Unknown facility code(s): ${codes} (codes are case-sensitive)`),
  CANNOT_CHANGE_OWN_ACCESS: define(400, () => 'You cannot switch yourself off or remove your own admin / developer role'),
  MAIL_SEND_NOT_ALLOWED: define(500, (mailbox: string) => `The Gmail login of ${mailbox} has no send permission yet: run npm run gmail:token again and allow sending`),
  MAIL_SEND_FAILED: define(500, (reason: string) => `Email not sent: ${reason}`),
  // --- Mailing lists (2026-10-30) ---
  MAIL_LIST_UNKNOWN: define(404, (key: string) => `No mail "${key}"`),
  MAIL_RECIPIENT_EXISTS: define(409, (email: string, list: string) => `${email} is already on "${list}"`),
  MAIL_RECIPIENT_NOT_FOUND: define(404, (id: string) => `No recipient ${id} on this mail`),
  MAIL_ADDRESS_INVALID: define(400, (email: string) => `"${email}" is not an email address`),
  MAIL_LIST_EMPTY: define(422, (list: string) => `"${list}" has nobody to send to (add a recipient, or un-pause one, or switch the mail on)`),
  USER_INACTIVE: define(403, (email: string) => `${email} is switched off; ask an admin`),
  FORBIDDEN_PAGE: define(
    403,
    (page: string, needed: string, have: string) =>
      have === 'viewer'
        ? `Access denied: you have view-only access to ${page}. Ask an admin for ${needed} access to make changes.`
        : `Access denied: you have no access to ${page}. Ask an admin for ${needed} access.`,
  ),

  // --- PO review API ----------------------------------------------------------------------------------------------
  UPLOAD_NOT_FOUND: define(404, (uploadId: string) => `No PO upload ${uploadId}`),
  SHIPMENT_NOT_FOUND: define(404, (uid: string) => `No shipment ${uid}`),
  // --- PO Overview editing (2026-10-14) ---
  SHIPMENT_NOT_EDITABLE: define(403, (uid: string) => `You can't edit shipment ${uid} (not one of your facilities, or view-only access)`),
  FIELDS_NOT_EDITABLE: define(403, (fields: string) => `You can't edit: ${fields}`),
  FIELDS_CHANGED_MEANWHILE: define(409, (count: number) => `${count} field(s) were changed by someone else since you opened the shipment`),
  APPOINTMENT_REMARK_REQUIRED: define(400, () => 'A changed appointment date needs a remark from the appointment remark list'),
  NO_CHANGES: define(400, () => 'Nothing to save: no field was changed'),
  PROCESSED_JSON_MISSING: define(409, (uploadId: string) => `PO upload ${uploadId} has no processed.json in S3 yet`),
  PO_FILE_MISSING: define(404, (uploadId: string) => `PO upload ${uploadId} has no PO file in S3`),
  UPLOAD_NOT_IN_REVIEW: define(409, (uploadId: string, status: string) => `PO upload ${uploadId} is ${status}, not in review any more; reload it`),
  UPLOAD_NOT_REJECTED: define(409, (uploadId: string, status: string) => `PO upload ${uploadId} is ${status}, not rejected; only a rejected PO can be reopened`),
  // --- Re-punch a sale order (2026-11-03) ---
  REPUNCH_CHANNEL_FIXED: define(409, () => 'The Uniware channel can be changed here only for a bulk order with one receiver: cancel the sale order and place the order again'),
  REPUNCH_NOT_READY: define(409, (uploadId: string, status: string) => `PO upload ${uploadId} is ${status}: only a processed PO with a sale order can be re-punched`),
  REPUNCH_PENDING: define(409, (uploadId: string, submissionId: string) => `PO upload ${uploadId} has a sale order cancel / re-punch waiting for approval (request ${submissionId})`),
  REPUNCH_LIMIT: define(409, (code: string, max: number) => `${code} was already re-punched ${max} times: ask an admin to look at it`),
  REPUNCH_NO_LINES: define(422, () => 'Every line would be removed: keep at least one line, or reject the PO instead'),
  REPUNCH_RETURNED: define(409, (count: number) => `The re-punch no longer passes the checks (${count} issue(s)); nothing was changed and the request is closed with the reason: ask again`),
  REPUNCH_NOTE_REQUIRED: define(400, () => 'Say what happened in the note (required for "Other")'),
  // --- Cancel / re-punch a sale order from POST FG (2026-12-16) ---
  SO_DISPATCHED: define(409, (code: string) => `${code} is already dispatched in Uniware: it can no longer be cancelled or re-punched`),
  SO_CANCEL_WAITING: define(409, (code: string) => `${code} must first be cancelled in Uniware: the new sale order is locked until then (cancel it in Uniware, or tick "cancelled by hand")`),
  SO_CLOSED: define(409, (code: string) => `${code} was cancelled from POST FG: this PO has no sale order to use any more`),
  SO_CANCEL_STATUS_INVALID: define(400, (allowed: string) => `Pick the cancel status for PO Overview: one of ${allowed}`),
  SO_CANCEL_NOT_FOUND: define(404, (id: string) => `Cancel record ${id} not found`),
  SO_CANCEL_NOT_OPEN: define(409, (id: string, status: string) => `Cancel record ${id} is ${status}: nothing to confirm`),
  SO_ACTION_OFF: define(409, (what: string) => `${what} is switched off (Users & Roles > Settings > Sale orders)`),
  NOT_COPT_APPROVER: define(403, () => 'Only the COPT team (or an admin / developer) can tick a sale order as cancelled by hand'),
  // --- Re-punch v2 step 1 (2026-12-23) ---
  SO_STAGE_BLOCKED: define(409, (code: string, why: string) => `${code} cannot be cancelled or re-punched now: ${why}`),
  NOT_SO_STAGE_APPROVER: define(403, (waiting: string) => `This request waits for ${waiting}: you cannot approve or reject it (admin / developer can)`),
  SO_REMARK_REQUIRED: define(400, () => 'Write a remark: it is required for every cancel and re-punch'),
  /** Re-punch v2 step 2 (2026-12-23): cancel / change requests from the Bulk portal. */
  SO_PORTAL_OFF: define(403, () => 'Asking to cancel or change a placed order is switched off (ask our team)'),
  SO_PORTAL_NO_SALE_ORDER: define(409, (po: string) => `${po} has no sale order yet: edit or cancel the order itself instead (reload it)`),
  SO_PORTAL_CHANGE_ONE: define(400, () => 'Pick one receiver for a change: each receiver has its own sale order'),
  SO_PORTAL_BAD_LINES: define(400, (why: string) => `Change not possible: ${why}`),
  /** Re-punch v2 step 3 (2026-12-24). */
  SO_SWITCH_UNSURE: define(502, (code: string, why: string) => `The facility switch of ${code} could not be confirmed in Uniware (${why}): check it there, then approve again`),
  // Facility selection (2026-12-24)
  FACILITY_PICK_BAD: define(400, (why: string) => `Facility switch: ${why}`),
  FACILITY_NOT_ACTIVE: define(400, (code: string) => `${code} is not an active warehouse`),
  FACILITY_REASON_REQUIRED: define(400, () => 'Pick why the PO ships from another warehouse (a note for "Other")'),
  FACILITY_SAME: define(409, (code: string) => `The PO already ships from ${code}`),
  FACILITY_EDIT_LOCKED: define(409, (why: string) => `The facility cannot change here: ${why}`),
  FACILITY_MASTER_NOT_ALLOWED: define(403, () => 'Only an Operations Manager, admin or developer can also update the channel master here (or leave it unticked)'),
  SO_PUTBACK_NOT_OPEN: define(409, (id: string) => `Request ${id} has no put back waiting (reload it)`),
  NOT_PUTBACK_PERSON: define(403, () => 'Only the Warehouse Manager of that warehouse (or an admin / developer) can tick the put back'),
  REVIEW_INCOMPLETE: define(422, (count: number) => `${count} issue(s) are still open: correct them, accept them (where allowed) or reject the PO`),
  // --- PO review approvals (2026-10-15) ---
  SUBMISSION_NOT_FOUND: define(404, (id: string) => `No PO review submission ${id}`),
  SUBMISSION_NOT_PENDING: define(409, (id: string, status: string) => `Submission ${id} is ${status}, not pending any more; reload it`),
  NOT_AN_APPROVER: define(403, (roles: string) => `Only ${roles} can approve or reject PO reviews`),
  // --- Margin changes, two-layer approval (2026-11-06, constants/margin-approval.ts) ---
  MARGIN_REQUEST_NOT_FOUND: define(404, (id: string) => `No margin change request ${id}`),
  MARGIN_REQUEST_PENDING: define(409, (what: string, id: string) => `${what} already has a margin change waiting for approval (request #${id}): approve or reject it first`),
  MARGIN_REQUEST_NOT_OPEN: define(409, (id: string, status: string) => `Margin change request #${id} is ${status}: nothing to decide`),
  MARGIN_APPROVER_ROLE: define(403, (step: string, roles: string) => `Only ${roles} can give ${step}`),
  MARGIN_APPROVER_SAME_PERSON: define(403, (why: string) => `You cannot approve this request: ${why}`),
  MARGIN_REQUEST_STALE: define(409, (id: string, detail: string) => `Margin change request #${id} no longer fits the master (${detail}): reject it and ask again`),
  REVIEW_RETURNED: define(409, (count: number) => `The PO no longer passes the checks (${count} issue(s)); it went back to In Review with the reason`),
  MASTER_UPDATE_NOT_CONFIRMED: define(409, (count: number) => `${count} of the selected approval(s) update the master on approval: confirm to go on`),
  ISSUE_REMARK_REQUIRED: define(422, (issueId: string, type: string) => `Issue ${issueId} (${type}) is accepted only with a remark: say why`),
  TOTAL_REMARK_REQUIRED: define(422, () => 'The PO total difference is accepted only with a remark: say why'),
  PRICE_DIFF_IDS_REQUIRED: define(400, () => 'Send the ids of the price difference lines to mark as sent'),
  PRICE_DIFF_SCOPE_REQUIRED: define(400, () => 'Name a PO (uploadId) or a channel'),
  ISSUE_NOT_ACCEPTABLE: define(422, (issueId: string, type: string) => `Issue ${issueId} (${type}) cannot be accepted: correct it or reject the PO`),
  ISSUE_NOT_OPEN: define(400, (issueId: string) => `Issue ${issueId} is not an open issue of this PO`),
  SKU_NOT_IN_MASTER: define(400, (pepCode: string, channel: string) => `${pepCode} is not in the ${channel} SKU master`),
  LOCATION_NOT_IN_CHANNEL: define(400, (id: string, channel: string) => `Location ${id} is not a ${channel} delivery location`),
  LINE_NOT_IN_PO: define(400, (lineNo: string) => `The PO has no line ${lineNo}`),

  // --- PO chain (po_uploads.error_details, resume) ----------------------------------------------------------------
  UNIWARE_CSV_MISSING: define(500, (csvPath: string) => `Uniware CSV ${csvPath} not found after the PO rows were saved; the sale order code must be checked by hand`),
  EMAIL_FOLDER_NOT_FOUND: define(500, (messageId: string) => `No stored email folder for message ${messageId}`),
  TOO_MANY_OCR_ATTEMPTS: define(500, (attempts: number, max: number) => `OCR already tried ${attempts} times (max ${max})`),

  // --- Channel detection: why an email is not a PO (reason.json / report.csv) ------------------------------------
  NO_SENDER: define(422, () => 'email has no sender'),
  UNKNOWN_SENDER: define(422, (from: string) => `no channel configured for sender ${from}`),
  NOT_PO_SUBJECT: define(
    422,
    (from: string, channels: string) => `sender ${from} is ${channels}, but the subject is not a PO subject`,
  ),
  /** 2026-10-26: a channel's sender + PO subject but without the PO file(s) (1mg's follow-ups, replies with no files). */
  NOT_PO_NO_FILES: define(
    422,
    (channel: string, need: string, got: string) => `${channel} email without its PO file (needs ${need}; got ${got || 'no attachments'})`,
  ),

  // --- Linked files (channels that send download links: FirstCry) -------------------------------------------------
  LINK_NOT_FOUND: define(502, (text: string) => `no link with text ${text}`),
  LINK_HOST_NOT_ALLOWED: define(502, (protocol: string, host: string) => `host not allowed: ${protocol}//${host}`),
  LINK_HTTP_ERROR: define(502, (status: number, host: string) => `HTTP ${status} from ${host}`),
  LINK_FILE_TOO_LARGE: define(502, (maxBytes: number) => `file over ${maxBytes} bytes`),
  LINK_NO_FILE: define(502, (host: string) => `no file and no redirect from ${host} (link expired?)`),
  LINK_TOO_MANY_REDIRECTS: define(502, () => 'too many redirects'),
  LINK_NOT_DOWNLOADED: define(502, () => 'not downloaded'),

  // --- OCR run (ocr-result.json: status skipped / failed) ---------------------------------------------------------
  OCR_FILES_MISSING: define(
    422,
    (channel: string, kind: string, pattern: string, files: string) => `${channel} needs a ${kind} matching ${pattern}, got [${files}]`,
  ),
  OCR_DOWNLOAD_FAILED: define(502, (problems: string) => `download failed: ${problems}`),
  OCR_S3_INPUT_DISABLED: define(500, () => 'OCR_INPUT_FROM_S3 needs S3_ENABLED=true'),
  OCR_S3_UPLOAD_FAILED: define(502, (reason: string) => `S3 upload before OCR failed: ${reason}`),
  OCR_TIMED_OUT: define(504, (ms: number) => `timed out after ${ms} ms`),
  /** The OCR's own error message, passed on as it is. */
  OCR_FAILED: define(502, (message: string) => message),
  OCR_EXITED: define(502, (exitCode: number | null) => `OCR exited with code ${exitCode}`),

  // --- PO processing (processed.json) -----------------------------------------------------------------------------
  NO_PROCESSING_ROUTE: define(422, (channel: string) => `no processing route for ${channel} yet`),
  NO_RAW_OUTPUT: define(422, () => 'no raw OCR output yet'),
  RAW_OUTPUT_INVALID: define(500, (file: string) => `${file}: no "Field,Value" header block`),

  // --- In-transit stock (2026-10-15) ------------------------------------------------------------------------------
  INTRANSIT_INPUT_UNKNOWN: define(404, (name: string) => `${name} is not an in-transit input; see GET /intransit/inputs`),
  INTRANSIT_INPUT_INVALID: define(422, (name: string, problems: string) => `${name} was not saved: ${problems}`),
  INTRANSIT_INPUTS_MISSING: define(422, (missing: string) => `Upload these first: ${missing}`),
  INTRANSIT_RUN_NOT_FOUND: define(404, (id: string) => `No in-transit run ${id}`),
  INTRANSIT_FILE_NOT_FOUND: define(404, (name: string) => `${name} is not on the server (not uploaded or fetched yet)`),
  INTRANSIT_FILE_NOT_CSV: define(422, (name: string) => `${name} is not a CSV; download it to open it`),
  INTRANSIT_RUN_FILE_UNKNOWN: define(404, (id: string, name: string) => `Run ${id} did not write ${name}`),
  INTRANSIT_SHEET_UNKNOWN: define(404, (sheet: string) => `${sheet} is not a sheet of the in-transit report`),
  SPLIT1_ROWS_INVALID: define(400, (problems: string) => `Split1 rows not added: ${problems}`),
  SPLIT1_COMPONENT_UNKNOWN: define(422, (skus: string) => `Not added: Uniware does not know these component SKUs: ${skus}`),
  INTRANSIT_RUN_NOT_DONE: define(409, (id: string, status: string) => `Run ${id} is ${status}; the report is ready only when it succeeded`),
  INTRANSIT_RUN_BUSY: define(409, (id: string, status: string) => `Run ${id} is ${status}; wait for it to finish`),
  INTRANSIT_RUN_NOT_STOPPABLE: define(409, (id: string, status: string) => `Run ${id} is ${status}: there is nothing to stop`),
  INTRANSIT_NOT_PAUSED: define(409, (id: string, what: string) => `Build ${id} is not waiting for ${what}`),
  INTRANSIT_SKU_ANSWERS_INVALID: define(400, (problem: string) => `The answers were not saved: ${problem}`),
  INTRANSIT_SOURCE_UNKNOWN: define(404, (source: string, sources: string) => `No connector ${source}; use one of: ${sources}`),
  INTRANSIT_CONNECTOR_RUNNING: define(409, (source: string, id: string) => `The ${source} fetch is already running (run ${id})`),
  INTRANSIT_CONNECTOR_NOT_CONFIGURED: define(500, (source: string, keys: string) => `The ${source} connector needs ${keys} in .env`),
  // a robot's login sent from a person's browser (the ERP Robot Login extension, 2026-11-02)
  INTRANSIT_LOGIN_INVALID: define(400, (problem: string) => `The login was not saved: ${problem}`),
  INTRANSIT_LOGIN_MISSING: define(422, (portal: string, how: string) => `This browser is not logged in to the ${portal}: ${how}`),
  INTRANSIT_CONNECTOR_FAILED: define(502, (source: string, reason: string) => `${source}: ${reason}`),
  INTRANSIT_FETCH_TODAY_ONLY: define(400, (source: string, date: string) => `${source} only gives the current state: it can be fetched for today, not ${date}`),
  INTRANSIT_DATE_INVALID: define(400, (date: string) => `${date} is not a day to work on (YYYY-MM-DD, not in the future)`),
  INTRANSIT_NOT_DAILY: define(400, (name: string) => `${name} is a master: it is replaced by uploading a new version, not deleted`),
  INTRANSIT_NOT_MASTER: define(400, (name: string) => `${name} is a daily file: it has no versions to restore`),
  INTRANSIT_VERSION_NOT_FOUND: define(404, (name: string, version: string) => `${name} has no saved version ${version}`),
  INTRANSIT_RUN_TIMED_OUT: define(504, (ms: number) => `stopped after ${ms} ms`),
  // --- In-transit S3 storage (2026-10-26) ---------------------------------------------------------------------------
  INTRANSIT_STORAGE_NOT_SET_UP: define(503, (missing: string) => `S3 storage is not set up on this computer (${missing})`),
  INTRANSIT_SPOOL_FULL: define(503, (mb: number) => `S3 has been unreachable and ${mb} MB already wait to be sent: try again when S3 is back`),
  INTRANSIT_SHEETS_UNAVAILABLE: define(404, (sheet: string) => `${sheet} was not saved separately for this run: download the workbook`),
  INTRANSIT_REPORT_EXPIRED: define(410, (what: string) => `${what}: no longer kept (Full Reports are kept 90 days); the week's and month's copies hold each period's final build`),
  INTRANSIT_BUSY: define(409, (what: string) => `Another machine is working on the same thing (${what}); try again in a moment`),
  INTRANSIT_SCOPE_READ_ONLY: define(403, (what: string, own: string) => `This computer writes only ${own}, not ${what}`),
  INTRANSIT_RUN_NOT_HERE: define(403, (id: string, host: string) => `Run ${id} belongs to ${host}: delete it there`),
  INTRANSIT_FACILITY_NOT_IN_CHECK: define(404, (code: string) => `${code} is not in the latest facility check: check again or refresh the page`),
  INTRANSIT_BUCKET_UNKNOWN: define(400, (bucket: string) => `Unknown stock bucket "${bucket}"`),
  INTRANSIT_MASTERS_PROD_ONLY: define(403, () => 'The in-transit masters are shared with production: change them on the live server (a test machine cannot)'),
  INTRANSIT_SKU_UNKNOWN: define(422, (skus: string) => `Not saved: these SKUs are neither in the product master nor in Uniware: ${skus}`),
  INTRANSIT_UNIWARE_NEEDED: define(422, (skus: string, reason: string) => `Not saved: ${skus} must be looked up in Uniware first (${reason})`),

  // --- D2C internal transfers (2026-11-03; constants/d2c-transfers.ts) ----------------------------------------------
  D2C_NOT_FOUND: define(404, (id: string) => `No internal transfer ${id}`),
  D2C_NOT_EDITABLE: define(409, (code: string, why: string) => `${code} cannot be changed: ${why}`),
  D2C_STALE: define(409, (code: string) => `${code} was changed by someone else since you opened it: reload it and try again`),
  D2C_INVALID: define(422, (problems: number) => `The transfer was not saved: ${problems} problem(s), see details`),
  D2C_UPLOAD_FILE: define(400, (reason: string) => `Upload rejected: ${reason}`),
  D2C_NO_MAPPING: define(422, (channel: string, location: string) => `No transfer location ${location} for channel ${channel}: add it in Masters`),
  // phase 5 (Uniware sale orders)
  D2C_NOT_LIVE: define(409, (facility: string) => `Uniware changes are switched off for ${facility}: only the test warehouses may be used until D2C transfers go live`),
  // local TEST ONLY mode (env.d2c.testOnly): nothing but test-facility transfers may change
  D2C_TEST_ONLY: define(409, (lane: string) => `local test mode: only TEST_FACILITY transfers can reach Uniware (${lane} is not a test transfer)`),
  D2C_TEST_ONLY_CHANGE: define(409, (lane: string) => `local test mode: only transfers between test facilities (TEST_FACILITY) can be changed here; ${lane} is a real route`),
  D2C_TEST_ONLY_MASTER: define(409, (why: string) => `local test mode: only TEST_FACILITY rows of the D2C transfer masters can be changed here; ${why}`),
  D2C_IN_FLIGHT: define(409, (code: string) => `${code}: its sale order request is still open in Uniware: wait until it is resolved (the sync checks it)`),
  D2C_UNIWARE_REFUSED: define(422, (code: string, why: string) => `${code}: Uniware refused: ${why}`),
  D2C_UNIWARE_DOWN: define(502, (code: string, why: string) => `${code}: Uniware could not be reached, nothing was changed: ${why}`),
  D2C_JOB_NOT_FOUND: define(404, (id: string) => `No sale order job ${id} on this server (it may have restarted): reload the list`),
  D2C_TOO_MANY: define(400, (max: number) => `At most ${max} transfers at a time`),
  // phase 6 (Uniware status sync)
  D2C_RESYNC_FORBIDDEN: define(403, () => 'A full resync (closed, cancelled and erroring transfers too) needs the "D2C transfers: full resync" permission'),
  // phase 7 (inward POs, GRN, variance reason)
  D2C_INVOICE_NOT_FOUND: define(404, (id: string) => `No invoice ${id} of an internal transfer`),
  D2C_TOO_MANY_INVOICES: define(400, (max: number) => `At most ${max} invoices at a time`),
  D2C_PDF_OFF: define(409, (why: string) => `Invoice PDFs cannot be put on inward POs on this server: ${why}`),

  // PO Overview download (2026-12-07)
  EXPORT_RUNNING: define(409, () => 'Your previous download is still being prepared: wait for it to finish, then download again'),
  EXPORT_BUSY: define(409, (n: number) => `${n} downloads are being prepared right now: please try again in a minute`),
  EXPORT_TOO_BIG_FOR_EXCEL: define(400, (rows: number, max: number) => `${rows.toLocaleString('en-IN')} rows do not fit in one Excel sheet (at most ${max.toLocaleString('en-IN')}): download CSV instead, or filter the list`),
  EXPORT_NO_COLUMNS: define(400, (max: number) => `Say which columns to download: 1 to ${max} col values "field|kind|Label"`),

  // --- Command-line scripts ---------------------------------------------------------------------------------------
  CLI_USAGE: define(400, (usage: string) => usage),
  CLI_LABEL_ROUTE_NOT_FOUND: define(400, (label: string, routes: string) => `No route for label "${label}". Routes: ${routes}`),
};

export type ErrorCode = keyof typeof ERRORS;
export type ErrorArgs<C extends ErrorCode> = Parameters<(typeof ERRORS)[C]['message']>;

/** ERROR_CODES.NO_SENDER === 'NO_SENDER', and so on for every error. */
export const ERROR_CODES = keysOf(ERRORS);

/** Why an email is not a PO: no sender, a sender that is no channel's, or a channel's sender with a non-PO subject. */
export type NotPoCode =
  | typeof ERROR_CODES.NO_SENDER
  | typeof ERROR_CODES.UNKNOWN_SENDER
  | typeof ERROR_CODES.NOT_PO_SUBJECT
  | typeof ERROR_CODES.NOT_PO_NO_FILES;

/** The message of an error, e.g. errorMessage(ERROR_CODES.UNKNOWN_SENDER, 'a@b.com'). */
export const errorMessage = <C extends ErrorCode>(code: C, ...args: ErrorArgs<C>): string =>
  (ERRORS[code].message as (...a: ErrorArgs<C>) => string)(...args);
