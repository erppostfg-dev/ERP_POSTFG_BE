import { env } from '../../config/env';
import { MAIL_LIST } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { logError } from '../../utils/classify-error';
import { sendToList } from '../mail/mail-lists.service';

/*
 * The D2C automatic Uniware work mail (MAIL_LIST.D2C_AUTO_UNIWARE): plain text + the D2C Transfers page link. Shared by
 * the invoice PDF attach, the keep-alive of the saved Uniware login and the two-live-POs check (2026-12-14).
 */

const link = () => `${env.auth.redirectUrl.replace(/\/+$/, '')}/operations/d2c-transfers`;

/** Sends one mail; true when someone got it (the list has an active recipient), false when nobody / it failed. */
export const sendD2cAutoMail = async (subject: string, text: string): Promise<boolean> => {
  try {
    const sent = await sendToList(MAIL_LIST.D2C_AUTO_UNIWARE, {
      subject, text: `${text}\n\n${link()}`, html: `<pre>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre><p><a href="${link()}">${link()}</a></p>`,
    });
    return sent !== null;
  } catch (err) {
    logError(LOG_SOURCE.MAIL, `[d2c-mail] mail not sent: ${subject}`, err);
    return false;
  }
};
