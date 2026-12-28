import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_STATE_KEY } from '../../src/constants';
import { checkFailures, type JobReaders, type JobReading } from '../../src/modules/failure-alerts/failure-alerts.service';
import { istTime } from '../../src/modules/failure-alerts/failure-message';
import { clearNoticeCache } from '../../src/modules/notices/notices.service';
import { loginAs } from '../helpers/auth';
import { closeDb, insert, resetDb, rows } from '../helpers/db';

/*
 * Failure alerts (2026-12-28): a job that fails AFTER times in a row = one bell notice + one email to the "POST FG
 * failures" mail list, one reminder a day, one message when it works again; an email Gmail refused is sent later.
 */

const mailbox = vi.hoisted(() => ({ down: false, sent: [] as { to: string[]; cc: string[]; subject: string; text: string }[] }));
vi.mock('../../src/modules/mail/mailer.service', async (orig) => ({
  ...(await orig<object>()),
  sendMail: vi.fn(async (m: { to: string[]; cc: string[]; subject: string; text: string }) => {
    if (mailbox.down) throw new Error('invalid_grant');
    mailbox.sent.push(m);
  }),
}));

const T0 = Date.parse('2026-12-22T22:26:00.000Z');
const at = (minutes: number): Date => new Date(T0 + minutes * 60_000);
const none = async (): Promise<JobReading | null> => null;
const readers = (over: Partial<JobReaders>): JobReaders => ({ 'flipkart-robot': none, 'myntra-robot': none, amazon: none, 'gmail-intake': none, ...over });
const run = (minutes: number, ok: boolean): JobReading => ({ runId: at(minutes).toISOString(), at: at(minutes).toISOString(), ok, error: ok ? null : "waiting for getByRole('textbox', { name: /Username or phone number/ })" });
const flipkart = (minutes: number, ok: boolean, now = minutes) => checkFailures(at(now), readers({ 'flipkart-robot': async () => run(minutes, ok) }));
const bells = async (): Promise<string[]> => (await rows<{ text: string }>('SELECT text FROM notices ORDER BY id')).map((n) => n.text);
const subjects = (): string[] => mailbox.sent.map((m) => m.subject);

const addToList = async (email: string, kind: string): Promise<void> => {
  const now = new Date();
  const by = (await rows<{ id: number }>('SELECT id FROM users ORDER BY id LIMIT 1'))[0]?.id ?? (await loginAs('developer')).userId;
  await insert('mail_recipients', { list_key: 'post-fg-failures', email, kind, paused: 0, created_by: by, created_at: now, updated_by: by, updated_at: now });
};

beforeEach(async () => {
  await resetDb();
  clearNoticeCache();
  mailbox.sent.length = 0;
  mailbox.down = false;
});
afterAll(closeDb);

describe('failure alerts', () => {
  it('one failure: nobody is told; the second: one bell + one email (To / CC); the same run is counted once', async () => {
    const dev = await loginAs('developer');
    await addToList(dev.email, 'to');
    await addToList('outside@example.com', 'cc');
    await flipkart(-120, true);
    await flipkart(0, false);
    await flipkart(0, false, 5);
    expect([await bells(), subjects()]).toEqual([[], []]);
    await flipkart(120, false);
    expect(await bells()).toHaveLength(1);
    expect(mailbox.sent).toHaveLength(1);
    expect(mailbox.sent[0]).toMatchObject({ to: [dev.email], cc: ['outside@example.com'] });
    expect(mailbox.sent[0].text).toContain('It cannot log in to Seller Hub');
    expect(mailbox.sent[0].text).toContain('Since: 23 Dec, 3:56 AM (2 failures in a row). Last worked: 23 Dec, 1:56 AM.');
  });

  it('still failing: one reminder a day, not one per run; works again: told once', async () => {
    await addToList('a@example.com', 'to');
    for (let m = 0; m <= 26 * 60; m += 120) await flipkart(m, false);
    expect(subjects().map((s) => s.replace('[DEV] ', ''))).toEqual(['POST FG alert: Flipkart robot is failing', 'POST FG alert: Flipkart robot is still failing']);
    await flipkart(28 * 60, true);
    await flipkart(30 * 60, true);
    expect(subjects()).toHaveLength(3);
    expect(subjects()[2]).toContain('Flipkart robot is working again');
  });

  it('Gmail down: the bell goes at once, the email after it works again', async () => {
    const dev = await loginAs('developer');
    await addToList(dev.email, 'to');
    mailbox.down = true;
    await flipkart(0, false);
    await flipkart(120, false);
    expect([(await bells()).length, mailbox.sent.length]).toEqual([1, 0]);
    mailbox.down = false;
    await flipkart(120, false, 125);
    expect(mailbox.sent).toHaveLength(0); // waits 30 min
    await flipkart(120, false, 151);
    expect([(await bells()).length, mailbox.sent.length]).toEqual([1, 1]);
  });

  it('nobody on the list: kept; the first person added hears it; fixed before that = nothing to say', async () => {
    await flipkart(0, false);
    await flipkart(120, false);
    await addToList('a@example.com', 'to');
    await flipkart(120, false, 125);
    expect(mailbox.sent).toHaveLength(1);
    await resetDb();
    mailbox.sent.length = 0;
    await flipkart(0, false);
    await flipkart(120, false);
    await flipkart(240, true);
    await addToList('a@example.com', 'to');
    await flipkart(240, true, 245);
    expect(mailbox.sent).toHaveLength(0);
  });

  it('a job that cannot be read does not stop the others; the real readers read the stored runs', async () => {
    await addToList('a@example.com', 'to');
    const broken = async (): Promise<never> => { throw new Error('no table'); };
    await checkFailures(at(0), readers({ 'flipkart-robot': broken, 'myntra-robot': async () => run(0, false) }));
    expect(subjects()).toHaveLength(1);
    expect(subjects()[0]).toContain('Myntra STR robot is failing'); // told at its first failure: nothing runs it again
    await insert('app_state', { state_key: APP_STATE_KEY.FLIPKART_ROBOT, value: JSON.stringify({ startedAt: at(0).toISOString(), finishedAt: at(1).toISOString(), ok: false, error: 'locator.fill: Timeout' }), updated_at: new Date() });
    await insert('channel_api_sync', { connector: 'amazon_spapi', last_run_at: at(0), failures: 3, last_error: 'HTTP 403' });
    const states = await checkFailures(at(5));
    expect(states['flipkart-robot']).toMatchObject({ failures: 1, toldAt: null });
    expect(states.amazon).toMatchObject({ failures: 3 });
    expect(subjects().some((s) => s.includes('Amazon pull is failing'))).toBe(true);
  });

  it('times are IST', () => expect(istTime('2026-12-22T18:30:00.000Z')).toBe('23 Dec, 12:00 AM'));
});
