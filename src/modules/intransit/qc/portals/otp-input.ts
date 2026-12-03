import type { Locator, Page } from 'playwright';

/*
 * Typing a mailed code into a portal's OTP screen (from the lab, 2026-12-03). Portals show either one box for the whole code or one box per
 * digit; both are handled. Boxes already filled by the login (email, password, PAN) are never touched.
 */

/** In-page: the visible, empty, editable text-like inputs that are not email / password, with their maxlength. */
const OTP_BOXES = `[...document.querySelectorAll('input')]
  .map((e, i) => ({ e, i }))
  .filter(({ e }) => e.offsetParent !== null && !e.disabled && !e.readOnly && !e.value
    && ['text', 'tel', 'number', 'password', ''].includes((e.getAttribute('type') || '').toLowerCase())
    && !/email|mail|user|pan|password|search/i.test([e.name, e.id, e.placeholder, e.getAttribute('aria-label') || ''].join(' '))
      || (e.offsetParent !== null && !e.value && /otp|code|digit|verification/i.test([e.name, e.id, e.placeholder, e.getAttribute('autocomplete') || '', e.getAttribute('aria-label') || ''].join(' '))))
  .map(({ e, i }) => ({ index: i, maxLength: e.maxLength }))`;

export interface OtpBoxes { indexes: number[]; perDigit: boolean }

/** Waits until the OTP screen shows its box(es); null when none shows in time. */
export const findOtpBoxes = async (page: Page, timeoutMs: number): Promise<OtpBoxes | null> => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const boxes = await page.evaluate<{ index: number; maxLength: number }[]>(OTP_BOXES).catch(() => []);
    if (boxes.length) {
      // one box per digit: 4+ boxes in a row (Nykaa's 6 boxes have no maxlength, 2026-11-19)
      const perDigit = boxes.length >= 4 && boxes.every((b) => b.maxLength === 1 || b.maxLength <= 0);
      return { indexes: perDigit ? boxes.map((b) => b.index) : [boxes[0].index], perDigit };
    }
    await page.waitForTimeout(500);
  }
  return null;
};

const inputAt = (page: Page, index: number): Locator => page.locator('input').nth(index);

/** Types the code: whole into the one box, or digit by digit. */
export const typeOtp = async (page: Page, boxes: OtpBoxes, code: string): Promise<void> => {
  if (!boxes.perDigit) {
    await inputAt(page, boxes.indexes[0]).fill(code);
    return;
  }
  if (boxes.indexes.length !== code.length) throw new Error(`the OTP screen has ${boxes.indexes.length} boxes but the code has ${code.length} digits`);
  for (let i = 0; i < code.length; i++) await inputAt(page, boxes.indexes[i]).fill(code[i]);
};
