import type { BrowserContext, Page } from 'playwright';
import { QC_PORTAL_URLS, QcPortal } from '../../../../constants';
import { getGmail } from '../../../email-intake/gmail.client';
import { waitForPortalOtp } from '../../../email-intake/otp-mail';
import { bodyText, Log, pageState, savePortalSession, sessionSavedAt } from './browser';
import { findOtpBoxes, OtpBoxes, typeOtp } from './otp-input';
import { startLoginDiag } from './login-diag';
import { instamartLoggedIn } from './rows';
import type { PortalCreds } from './types';

/*
 * Logging in to a vendor portal the way a person does (from the lab, 2026-12-03): the saved login first; else the login
 * screens and the code mailed to the intake mailbox - ONE try per build (no second code mail). The code itself is never
 * logged, only the time it was used.
 */

/** The login did not work: the reports of that portal are "login needed" for this build. */
export class LoginNeeded extends Error {}

/**
 * The main process's say on a login (2026-12-08): may a code be asked for now (Nykaa: one login a day), and the
 * portal blocked for the rest of the day (CAPTCHA / Cloudflare). Absent = no cap, nothing marked.
 */
export interface LoginGate {
  /** null = go ahead (and the login is counted); else why not. */
  mayLogin(): Promise<string | null>;
  block(why: string): Promise<void>;
}

/**
 * A page a robot must stop at and leave to a person (never solved or worked around): Cloudflare's block / check pages
 * (Blinkit, lab 2026-12-01: "rate limited / banned temporarily") and an image CAPTCHA (Nykaa after ~5 logins a day,
 * lab 2026-11-19). Returns what it is, or null.
 */
