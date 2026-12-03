import { gmail_v1 } from 'googleapis';
import { describe, expect, it } from 'vitest';
import { OTP_PORTALS } from '../../../constants';
import { checkOtpMail, OtpCandidate, pickPortalOtp, portalOtpQuery, portalSender, waitForPortalOtp } from '../otp-mail';

// Moved from the lab ERP_OTP_LAB (2026-12-03). The robot types a code only when exactly one came after its click.

// Headers and bodies copied from real mails of 2026-11-18/19 (codes made up).
const zeptoMail = (code: string, at: number, extra: Record<string, string> = {}): OtpCandidate => ({
  receivedAtMs: at,
  headers: {
    from: 'mailer via SupplyPo <supplyPO@mcaffeine.com>',
    to: 'ankit.maytre@mcaffeine.com',
    subject: 'Email Otp',
    'x-original-sender': 'mailer@zeptonow.com',
    'x-original-from': 'mailer@zeptonow.com',
    'reply-to': 'mailer@zeptonow.com',
    'list-id': '<supplyPO.mcaffeine.com>',
    ...extra,
  },
  body: `Hi,\n\nYour otp code is ${code}.\n\nEnter this code in our website to login. This code will be valid for 5 minutes`,
});

const purplleMail = (code: string, at: number, extra: Record<string, string> = {}): OtpCandidate => ({
  receivedAtMs: at,
  headers: {
    from: `"'Vendor Portal' via SupplyPo" <supplyPO@mcaffeine.com>`,
    to: 'ankit.maytre@mcaffeine.com',
    subject: 'Your OTP for Vendor Portal Login',
    'x-original-sender': 'ankit.maytre@mcaffeine.com',
    'x-original-from': 'Vendor Portal <proiqpurplle@cresolv.com>',
    'reply-to': 'Vendor Portal <proiqpurplle@cresolv.com>',
    'list-id': '<supplyPO.mcaffeine.com>',
    ...extra,
  },
  body: `Your OTP is ${code}. It will expire in 5 minutes.`,
});

const nykaaMail = (code: string, at: number, extra: Record<string, string> = {}): OtpCandidate => ({
  receivedAtMs: at,
  headers: {
    from: `"'Nykaa' via SupplyPo" <supplyPO@mcaffeine.com>`,
    to: 'reshma.sawant@mcaffeine.com',
    subject: 'Verification Code to Login into your Nykaa account',
    'x-original-sender': 'noreply@nykaa.com',
    'x-original-from': 'Nykaa <noreply@nykaa.com>',
    'reply-to': 'Nykaa <noreply@nykaa.com>',
    'list-id': '<supplyPO.mcaffeine.com>',
    ...extra,
  },
  body: `Hello Nykaa user,\n     Please find below the 6-digit verification code required to login into your Nykaa Seller Portal account.\n     Verification Code - ${code}\n     If you didn't make this request, please ignore this email and report it to our customer support team.\n      Regards,\n     Team Nykaa`,
});

// forwarded straight to erp.postfg@ by ankit.maytre@'s Gmail filter (not through the group)
const blinkitMail = (code: string, at: number, extra: Record<string, string> = {}): OtpCandidate => ({
  receivedAtMs: at,
  headers: {
    from: 'Partners Biz <noreply@partnersbiz.com>',
    to: 'ankit.maytre@mcaffeine.com',
    subject: 'Your OTP for PartnersBiz login',
    'reply-to': 'Partners Biz <noreply@partnersbiz.com>',
    ...extra,
  },
  body: `Your One Time Password (OTP)\n\n${code} \n\nThis OTP is valid for 10 minutes. We hope you enjoy PartnersBiz experience with added security.\nTeam PartnersBiz\n\nwww.partnersbiz.com\n\n** this is an auto generated email, please do not reply to this email`,
});

const instamartMail = (code: string, at: number): OtpCandidate => ({
  receivedAtMs: at,
  headers: { from: 'no-reply@swiggy.in', to: 'ecommerce@mcaffeine.com', subject: 'Your Login OTP for Swiggy Instamart Ads Portal' },
  body: `Hello User, As a valued user of Swiggy Instamart Ads Portal, we are committed to ensuring the security of your account. Your OTP for logging into the Swiggy Instamart Ads Portal is: ${code} Please enter this OTP on the login page when prompted. This OTP is valid for a single use and will expire after 10 mins.`,
});

const T0 = Date.UTC(2026, 10, 19, 8, 0, 0);
const { zepto, purplle, nykaa, blinkit, instamart } = OTP_PORTALS;

describe('instamart', () => {
  it('reads the code after "Ads Portal is:" for the ecommerce@ login', () => {
    expect(checkOtpMail(instamartMail('482913', T0), instamart, 'ecommerce@mcaffeine.com')).toEqual({ ok: true, code: '482913' });
  });
  it('refuses other portals', () => {
    expect(checkOtpMail(instamartMail('482913', T0), blinkit)).toEqual({ ok: false, reason: 'sender' });
    expect(checkOtpMail(blinkitMail('904512', T0), instamart)).toEqual({ ok: false, reason: 'sender' });
  });
});

