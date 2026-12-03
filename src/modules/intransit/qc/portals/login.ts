import type { BrowserContext, Page } from 'playwright';
import { QC_PORTAL_URLS, QcPortal } from '../../../../constants';
import { getGmail } from '../../../email-intake/gmail.client';
import { waitForPortalOtp } from '../../../email-intake/otp-mail';
import { bodyText, Log, pageState, savePortalSession, sessionSavedAt } from './browser';
import { findOtpBoxes, OtpBoxes, typeOtp } from './otp-input';
import { instamartLoggedIn } from './rows';
import type { PortalCreds } from './types';

/*
 * Logging in to a vendor portal the way a person does (from the lab, 2026-12-03): the saved login first; else the login
 * screens and the code mailed to the intake mailbox - ONE try per build (no second code mail). The code itself is never
 * logged, only the time it was used.
 */

/** The login did not work: the reports of that portal are "login needed" for this build. */
export class LoginNeeded extends Error {}

interface PortalLogin {
  /** Opened first with a saved login; a logged-out browser must land on the login page or show it. */
  homeUrl: string;
  loginUrl: string;
  loggedIn(page: Page): Promise<boolean>;
  /** Fill the first screen(s) and press the button that makes the portal mail the code. */
  requestOtp(page: Page, c: PortalCreds): Promise<void>;
  enterOtp?(page: Page, boxes: OtpBoxes, code: string): Promise<void>;
  /** After the login, on to the page the work starts from (Instamart: the Supply Portal). */
  afterLogin?(page: Page): Promise<void>;
  /** A saved login older than this is not tried (Instamart's lasts ~1-1.5 h). */
  maxSessionAgeMs?: number;
}

const notOnLogin = (path: RegExp) => async (page: Page): Promise<boolean> =>
  !path.test(new URL(page.url()).pathname) && !(await page.locator('input[type="password"]:visible').count());

const CLICK = { timeout: 8_000 };

/** Instamart: Pep Technologies on /account-select, then Brand Portal > Supply Portal (/im-vendor/...). */
const toSupply = async (page: Page): Promise<void> => {
  await page.waitForTimeout(3_000);
  if (/session expired|log ?in again/i.test(await bodyText(page))) return;
  if (/account-select/.test(page.url())) {
    await page.getByText(/^\s*Pep Technologies\s*$/).first().click(CLICK);
    await page.waitForTimeout(6_000);
  }
  if (!/im-vendor/.test(page.url())) {
    await page.getByText(/^\s*Brand Portal\s*$/).first().click(CLICK);
    await page.waitForTimeout(1_500);
    await page.getByText(/^\s*Supply Portal\s*$/).last().click(CLICK);
    await page.waitForTimeout(8_000);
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
};

// "Verify & Login" (Purplle), "Submit OTP", "Log In", ...
const SUBMIT_AFTER_OTP = /^\s*(verify(\s+otp)?(\s*(&|and)\s*log ?in)?|submit(\s+otp)?|continue|log ?in|sign ?in|confirm|proceed)\s*$/i;
const istHhmm = (ms: number): string => new Date(ms + 330 * 60_000).toISOString().slice(11, 16);

const tryAfterLogin = async (robot: PortalLogin, page: Page): Promise<void> => {
  if (robot.afterLogin) await robot.afterLogin(page).catch(() => undefined);
};

/**
 * Logs in (saved login, else the mailed code) and leaves the page logged in; the login is saved in `sessionFile`.
 * Returns the IST time a code was used (null = the saved login worked). Throws LoginNeeded when it cannot.
 */
export const loginPortal = async (
  portal: QcPortal, page: Page, context: BrowserContext, c: PortalCreds, sessionFile: string, log: Log,
): Promise<{ codeUsedAt: string | null }> => {
  const robot = LOGINS[portal];
  const savedAt = await sessionSavedAt(sessionFile);
  const fresh = savedAt !== null && (!robot.maxSessionAgeMs || (savedAt > 0 && Date.now() - savedAt < robot.maxSessionAgeMs));
  if (fresh) {
    await page.goto(robot.homeUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
    await page.waitForTimeout(4_000);
    await tryAfterLogin(robot, page);
    if (await robot.loggedIn(page)) {
      log(`${portal}: logged in (saved login)`);
      await savePortalSession(context, sessionFile);
      return { codeUsedAt: null };
    }
    log(`${portal}: the saved login has expired`);
  } else if (savedAt !== null) log(`${portal}: the saved login is too old - logging in afresh`);
  try {
    await page.goto(robot.loginUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3_000);
    log(`${portal}: logging in (a code will be mailed to the login)`);
    const sentAfterMs = Date.now();
    await robot.requestOtp(page, c);
    const boxes = await findOtpBoxes(page, 30_000);
    if (!boxes) throw new LoginNeeded(`${portal}: no code box appeared after the login button`);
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
      if (robot.afterLogin && !/\/login\b/i.test(new URL(page.url()).pathname)) await tryAfterLogin(robot, page);
      if (await robot.loggedIn(page)) break;
      if (Date.now() > end) throw new LoginNeeded(`${portal}: still not logged in after the code (a person may have logged in at the same time)`);
    }
    await page.waitForTimeout(2_000);
    await savePortalSession(context, sessionFile);
    log(`${portal}: logged in (login saved)`);
    return { codeUsedAt: istHhmm(usedAt) };
  } catch (err) {
    log(`${portal}: page when the login stopped: ${await pageState(page)}`);
    if (err instanceof LoginNeeded) throw err;
    throw new LoginNeeded(`${portal}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }
};
