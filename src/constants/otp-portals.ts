/*
 * Portals whose login code (OTP) is mailed to us (moved from the lab ERP_OTP_LAB, 2026-12-03; the B2B report's portal
 * robots use zepto, purplle, instamart). Zepto and Purplle reach the intake mailbox through the SupplyPo Google Group
 * (List-ID supplyPO.mcaffeine.com), so From is always "... via SupplyPo <supplyPO@mcaffeine.com>": the portal is
 * told apart by its real address in X-Original-From / Reply-To (read from real mails, 2026-11-19).
 *
 * Purplle: X-Original-Sender is the person the code was sent to (ankit.maytre@), NOT Purplle, so the backend's
 * originalSender() (X-Original-Sender first) would name the wrong sender. See portalSender() in otp-mail.ts.
 */

export interface OtpPortal {
  key: string;
  label: string;
  /** Gmail search narrowing the candidates (Gmail cannot search Reply-To; the sender is checked after). */
  query: string;
  /** The portal's real sender address(es), lower case: X-Original-From / Reply-To must be one of these. */
  senders: string[];
  /** The subject, exactly as the portal sends it (case-insensitive). */
  subject: RegExp;
  /** The code: group 1, tried on the body first, then the subject. */
  code: RegExp;
  /** How long the portal says a code is valid. */
  validMs: number;
}

const GROUP = 'list:supplyPO.mcaffeine.com';

export const OTP_PORTALS = {
  zepto: {
    key: 'zepto',
    label: 'Zepto vendor portal',
    query: `${GROUP} subject:"Email Otp"`,
    senders: ['mailer@zeptonow.com'],
    subject: /^\s*Email Otp\s*$/i,
    // "Hi, Your otp code is 1234. Enter this code in our website to login. This code will be valid for 5 minutes"
    code: /otp code is\s*(\d{4,8})\b/i,
    validMs: 5 * 60_000,
  },
  purplle: {
    key: 'purplle',
    label: 'Purplle vendor portal',
    query: `${GROUP} subject:"Your OTP for Vendor Portal Login"`,
    senders: ['proiqpurplle@cresolv.com'],
    subject: /^\s*Your OTP for Vendor Portal Login\s*$/i,
    // "Your OTP is 123456. It will expire in 5 minutes."
    code: /Your OTP is\s*(\d{4,8})\b/i,
    validMs: 5 * 60_000,
  },
  nykaa: {
    key: 'nykaa',
    label: 'Nykaa seller portal',
    query: `${GROUP} subject:"Verification Code to Login into your Nykaa account"`,
    senders: ['noreply@nykaa.com'],
    subject: /^\s*Verification Code to Login into your Nykaa account\s*$/i,
    // "Please find below the 6-digit verification code ... Verification Code - 123456 If you didn't make this request ..."
    code: /Verification Code\s*[-:]\s*(\d{4,8})\b/i,
    // the mail gives no validity; 5 min like the others (the robot reads it right after asking)
    validMs: 5 * 60_000,
  },
  // Blinkit (PartnersBiz): NOT through the group - ankit.maytre@ forwards it straight to erp.postfg@ with a Gmail
  // filter (2026-11-25), so From is the portal itself and To stays ankit.maytre@.
  blinkit: {
    key: 'blinkit',
    label: 'Blinkit PartnersBiz portal',
    query: 'from:noreply@partnersbiz.com subject:"Your OTP for PartnersBiz login"',
    senders: ['noreply@partnersbiz.com'],
    subject: /^\s*Your OTP for PartnersBiz login\s*$/i,
    // "Your One Time Password (OTP) 123456 This OTP is valid for 10 minutes. ..."
    code: /One Time Password\s*\(OTP\)\s*(\d{4,8})\b/i,
    validMs: 10 * 60_000,
  },
  // Instamart Brand Portal (partner.instamart.in, "Instamart for Business"): login ecommerce@, whose mail is forwarded
  // straight to erp.postfg@ (2026-12-01). The mail calls it the "Ads Portal".
  instamart: {
    key: 'instamart',
    label: 'Instamart Brand Portal',
    query: 'from:no-reply@swiggy.in subject:"Your Login OTP for Swiggy Instamart Ads Portal"',
    senders: ['no-reply@swiggy.in'],
    subject: /^\s*Your Login OTP for Swiggy Instamart Ads Portal\s*$/i,
    // "Your OTP for logging into the Swiggy Instamart Ads Portal is: 123456 Please enter this OTP ... expire after 10 mins."
    code: /Ads Portal is:\s*(\d{4,8})\b/i,
    validMs: 10 * 60_000,
  },
} as const satisfies Record<string, OtpPortal>;

export type OtpPortalKey = keyof typeof OTP_PORTALS;

export const isPortalKey = (k: string): k is OtpPortalKey => Object.prototype.hasOwnProperty.call(OTP_PORTALS, k);