describe('blinkit', () => {
  it('reads the code under "One Time Password (OTP)" from a directly forwarded mail', () => {
    expect(checkOtpMail(blinkitMail('904512', T0), blinkit, 'ankit.maytre@mcaffeine.com')).toEqual({ ok: true, code: '904512' });
  });
  it('refuses other portals and a code past its 10 minutes', () => {
    expect(checkOtpMail(blinkitMail('904512', T0), zepto)).toEqual({ ok: false, reason: 'sender' });
    expect(checkOtpMail(zeptoMail('1234', T0), blinkit)).toEqual({ ok: false, reason: 'sender' });
    expect(pickPortalOtp([blinkitMail('904512', T0)], blinkit, T0 - 60_000, T0 + 9 * 60_000)).toEqual({ code: '904512', receivedAtMs: T0 });
    expect(pickPortalOtp([blinkitMail('904512', T0)], blinkit, T0 - 60_000, T0 + 11 * 60_000)).toBeNull();
  });
});

describe('nykaa', () => {
  it('reads the code after "Verification Code -", not the "6-digit" wording', () => {
    expect(checkOtpMail(nykaaMail('051234', T0), nykaa)).toEqual({ ok: true, code: '051234' });
  });
  it('checks the login (Reshma) and refuses other portals', () => {
    expect(checkOtpMail(nykaaMail('051234', T0), nykaa, 'reshma.sawant@mcaffeine.com').ok).toBe(true);
    expect(checkOtpMail(nykaaMail('051234', T0), zepto)).toEqual({ ok: false, reason: 'sender' });
    expect(checkOtpMail(zeptoMail('1234', T0), nykaa)).toEqual({ ok: false, reason: 'sender' });
  });
});

describe('portalSender', () => {
  it('takes the portal address, not the group (From) or the recipient (Purplle X-Original-Sender)', () => {
    expect(portalSender(zeptoMail('1234', T0).headers)).toBe('mailer@zeptonow.com');
    expect(portalSender(purplleMail('123456', T0).headers)).toBe('proiqpurplle@cresolv.com');
  });
  it('falls back to Reply-To, then From', () => {
    expect(portalSender({ 'reply-to': 'X <a@b.com>', from: 'c@d.com' })).toBe('a@b.com');
    expect(portalSender({ from: 'C <C@D.com>' })).toBe('c@d.com');
  });
});

describe('checkOtpMail', () => {
  it('reads the Zepto code (4 digits)', () => {
    expect(checkOtpMail(zeptoMail('4821', T0), zepto)).toEqual({ ok: true, code: '4821' });
  });
  it('reads the Purplle code (6 digits)', () => {
    expect(checkOtpMail(purplleMail('093517', T0), purplle)).toEqual({ ok: true, code: '093517' });
  });
  it('keeps leading zeros', () => {
    expect(checkOtpMail(zeptoMail('0042', T0), zepto)).toEqual({ ok: true, code: '0042' });
  });
  it('reads a code from an HTML-turned-text body with extra spacing', () => {
    const m = zeptoMail('7777', T0);
    m.body = 'Hi,\n\nYour OTP code is   7777 .\nEnter this code';
    expect(checkOtpMail(m, zepto)).toEqual({ ok: true, code: '7777' });
  });
  it("refuses the other portal's mail", () => {
    expect(checkOtpMail(purplleMail('123456', T0), zepto)).toEqual({ ok: false, reason: 'sender' });
    expect(checkOtpMail(zeptoMail('1234', T0), purplle)).toEqual({ ok: false, reason: 'sender' });
  });
  it('refuses a look-alike sent to the group by someone else', () => {
    const fake = zeptoMail('1234', T0, { 'x-original-from': 'someone@gmail.com', 'reply-to': 'someone@gmail.com', 'x-original-sender': 'someone@gmail.com' });
    expect(checkOtpMail(fake, zepto)).toEqual({ ok: false, reason: 'sender' });
  });
  it('refuses a reply or forward (subject changed)', () => {
    expect(checkOtpMail(zeptoMail('1234', T0, { subject: 'Re: Email Otp' }), zepto)).toEqual({ ok: false, reason: 'subject' });
    expect(checkOtpMail(purplleMail('123456', T0, { subject: 'Fwd: Your OTP for Vendor Portal Login' }), purplle)).toEqual({ ok: false, reason: 'subject' });
  });
  it('checks the recipient when asked', () => {
    expect(checkOtpMail(zeptoMail('1234', T0), zepto, 'ANKIT.maytre@mcaffeine.com').ok).toBe(true);
    expect(checkOtpMail(zeptoMail('1234', T0), zepto, 'other@mcaffeine.com')).toEqual({ ok: false, reason: 'recipient' });
  });
  it('says no-code when the wording changed', () => {
    const m = purplleMail('123456', T0);
    m.body = 'Use 123456 to log in.';
    expect(checkOtpMail(m, purplle)).toEqual({ ok: false, reason: 'no-code' });
  });
});

