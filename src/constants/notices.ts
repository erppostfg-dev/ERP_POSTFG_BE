/*
 * Notices (2026-11-10, user: "I add a person and a message, they get a notification with the message and it stays 2
 * days; not a chat"). One-way notes shown in the top-bar bell (next to Feedback's). No history: every notice is deleted
 * 2 days after it was sent. No delete, no read receipts. Reply = a new notice back to the sender only (never to an
 * "everyone" notice). Admin / developer may send to EVERYONE; everyone else one person per notice.
 * Load: a notice to everyone is ONE row (to_user_id NULL), never one per person; "seen" = one row per person (the newest
 * notice id they have seen), not one per notice; the bell answer comes from a small in-memory list of the active
 * notices (the last 2 days), re-read only after a send or every CACHE_MS: a bell check costs no DB query.
 */

export const NOTICES = {
  BASE: '/notices',
  ROUTES: {
    MINE: '/',
    SEND: '/',
    SEEN: '/seen',
    PEOPLE: '/people',
    SETTINGS: '/settings',
    /** 2026-12-09: the roles + PO Overview teams a notice can go to (admin / developer). */
    GROUPS: '/groups',
    /** 2026-12-09: who has seen one of my notices (sender, admin / developer). */
    READS: '/:id/reads',
    /** 2026-12-09: take back my notice within TAKE_BACK_MS. */
    TAKE_BACK: '/:id',
  },
  /** Kept this long, then deleted (on the next send / the hourly sweep); never shown after. */
  KEEP_MS: 2 * 24 * 3600_000,
  /** 2026-12-09: the sender picks how long it stays (days); default DEFAULT_KEEP_DAYS. */
  KEEP_DAYS: [1, 2, 7],
  DEFAULT_KEEP_DAYS: 2,
  /** 2026-12-09: the sender may take a notice back this long after sending (it is deleted for everyone). */
  TAKE_BACK_MS: 5 * 60_000,
  /** 2026-12-09: people picked + @mentioned on one notice, at most. */
  MAX_PEOPLE: 50,
  /**
   * 2026-12-09 urgent email (user: "send a mail if it's urgent, don't overwhelm the mail service"): only an Important
   * notice with "also email" (admin / developer); AFTER_MS after sending, only to the people who have NOT seen it in the
   * app; ONE email per notice, recipients in BCC, BATCH per email; at most PER_DAY such notices a day for the whole app
   * (more = sent in the app only); the job looks every CHECK_MS; never on a laptop.
   */
  EMAIL: { AFTER_MS: 15 * 60_000, CHECK_MS: 5 * 60_000, BATCH: 50, PER_DAY: 20 },
  TEXT_MAX: 500,
  /** An in-app page path only (starts with "/"), e.g. /operations/po-review?tab=processed. */
  LINK_MAX: 300,
  /** Notices one person may send in 24 hours (replies included). */
  PER_DAY: 20,
  /** The bell shows at most this many (newest first). */
  LIST_MAX: 50,
  /** The active-notice list and the seen marks are re-read from the DB at most this often (a send refreshes at once). */
  CACHE_MS: 60_000,
  /** app_state key of the admin switch { enabled }. Default ON. */
  SETTINGS_KEY: 'notices:settings',
  /** Reply text shows the start of the notice it answers. */
  REPLY_QUOTE_MAX: 60,
  /**
   * The app's own notices (2026-11-27, Myntra STR alerts): from_user_id 0 = no person; shown as SYSTEM_NAME, no reply.
   * Not a user id (users start at 1; notices has no foreign key).
   */
  SYSTEM_FROM: 0,
  SYSTEM_NAME: 'POST_FG',
  /**
   * Web Push (2026-12-16, backlog C14 option 2, user: "do now"): the computer's pop-up even when POST FG is CLOSED (Chrome
   * / Edge running), at once (no 10 s check). Each person turns it on per browser (one row in push_subscriptions); every
   * notice to them is sent to the browser push service (Google / Microsoft / Mozilla, free), encrypted with the server's
   * VAPID keys (env VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT; missing = switched off, nothing breaks).
   * A row is kept only for the keys it was made with (APP_KEY_LENGTH chars of the public key's sha256): dev, prod and a
   * laptop never push to each other's browsers. Gone (404 / 410) = row removed; other failures counted, removed after
   * FAIL_MAX. Load: one query per notice (subscriptions + their roles / team), sends TTL_SECONDS, BATCH at a time.
   */
  PUSH: {
    ROUTES: { CONFIG: '/push', SUBSCRIBE: '/push', TEST: '/push/test' },
    APP_KEY_LENGTH: 16,
    ENDPOINT_MAX: 1000,
    KEY_MAX: 200,
    USER_AGENT_MAX: 300,
    /** A person's browsers, at most (the oldest is dropped when a new one turns on). */
    PER_USER_MAX: 10,
    FAIL_MAX: 5,
    /** The push service keeps an undelivered pop-up this long (the computer was off). */
    TTL_SECONDS: 24 * 3600,
    BATCH: 20,
    /** One push service call, at most (a slow service never holds the others for long). */
    TIMEOUT_MS: 10_000,
    BODY_MAX: 180,
    TITLE: (from: string, group: string | null, important: boolean) => `${important ? 'Important · ' : ''}${from}${group ? ` → ${group}` : ''}`,
    MENTIONED: '@ mentioned you ·',
    TEST_TITLE: 'POST FG notices',
    TEST_BODY: 'Pop-ups with POST FG closed are on for this browser.',
  },
} as const;

/** "to" value for a notice to every signed-in person. */
export const NOTICE_TO_EVERYONE = 'everyone';