export const blockedPage = (text: string, hasCaptchaInput = false): string | null => {
  const cloudflare = /sorry, you have been blocked|you are being rate limited|rate limited|banned (you )?temporarily|attention required!?\s*\|?\s*cloudflare|checking your browser before|verify you are human|performing security verification/i;
  if (cloudflare.test(text)) return "the site's bot check (Cloudflare) refused the robot";
  if (hasCaptchaInput || /\bcaptcha\b|(enter|type) the (characters|text) (you see|shown)|i'm not a robot/i.test(text)) return 'a CAPTCHA was shown';
  return null;
};

// visible ones only: many sites carry an invisible reCAPTCHA badge that blocks nothing
const CAPTCHA_INPUT = 'input[name*="captcha" i]:visible, input[id*="captcha" i]:visible, input[placeholder*="captcha" i]:visible, img[alt*="captcha" i]:visible, img[src*="captcha" i]:visible';

/** What blocks the robot on this page now, or null. */
const pageBlock = async (page: Page): Promise<string | null> =>
  blockedPage(await bodyText(page), (await page.locator(CAPTCHA_INPUT).count().catch(() => 0)) > 0);

interface PortalLogin {
  /** Opened first with a saved login; a logged-out browser must land on the login page or show it. */
  homeUrl: string;
  loginUrl: string;
  loggedIn(page: Page): Promise<boolean>;
  /** Fill the first screen(s) and press the button that makes the portal mail the code. */
  requestOtp(page: Page, c: PortalCreds, beforeClick?: () => Promise<void>): Promise<void>;
  enterOtp?(page: Page, boxes: OtpBoxes, code: string): Promise<void>;
  /** After the login, on to the page the work starts from (Instamart: the Supply Portal). */
  afterLogin?(page: Page): Promise<void>;
  /** A saved login older than this is not tried (Instamart's lasts ~1-1.5 h). */
  maxSessionAgeMs?: number;
}

const notOnLogin = (path: RegExp) => async (page: Page): Promise<boolean> =>
  !path.test(new URL(page.url()).pathname) && !(await page.locator('input[type="password"]:visible').count());

const onLoginPath = (page: Page): boolean => /\/login\b/i.test(new URL(page.url()).pathname);

const CLICK = { timeout: 8_000 };

/**
 * Instamart: Pep Technologies on /account-select, then the Supply Portal (/im-vendor/...). Logged in it may land on a
 * Brand Portal page (/im-discounts, 2026-12-08): the Supply Portal's Downloads page is opened straight; the "Brand
 * Portal" dropdown > Supply Portal only when that does not stay there.
 */
const toSupply = async (page: Page): Promise<void> => {
  await page.waitForTimeout(3_000);
  if (/session expired|log ?in again/i.test(await bodyText(page))) return;
  if (onLoginPath(page)) return;
  if (/account-select/.test(page.url())) {
    await page.getByText(/^\s*Pep Technologies\s*$/).first().click(CLICK);
    await page.waitForTimeout(6_000);
  }
  if (!/im-vendor/.test(page.url())) {
    await page.goto(QC_PORTAL_URLS.instamart.downloads, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
    await page.waitForTimeout(8_000);
  }
  if (!/im-vendor/.test(page.url()) && !onLoginPath(page)) {
    await page.getByText(/^\s*Brand Portal\s*$/).first().click(CLICK);
    await page.waitForTimeout(1_500);
    await page.getByText(/^\s*Supply Portal\s*$/).last().click(CLICK);
    await page.waitForTimeout(8_000);
  }
};

/**
 * Blinkit PartnersBiz: after the login it asks Vendor or Manufacturer (we are the Manufacturer), then may show a tour
 * (Skip / Okay, got it) - lab peek blinkit-soh.ts, 2026-11-25.
 */
const toManufacturer = async (page: Page): Promise<void> => {
  await page.waitForTimeout(2_000);
  const pick = page.getByText(/^\s*Manufacturer\s*$/i).first();
  if (await pick.isVisible().catch(() => false)) {
    await pick.click(CLICK);
    await page.waitForTimeout(4_000);
  }
  for (const name of [/^\s*Skip\s*$/i, /^\s*Okay, got it\s*$/i]) {
    const b = page.getByRole('button', { name }).first();
    if (await b.isVisible().catch(() => false)) {
      await b.click(CLICK).catch(() => undefined);
      await page.waitForTimeout(1_000);
    }
  }
};

const LOGINS: Record<QcPortal, PortalLogin> = {
  // brands.zepto.co.in/login: Email ID + Password > Log In > one OTP box (team login, 2026-11-19)
  zepto: {
    homeUrl: QC_PORTAL_URLS.zepto.reports,
    loginUrl: QC_PORTAL_URLS.zepto.login,
    async requestOtp(page, c) {
      await page.locator('input#email').fill(c.user);
      await page.locator('input#password').fill(c.password ?? '');
      await page.getByRole('button', { name: /^\s*Log In\s*$/i }).click();
    },
    loggedIn: notOnLogin(/\/login\b/i),
  },
  // purplle.finapiq.com/signIn > Vendor login: PAN > Continue > registered email > Send OTP; no password (2026-11-19)
  purplle: {
    homeUrl: QC_PORTAL_URLS.purplle.home,
    loginUrl: QC_PORTAL_URLS.purplle.login,
    async requestOtp(page, c) {
      if (!/vendorSignIn/i.test(page.url())) await page.getByRole('button', { name: /Vendor login click here/i }).click();
      await page.locator('input[name="permanent_account_number"]').fill(c.pan ?? '');
      await page.getByRole('button', { name: /^\s*Continue\s*$/i }).click();
      await page.locator('input[name="email"]').fill(c.user);
      await page.getByRole('button', { name: /^\s*Send OTP\s*$/i }).click();
    },
    loggedIn: notOnLogin(/\/(signIn|vendorSignIn)\b/i),
  },
  // partner.instamart.in: email > Send OTP > 6 boxes (robot-only login ecommerce@, user 2026-12-03)
  instamart: {
    homeUrl: QC_PORTAL_URLS.instamart.downloads,
    loginUrl: QC_PORTAL_URLS.instamart.login,
    async requestOtp(page, c) {
      await page.locator('input#email-input').fill(c.user);
      await page.getByRole('button', { name: /^\s*Send OTP\s*$/i }).click();
    },
    async loggedIn(page) {
      return instamartLoggedIn(page.url(), await bodyText(page));
    },
    // fill() on each box left them empty: click the first box and type like a person
    async enterOtp(page, boxes, code) {
      await page.locator('input').nth(boxes.indexes[0]).click();
      await page.keyboard.type(code, { delay: 150 });
    },
    afterLogin: toSupply,
    maxSessionAgeMs: 60 * 60_000,
  },
  // seller.nykaa.com/login: email > "Login to Nykaa" > /auth/verify, 6 boxes > Verify; no password (lab 2026-11-19).
  // Robot-only login (user 2026-12-01); at most QC_NYKAA_MAX_LOGINS_PER_DAY logins with a code (its CAPTCHA came after ~5).
  nykaa: {
    homeUrl: QC_PORTAL_URLS.nykaa.history,
    loginUrl: QC_PORTAL_URLS.nykaa.login,
    async requestOtp(page, c, beforeClick) {
      await page.locator('input[name="email"]').fill(c.user);
      await beforeClick?.(); // TEMPORARY diag (test/nykaa-login-diag)
      await page.getByRole('button', { name: /Login to Nykaa/i }).click();
      await page.waitForURL(/\/auth\/verify/, { timeout: 30_000 });
    },
    loggedIn: notOnLogin(/\/(login|auth)\b/i),
  },
  // partnersbiz.com (Blinkit): email > "Request OTP" > 6 boxes > "Submit OTP"; no password (lab 2026-11-25). The login
  // page is the site root, so logged in = no email box and no OTP wording.
  blinkit: {
    homeUrl: QC_PORTAL_URLS.blinkit.requests,
    loginUrl: QC_PORTAL_URLS.blinkit.login,
    async requestOtp(page, c) {
      await page.locator('input[type="email"]').fill(c.user);
      await page.getByRole('button', { name: /^\s*Request OTP\s*$/i }).click();
    },
    async loggedIn(page) {
      if (await page.locator('input[type="email"]:visible').count()) return false;
      const text = await bodyText(page);
      if (!text || blockedPage(text)) return false;
      return !/request otp|enter (the )?otp|verify otp|resend otp/i.test(text);
    },
    afterLogin: toManufacturer,
  },
};

// "Verify & Login" (Purplle), "Submit OTP", "Log In", ...
const SUBMIT_AFTER_OTP = /^\s*(verify(\s+otp)?(\s*(&|and)\s*log ?in)?|submit(\s+otp)?|continue|log ?in|sign ?in|confirm|proceed)\s*$/i;
const istHhmm = (ms: number): string => new Date(ms + 330 * 60_000).toISOString().slice(11, 16);
const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split('\n')[0];

const tryAfterLogin = async (robot: PortalLogin, page: Page, log: Log, portal: QcPortal): Promise<void> => {
  if (robot.afterLogin) await robot.afterLogin(page).catch((err: unknown) => log(`${portal}: after the login - ${firstLine(err)}`));
};

/** Stops at a CAPTCHA / Cloudflare page: marks the portal blocked for the day and says so (never bypassed). */
const stopIfBlocked = async (portal: QcPortal, page: Page, gate: LoginGate | undefined, log: Log): Promise<void> => {
  const why = await pageBlock(page);
  if (!why) return;
  log(`${portal}: ${why} - the robot stops; no more ${portal} visits today`);
  await gate?.block(why).catch(() => undefined);
  throw new LoginNeeded(`${portal}: ${why} - not tried again today; upload the file by hand`);
};

/**
 * Logs in (saved login, else the mailed code) and leaves the page logged in; the login is saved in `sessionFile`.
 * Returns the IST time a code was used (null = the saved login worked). Throws LoginNeeded when it cannot.
 */
export const loginPortal = async (
  portal: QcPortal, page: Page, context: BrowserContext, c: PortalCreds, sessionFile: string, log: Log, gate?: LoginGate,
): Promise<{ codeUsedAt: string | null }> => {
  const robot = LOGINS[portal];
  const savedAt = await sessionSavedAt(sessionFile);
  const fresh = savedAt !== null && (!robot.maxSessionAgeMs || (savedAt > 0 && Date.now() - savedAt < robot.maxSessionAgeMs));
  const loggedInNow = async (how: string): Promise<{ codeUsedAt: null }> => {
    log(`${portal}: logged in (${how})`);
    await savePortalSession(context, sessionFile);
    return { codeUsedAt: null };
  };
  if (fresh) {
    await page.goto(robot.homeUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
    await page.waitForTimeout(4_000);
    await stopIfBlocked(portal, page, gate, log);
    await tryAfterLogin(robot, page, log, portal);
    if (await robot.loggedIn(page)) return loggedInNow('saved login');
    log(`${portal}: the saved login has expired`);
  } else if (savedAt !== null) log(`${portal}: the saved login is too old - logging in afresh`);
  // TEMPORARY diag (test/nykaa-login-diag): what the Nykaa login sent and got back, when it stops
  const diag = portal === 'nykaa' ? startLoginDiag(portal, page, log, sessionFile) : null;
  try {
    await page.goto(robot.loginUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3_000);
    await stopIfBlocked(portal, page, gate, log);
    // the portal may still know the browser and skip its login page (Instamart went straight to its Brand Portal on
    // 2026-12-08, and the robot then looked for an email box that was not there)
    if (savedAt !== null && !onLoginPath(page) && !(await page.locator('input[type="email"]:visible, input#email-input:visible, input[name="email"]:visible').count())) {
      await tryAfterLogin(robot, page, log, portal);
      if (await robot.loggedIn(page)) return loggedInNow('the portal still knew the saved login');
      if (robot.afterLogin) {
        await page.goto(robot.loginUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(3_000);
      }
    }
    const refused = gate ? await gate.mayLogin() : null;
    if (refused) throw new LoginNeeded(`${portal}: no new login - ${refused}`);
    log(`${portal}: logging in (a code will be mailed to the login)`);
    const sentAfterMs = Date.now();
    await robot.requestOtp(page, c, diag ? () => diag.form('input[name="email"]', /Login to Nykaa/i) : undefined);
    const boxes = await findOtpBoxes(page, 30_000);
    if (!boxes) {
      await stopIfBlocked(portal, page, gate, log);
      throw new LoginNeeded(`${portal}: no code box appeared after the login button`);
    }
    const code = await waitForPortalOtp(getGmail(), portal, { sentAfterMs, to: c.user }).catch((err: unknown) => {
      throw new LoginNeeded(err instanceof Error ? err.message : String(err));
    });
    const usedAt = Date.now();
    await (robot.enterOtp ?? typeOtp)(page, boxes, code);
    await page.waitForTimeout(800);
    const submit = page.getByRole('button', { name: SUBMIT_AFTER_OTP }).last();
    if (await submit.isVisible().catch(() => false)) await submit.click();
    log(`${portal}: the robot used a code at ${istHhmm(usedAt)} IST`);
    const end = Date.now() + 45_000;
    for (;;) {
      await page.waitForTimeout(2_000);
      await stopIfBlocked(portal, page, gate, log);
      if (robot.afterLogin && !onLoginPath(page)) await tryAfterLogin(robot, page, log, portal);
      if (await robot.loggedIn(page)) break;
      if (Date.now() > end) throw new LoginNeeded(`${portal}: still not logged in after the code (a person may have logged in at the same time)`);
    }
    await page.waitForTimeout(2_000);
    await savePortalSession(context, sessionFile);
    log(`${portal}: logged in (login saved)`);
    diag?.stop();
    return { codeUsedAt: istHhmm(usedAt) };
  } catch (err) {
    log(`${portal}: page when the login stopped: ${await pageState(page)}`);
    await diag?.dump(err instanceof Error ? err.message : String(err)).catch(() => undefined);
    if (err instanceof LoginNeeded) throw err;
    throw new LoginNeeded(`${portal}: ${firstLine(err)}`);
  }
};