describe('pickPortalOtp', () => {
  const sentAfter = T0;
  it('one valid code after the click: that code', () => {
    expect(pickPortalOtp([zeptoMail('1111', T0 + 10_000)], zepto, sentAfter, T0 + 60_000)).toEqual({ code: '1111', receivedAtMs: T0 + 10_000 });
  });
  it('two different codes in the window (a person logging in at the same moment): conflict, none typed', () => {
    const mails = [zeptoMail('1111', T0 + 10_000), zeptoMail('3333', T0 + 40_000)];
    expect(pickPortalOtp(mails, zepto, sentAfter, T0 + 60_000)).toEqual({ conflict: 2 });
  });
  it('the same code twice (a mail seen twice) is one code', () => {
    expect(pickPortalOtp([zeptoMail('1111', T0 + 10_000), zeptoMail('1111', T0 + 11_000)], zepto, sentAfter, T0 + 60_000)).toEqual({ code: '1111', receivedAtMs: T0 + 11_000 });
  });
  it('ignores mails from before the click (beyond 2 s), so a code a person asked for just before is not taken', () => {
    expect(pickPortalOtp([zeptoMail('1111', T0 - 10_000)], zepto, sentAfter, T0 + 5_000)).toBeNull();
    expect(pickPortalOtp([zeptoMail('1111', T0 - 1_000)], zepto, sentAfter, T0 + 5_000)).toEqual({ code: '1111', receivedAtMs: T0 - 1_000 });
  });
  it('ignores expired codes (older than 5 minutes)', () => {
    expect(pickPortalOtp([purplleMail('123456', T0 + 1_000)], purplle, sentAfter, T0 + 6 * 60_000)).toBeNull();
  });
  it('a bad mail (reply) does not count', () => {
    const mails = [zeptoMail('1111', T0 + 10_000), zeptoMail('9999', T0 + 20_000, { subject: 'Re: Email Otp' })];
    expect(pickPortalOtp(mails, zepto, sentAfter, T0 + 30_000)).toEqual({ code: '1111', receivedAtMs: T0 + 10_000 });
  });
  it('only the given login when two people share the group', () => {
    const mails = [zeptoMail('1111', T0 + 10_000), zeptoMail('2222', T0 + 20_000, { to: 'other@mcaffeine.com' })];
    expect(pickPortalOtp(mails, zepto, sentAfter, T0 + 30_000, 'ankit.maytre@mcaffeine.com')).toEqual({ code: '1111', receivedAtMs: T0 + 10_000 });
  });
});

describe('portalOtpQuery', () => {
  it('searches the group, the subject, and from a minute before the request', () => {
    expect(portalOtpQuery(zepto, T0)).toBe(`list:supplyPO.mcaffeine.com subject:"Email Otp" after:${T0 / 1000 - 60}`);
  });
});

// A fake Gmail: `rounds[i]` is what the i-th search returns.
const fakeGmail = (rounds: OtpCandidate[][]): { gmail: gmail_v1.Gmail; queries: string[] } => {
  const queries: string[] = [];
  let round = -1;
  const byId = new Map<string, OtpCandidate>();
  const enc = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
  const gmail = {
    users: {
      messages: {
        list: async ({ q }: { q: string }) => {
          queries.push(q);
          round = Math.min(round + 1, rounds.length - 1);
          const ids = rounds[round].map((m, i) => { const id = `r${round}m${i}`; byId.set(id, m); return { id }; });
          return { data: { messages: ids } };
        },
        get: async ({ id }: { id: string }) => {
          const m = byId.get(id)!;
          return { data: { internalDate: String(m.receivedAtMs), payload: { mimeType: 'multipart/alternative', headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })), parts: [{ mimeType: 'text/html', body: { data: enc(`<div>${m.body.replace(/\n/g, '<br>')}</div>`) } }] } } };
        },
      },
    },
  } as unknown as gmail_v1.Gmail;
  return { gmail, queries };
};

describe('waitForPortalOtp', () => {
  it('polls until the code arrives, reading the HTML body', async () => {
    let clock = T0;
    const { gmail, queries } = fakeGmail([[], [purplleMail('123456', T0 - 120_000)], [purplleMail('654321', T0 + 12_000)]]);
    const code = await waitForPortalOtp(gmail, 'purplle', { sentAfterMs: T0, now: () => clock, sleep: async (ms) => { clock += ms; } });
    expect(code).toBe('654321');
    expect(queries).toHaveLength(3);
  });
  it('gives up after the timeout', async () => {
    let clock = T0;
    const { gmail } = fakeGmail([[]]);
    await expect(waitForPortalOtp(gmail, 'zepto', { sentAfterMs: T0, timeoutMs: 20_000, now: () => clock, sleep: async (ms) => { clock += ms; } }))
      .rejects.toThrow('no Zepto vendor portal code mail within 20 s');
  });
  it('two codes after the click: throws, types none', async () => {
    let clock = T0;
    const { gmail } = fakeGmail([[zeptoMail('1111', T0 + 5_000), zeptoMail('2222', T0 + 6_000)]]);
    await expect(waitForPortalOtp(gmail, 'zepto', { sentAfterMs: T0, now: () => clock, sleep: async (ms) => { clock += ms; } }))
      .rejects.toThrow(/2 Zepto vendor portal code mails came at once/);
  });
});
