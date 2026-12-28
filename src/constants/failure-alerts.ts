/*
 * Failure alerts (2026-12-28, user: "if the application has an issue we have to send a notice alert and the email"; the
 * Flipkart robot failed 62 times in 5 days and nobody was told). A look every CHECK_MS reads what each job already
 * stores about its last run: failed AFTER times in a row = one bell notice + one email, still failing = one reminder per
 * REMIND_MS, works again = one message. Who: the "POST FG failures" mail list (Users & Roles > Email: To / CC, pause,
 * switch off); people on it who use POST_FG get the bell too.
 */
export const FAILURE_ALERTS = {
  /** app_state key: { <job>: FailureState }. */
  STATE_KEY: 'failure-alerts:state',
  CHECK_MS: 5 * 60_000,
  REMIND_MS: 24 * 3600_000,
  /** An email that could not be sent (Gmail down) is tried again after this. */
  MAIL_RETRY_MS: 30 * 60_000,
  GMAIL_TIMEOUT_MS: 20_000,
  ERROR_MAX: 300,
  /** The bell's text is short (NOTICES.TEXT_MAX); the technical error is in the email only. */
  TEST_PREFIX: '[DEV] ',
} as const;

export type FailureJobKey = 'flipkart-robot' | 'myntra-robot' | 'amazon' | 'gmail-intake';

export interface FailureJobDef {
  key: FailureJobKey;
  name: string;
  /** Failed runs in a row before people are told. */
  after: number;
  impact: string;
  action: string;
  link: string | null;
  /** The error in plain words: the first pattern that fits, else GENERIC_PROBLEM. */
  problems: { match: RegExp; text: string }[];
}

const PULLS_LINK = '/operations/amazon-inbound?tab=channels';
export const GENERIC_PROBLEM = 'It stopped with an error (see the technical error below).';

export const FAILURE_JOBS: readonly FailureJobDef[] = [
  {
    key: 'flipkart-robot',
    name: 'Flipkart robot',
    after: 2,
    impact: 'New Flipkart consignments are not coming into POST FG.',
    action: 'Upload the consignment CSVs in Manual Upload > Flipkart until it works again.',
    link: PULLS_LINK,
    problems: [
      { match: /no OTP mail/i, text: 'The login code (OTP) email from Flipkart did not arrive.' },
      { match: /Username or phone|Mobile number|password|OTP|open the dashboard|'Login'|Continue/i, text: 'It cannot log in to Seller Hub. The login page may have changed.' },
      { match: /Scheduled card|consignment\(s\)/i, text: 'It could not read the Scheduled consignments list on Seller Hub.' },
      { match: /locator|Timeout/i, text: 'Seller Hub was too slow, or its page has changed.' },
    ],
  },
  {
    key: 'myntra-robot',
    name: 'Myntra STR robot',
    // nothing runs it again by itself (constants MYNTRA_STR), so a second failure may never come
    after: 1,
    impact: 'Waiting Myntra STRs are not being downloaded.',
    action: 'Press Connect & run on Channel Pulls > Myntra, or upload the STR CSVs in Manual Upload.',
    link: PULLS_LINK,
    problems: [{ match: /login|session|connect/i, text: 'The Myntra login is needed again.' }],
  },
  {
    key: 'amazon',
    name: 'Amazon pull',
    after: 2,
    impact: 'New Amazon shipments are not coming into POST FG.',
    action: 'It keeps trying by itself. If this is urgent, upload the shipment file in Manual Upload > Amazon.',
    link: PULLS_LINK,
    problems: [
      { match: /401|403|unauthori|access.?denied|invalid_grant|token/i, text: 'Amazon refused our login (keys or permission).' },
      { match: /429|quota|throttl/i, text: 'Amazon is limiting our requests.' },
      { match: /timeout|fetch failed|ECONN|ENOTFOUND|50\d/i, text: 'Amazon could not be reached.' },
    ],
  },
  {
    key: 'gmail-intake',
    name: 'Gmail intake',
    after: 2,
    impact: 'PO emails from all channels are not being read, and POST FG cannot send emails.',
    action: 'Upload urgent POs in Manual Upload. Missed emails are taken by themselves once it works again.',
    link: null,
    problems: [
      { match: /invalid_grant|invalid_client|unauthorized/i, text: 'Google refused the mailbox login. The password may have changed: a new Gmail token is needed.' },
      { match: /timeout|ECONN|ENOTFOUND|fetch failed/i, text: 'Gmail could not be reached.' },
    ],
  },
];
