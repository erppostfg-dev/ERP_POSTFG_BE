import fs from 'fs/promises';
import type { BrowserContext, Page } from 'playwright';
import { QC_NYKAA_LOGIN_TEXT, QC_PORTAL_URLS, QcPortal } from '../../../../constants';
import { getGmail } from '../../../email-intake/gmail.client';
import { waitForPortalOtp } from '../../../email-intake/otp-mail';
import { bodyText, Log, markLoginDead, pageState, savePortalSession, sessionSavedAt } from './browser';
import { personLoginOf, personLoginRefusal } from './person-login';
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
export const blockedPage = (text: string, hasCaptchaInput = false, hasCaptchaFrame = false): string | null => {
  const cloudflare = /sorry, you have been blocked|you are being rate limited|rate limited|banned (you )?temporarily|attention required!?\s*\|?\s*cloudflare|checking your browser before|verify you are human|performing security verification/i;
  if (cloudflare.test(text)) return "the site's bot check (Cloudflare) refused the robot";
  // a picture check in a frame (Google reCAPTCHA / hCaptcha) has no captcha word on the page itself (Nykaa, 2026-12-14)
  if (hasCaptchaFrame) return 'a CAPTCHA (picture check) was shown';
  if (hasCaptchaInput || /\bcaptcha\b|(enter|type) the (characters|text) (you see|shown)|i'm not a robot/i.test(text)) return 'a CAPTCHA was shown';
  return null;
};

// visible ones only: many sites carry an invisible reCAPTCHA badge that blocks nothing
const CAPTCHA_INPUT = 'input[name*="captcha" i]:visible, input[id*="captcha" i]:visible, input[placeholder*="captcha" i]:visible, img[alt*="captcha" i]:visible, img[src*="captcha" i]:visible';

/** The picture check's challenge frames (the invisible badge is another frame and is not matched). */
const CAPTCHA_FRAME = 'iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"], iframe[title*="recaptcha challenge" i], iframe[src*="hcaptcha.com"][src*="challenge"]';

export interface FrameLook {
  visible: boolean;
  opacity: number;
  box: { x: number; y: number; width: number; height: number } | null;
}

/**
 * A challenge frame a person would see: visible, not faded out, a real size, inside the window. An idle frame is kept
 * hidden or off-screen by the page; a wrong "shown" would keep the robot off that portal for the day.
 */
export const frameShown = (f: FrameLook, vp: { width: number; height: number }): boolean => {
  if (!f.visible || !(f.opacity > 0) || !f.box) return false;
  const { x, y, width, height } = f.box;
  return width > 50 && height > 50 && x + width > 0 && y + height > 0 && x < vp.width && y < vp.height;
};

// runs in the page (string-free so the server's tsconfig needs no DOM types): the lowest opacity up the tree
const minOpacity = (el: unknown): number => {
  const g = globalThis as unknown as { getComputedStyle(n: unknown): { opacity: string } };
  let o = 1;
  for (let n = el as { parentElement: unknown } | null; n; n = n.parentElement as { parentElement: unknown } | null) o = Math.min(o, Number(g.getComputedStyle(n).opacity));
  return o;
};

const captchaFrameShown = async (page: Page): Promise<boolean> => {
  const vp = page.viewportSize() ?? { width: 1500, height: 900 };
  for (const frame of await page.locator(CAPTCHA_FRAME).all().catch(() => [])) {
    const look: FrameLook = {
      visible: await frame.isVisible().catch(() => false),
      opacity: await frame.evaluate(minOpacity).catch(() => 0),
      box: await frame.boundingBox().catch(() => null),
    };
    if (frameShown(look, vp)) return true;
  }
  return false;
};

/** What blocks the robot on this page now, or null. */
const pageBlock = async (page: Page): Promise<string | null> =>
  blockedPage(await bodyText(page), (await page.locator(CAPTCHA_INPUT).count().catch(() => 0)) > 0, await captchaFrameShown(page));

interface PortalLogin {
  /** Opened first with a saved login; a logged-out browser must land on the login page or show it. */
  homeUrl: string;
  loginUrl: string;
  loggedIn(page: Page): Promise<boolean>;
  /** Fill the first screen(s) and press the button that makes the portal mail the code. */
  requestOtp?(page: Page, c: PortalCreds): Promise<void>;
  /** Only a person's login is used (Connect Nykaa): never the login form, never a code (2026-12-14). */
  personLogin?: true;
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
  // seller.nykaa.com: from 2026-12-14 the robot only reuses a person's login (Connect Nykaa on the B2B page): Nykaa's
  // reCAPTCHA picture check stops every login from the server, so its login form is never opened and no code is asked for.
  nykaa: {
    homeUrl: QC_PORTAL_URLS.nykaa.history,
    loginUrl: QC_PORTAL_URLS.nykaa.login,
    personLogin: true,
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

/** A visit stopped by an error: a CAPTCHA on the page is said as such (blocked today), anything else as it came. */
const stoppedBy = async (portal: QcPortal, page: Page, gate: LoginGate | undefined, log: Log, err: unknown): Promise<LoginNeeded> => {
  if (err instanceof LoginNeeded) return err;
  try {
    await stopIfBlocked(portal, page, gate, log);
  } catch (blocked) {
    if (blocked instanceof LoginNeeded) return blocked;
  }
  return new LoginNeeded(`${portal}: ${firstLine(err)}`);
};

/**
 * A person's login only (Nykaa, 2026-12-14): opens the portal with it; on the login page = it stopped working (marked
 * in the saved file, which keeps who connected it). Never the login form, never a code; an error is not "stopped".
 */
const personLoginPortal = async (
  portal: QcPortal, robot: PortalLogin, page: Page, context: BrowserContext, sessionFile: string, log: Log, gate?: LoginGate,
): Promise<{ codeUsedAt: null }> => {
  const p = personLoginOf(await fs.readFile(sessionFile, 'utf8').catch(() => null));
  const refusal = personLoginRefusal(p);
  if (refusal) throw new LoginNeeded(`${portal}: ${refusal}`);
  const at = (iso: string | null | undefined): string => (iso ? istHhmm(Date.parse(iso)) : '?');
  const who = `connected at ${at(p?.connectedAt)} by ${p?.connectedBy ?? '?'}`;
  try {
    await page.goto(robot.homeUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(4_000);
    await stopIfBlocked(portal, page, gate, log);
    await tryAfterLogin(robot, page, log, portal);
    if (await robot.loggedIn(page)) {
      log(`${portal}: logged in (saved login ${who})`);
      await savePortalSession(context, sessionFile);
      return { codeUsedAt: null };
    }
  } catch (err) {
    log(`${portal}: page when the visit stopped: ${await pageState(page)}`);
    throw await stoppedBy(portal, page, gate, log, err);
  }
  log(`${portal}: the saved login stopped working (${who}; ${p?.workedAt ? `last worked at ${at(p.workedAt)}` : 'never worked for the robot'}); page: ${await pageState(page)}`);
  await markLoginDead(sessionFile);
  throw new LoginNeeded(`${portal}: ${QC_NYKAA_LOGIN_TEXT.STOPPED}`);
};

/**
 * Logs in (saved login, else the mailed code) and leaves the page logged in; the login is saved in `sessionFile`.
 * Returns the IST time a code was used (null = the saved login worked). Throws LoginNeeded when it cannot.
 */
export const loginPortal = async (
  portal: QcPortal, page: Page, context: BrowserContext, c: PortalCreds, sessionFile: string, log: Log, gate?: LoginGate,
): Promise<{ codeUsedAt: string | null }> => {
  const robot = LOGINS[portal];
  if (robot.personLogin) return personLoginPortal(portal, robot, page, context, sessionFile, log, gate);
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
    // never by itself for a person's-login portal (belt: personLoginPortal returned above)
    if (robot.personLogin || !robot.requestOtp) throw new LoginNeeded(`${portal}: the robot never logs in to ${portal} by itself`);
    const refused = gate ? await gate.mayLogin() : null;
    if (refused) throw new LoginNeeded(`${portal}: no new login - ${refused}`);
    log(`${portal}: logging in (a code will be mailed to the login)`);
    const sentAfterMs = Date.now();
    await robot.requestOtp(page, c);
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
    return { codeUsedAt: istHhmm(usedAt) };
  } catch (err) {
    log(`${portal}: page when the login stopped: ${await pageState(page)}`);
    // a login form behind a picture check times out: say CAPTCHA (blocked today), not "Timeout 30000ms"
    throw await stoppedBy(portal, page, gate, log, err);
  }
};
