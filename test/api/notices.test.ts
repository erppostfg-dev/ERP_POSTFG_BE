import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppDataSource } from '../../src/config/data-source';
import { forgetSessions } from '../../src/modules/auth/session.service';
import { clearNoticeCache, emailUrgentNotices } from '../../src/modules/notices/notices.service';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { covers } from '../helpers/routes';

/*
 * Notices (2026-11-10): one-way notes in the bell, kept 2 days. Everyone sends to ONE person; admin / developer also to
 * everyone (ONE row); reply goes to the sender only (not to an "everyone" notice); seen = one row per person; the
 * admin switch; 20 a day; notices older than 2 days are never shown and are deleted.
 */
covers(['GET /notices', 'POST /notices', 'POST /notices/seen', 'GET /notices/people', 'GET /notices/settings', 'PUT /notices/settings',
  'GET /notices/groups', 'GET /notices/:id/reads', 'DELETE /notices/:id']);

type Sent = { to: string | string[]; bcc?: string[]; subject: string; text: string };
const mail = vi.hoisted(() => ({ sent: [] as Sent[] }));
vi.mock('../../src/modules/mail/mailer.service', async (orig) => ({
  ...(await orig<object>()),
  sendMail: vi.fn(async (m: Sent) => {
    mail.sent.push(m);
  }),
}));
const DAY = 24 * 3600_000;
/** A notice row as the tests insert it (expires_at is required since v2). */
const row = (r: Record<string, unknown>) => ({ expires_at: new Date(Date.now() + 2 * DAY), ...r });

const V = '/api/v1/notices';
let admin: TestLogin;
let a: TestLogin;
let b: TestLogin;

const bell = async (who: TestLogin) => (await api().get(V).set('Cookie', who.cookie).expect(200)).body.data as {
  enabled: boolean; canSendEveryone: boolean; unread: number;
  items: { id: string; text: string; sent: boolean; canReply: boolean; read: boolean; to: unknown; from: { id: number }; replyQuote: string | null; link: string | null }[];
};
const post = (who: TestLogin, body: Record<string, unknown>) => api().post(V).set('Cookie', who.cookie).send(body);

beforeEach(async () => {
  await resetDb();
  clearNoticeCache();
  admin = await loginAs('admin');
  a = await loginAs('viewer');
  b = await loginAs('viewer');
});
afterAll(closeDb);

describe('notices', () => {
  it('needs a login', async () => {
    await api().get(V).expect(401);
    await api().post(V).send({ to: 1, text: 'x' }).expect(401);
  });

  it('one person to one person: shows in their bell (unread), in my Sent, not in a third person\'s', async () => {
    const res = await post(a, { to: b.userId, text: '  Please check PO 123  ', link: '/operations/po-review?tab=processed' }).expect(201);
    expect(res.body.data.items[0]).toMatchObject({ text: 'Please check PO 123', sent: true, read: true, canReply: false });
    const mine = await bell(b);
    expect(mine.unread).toBe(1);
    expect(mine.items[0]).toMatchObject({ text: 'Please check PO 123', sent: false, read: false, canReply: true, link: '/operations/po-review?tab=processed' });
    expect(mine.items[0].from.id).toBe(a.userId);
    expect((await bell(admin)).items).toHaveLength(0);
  });

  it('everyone: admin / developer only, ONE row, every other person sees it, nobody can reply', async () => {
    await post(a, { to: 'everyone', text: 'hi all' }).expect(403);
    const dev = await loginAs('developer');
    await post(dev, { to: 'everyone', text: 'deploy at 6 pm' }).expect(201);
    expect(await count('notices')).toBe(1);
    for (const who of [a, b, admin]) {
      const mine = await bell(who);
      expect(mine.unread).toBe(1);
      expect(mine.items[0]).toMatchObject({ text: 'deploy at 6 pm', to: 'everyone', canReply: false });
    }
    expect((await bell(admin)).canSendEveryone).toBe(true);
    expect((await bell(a)).canSendEveryone).toBe(false);
    const id = (await bell(a)).items[0].id;
    await post(a, { replyToId: id, text: 'ok' }).expect(400);
  });

  it('reply goes to the sender only and quotes the start of the notice', async () => {
    await post(a, { to: b.userId, text: 'Can you verify the Blinkit POs today?' }).expect(201);
    const id = (await bell(b)).items[0].id;
    await post(b, { replyToId: id, text: 'done', to: admin.userId }).expect(201);
    const back = (await bell(a)).items.find((i) => !i.sent)!;
    expect(back).toMatchObject({ text: 'done', replyQuote: 'Can you verify the Blinkit POs today?', canReply: true });
    expect((await bell(admin)).items).toHaveLength(0);
    // my own notice: no reply
    await post(a, { replyToId: id, text: 'again' }).expect(400);
  });

  it('seen: opening the bell reads everything so far (one row per person); a newer one is unread again', async () => {
    await post(a, { to: b.userId, text: 'one' }).expect(201);
    await post(a, { to: b.userId, text: 'two' }).expect(201);
    expect((await bell(b)).unread).toBe(2);
    const after = (await api().post(`${V}/seen`).set('Cookie', b.cookie).send({}).expect(200)).body.data;
    expect(after.unread).toBe(0);
    await api().post(`${V}/seen`).set('Cookie', b.cookie).send({}).expect(200);
    expect(await count('notice_seen')).toBe(1);
    await post(a, { to: b.userId, text: 'three' }).expect(201);
    expect((await bell(b)).unread).toBe(1);
  });

  it('checks the fields together with the rules', async () => {
    await post(a, { to: b.userId, text: '   ' }).expect(400);
    await post(a, { to: b.userId, text: 'x'.repeat(501) }).expect(400);
    await post(a, { to: a.userId, text: 'me' }).expect(400);
    await post(a, { to: 999999, text: 'nobody' }).expect(400);
    const off = await loginAs('viewer', { status: 'inactive' });
    await post(a, { to: off.userId, text: 'gone' }).expect(400);
    await post(a, { to: b.userId, text: 'x', link: 'https://evil.example' }).expect(400);
    await post(a, { to: b.userId, text: 'x', link: '//evil.example' }).expect(400);
    await post(a, { replyToId: 'abc', text: 'x' }).expect(400);
    expect(await count('notices')).toBe(0);
  });

  it('at most 20 in 24 hours per person (429)', async () => {
    for (let i = 0; i < 20; i += 1) await insert('notices', row({ from_user_id: a.userId, to_user_id: b.userId, text: `n${i}` }));
    const res = await post(a, { to: b.userId, text: 'one more' }).expect(429);
    expect(res.body.error.code).toBe('NOTICE_DAILY_LIMIT');
    await post(b, { to: a.userId, text: 'b is fine' }).expect(201);
  });

  it('past its days: never shown, deleted on the next send', async () => {
    await insert('notices', row({ from_user_id: a.userId, to_user_id: b.userId, text: 'old', created_at: new Date(Date.now() - 49 * 3600_000), expires_at: new Date(Date.now() - 3600_000) }));
    expect((await bell(b)).items).toHaveLength(0);
    await post(a, { to: b.userId, text: 'new' }).expect(201);
    expect((await rows<{ text: string }>('SELECT text FROM notices')).map((r) => r.text)).toEqual(['new']);
  });

  it('people: active people, not me', async () => {
    const people = (await api().get(`${V}/people`).set('Cookie', a.cookie).expect(200)).body.data as { id: number }[];
    expect(people.map((p) => p.id)).toEqual(expect.arrayContaining([b.userId, admin.userId]));
    expect(people.map((p) => p.id)).not.toContain(a.userId);
    // names only (2026-12-09): no emails, the roles under the name
    expect(JSON.stringify(people)).not.toContain('@mcaffeine.com');
    expect(people.find((p) => p.id === admin.userId)).toMatchObject({ sub: 'Admin' });
  });

  it('admin switch: admin / developer only; OFF = no sends (409) and an empty bell; ON again shows them', async () => {
    await post(a, { to: b.userId, text: 'before' }).expect(201);
    await api().get(`${V}/settings`).set('Cookie', a.cookie).expect(403);
    await api().put(`${V}/settings`).set('Cookie', a.cookie).send({ enabled: false }).expect(403);
    await api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ enabled: 'no' }).expect(400);
    expect((await api().get(`${V}/settings`).set('Cookie', admin.cookie).expect(200)).body.data).toEqual({ enabled: true });
    await api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ enabled: false }).expect(200);
    const res = await post(a, { to: b.userId, text: 'blocked' }).expect(409);
    expect(res.body.error.code).toBe('NOTICES_OFF');
    expect(await bell(b)).toMatchObject({ enabled: false, unread: 0, items: [] });
    await api().put(`${V}/settings`).set('Cookie', admin.cookie).send({ enabled: true }).expect(200);
    expect((await bell(b)).items.map((i) => i.text)).toEqual(['before']);
  });
});

/*
 * Notices v2 (2026-12-09, user): roles + PO Overview teams (admin / developer), several at once, ONE notice per person
 * even in two picked groups; @mentions by anyone; names only; seen by; take back in 5 minutes; 1 / 2 / 7 days;
 * important + urgent email (15 min, only who has not seen it, BCC, 20 a day for the app).
 */
describe('notices v2: groups, mentions, seen by, take back, days, urgent email', () => {
  const setTeam = async (who: TestLogin, team: string) => {
    await AppDataSource.query('UPDATE users SET po_team = ? WHERE id = ?', [team, who.userId]);
    forgetSessions();
  };
  const reads = (who: TestLogin, id: string) => api().get(`${V}/${id}/reads`).set('Cookie', who.cookie);
  const seen = (who: TestLogin) => api().post(`${V}/seen`).set('Cookie', who.cookie).send({}).expect(200);

  it('roles + teams: admin / developer only; ONE row; a person in two picked groups gets it once; others not', async () => {
    const om = await loginAs('operations-manager');
    await setTeam(om, 'copt');
    const copt = await loginAs('viewer');
    await setTeam(copt, 'copt');
    await post(a, { toRoles: ['operations-manager'], text: 'x' }).expect(403);
    await post(a, { toTeams: ['copt'], text: 'x' }).expect(403);
    await post(admin, { toRoles: ['no-such-role'], text: 'x' }).expect(400);
    await post(admin, { toTeams: ['kitchen'], text: 'x' }).expect(400);
    await post(admin, { text: 'to nobody' }).expect(400);
    const res = await post(admin, { toRoles: ['operations-manager'], toTeams: ['copt', 'warehouse'], text: 'Stock count at 4 pm' }).expect(201);
    expect(res.body.data.items[0]).toMatchObject({ sent: true, toLabel: 'Operations Manager, COPT team, Warehouse team', to: null });
    expect(await count('notices')).toBe(1);
    for (const who of [om, copt]) {
      const mine = await bell(who);
      expect(mine.unread).toBe(1);
      expect(mine.items).toHaveLength(1);
    }
    expect((await bell(a)).items).toHaveLength(0);
    // a reply to a group notice goes to its sender only
    const id = (await bell(om)).items[0].id;
    await post(om, { replyToId: id, text: 'on it' }).expect(201);
    expect((await bell(admin)).items.filter((i) => !i.sent).map((i) => i.text)).toEqual(['on it']);
    expect((await bell(copt)).items.map((i) => i.text)).toEqual(['Stock count at 4 pm']);
  });

  it('groups list: admin / developer only, roles + the 5 teams with active people counts', async () => {
    await setTeam(b, 'warehouse');
    await api().get(`${V}/groups`).set('Cookie', a.cookie).expect(403);
    const g = (await api().get(`${V}/groups`).set('Cookie', admin.cookie).expect(200)).body.data as { roles: { key: string; people: number }[]; teams: { key: string; label: string; people: number }[] };
    expect(g.roles.find((r) => r.key === 'viewer')?.people).toBe(2);
    expect(g.teams.map((t) => t.key)).toEqual(['planning', 'copt', 'warehouse', 'logistics', 'accounts']);
    expect(g.teams.find((t) => t.key === 'warehouse')?.people).toBe(1);
  });

  it('@mentions: anyone; the mentioned person gets it with "mentioned you"; names only, no emails anywhere', async () => {
    const c = await loginAs('viewer');
    await post(a, { toUsers: [b.userId], mentions: [c.userId], text: 'Please check this @Test viewer' }).expect(201);
    const forC = (await bell(c)).items[0] as unknown as { mentionedMe: boolean; mentions: { id: number; name: string }[] };
    expect(forC).toMatchObject({ mentionedMe: true });
    expect(forC.mentions.map((m) => m.id)).toEqual([c.userId]);
    expect((await bell(b)).items[0]).toMatchObject({ mentionedMe: false });
    expect(JSON.stringify(await bell(b))).not.toContain('@mcaffeine.com');
    await post(a, { toUsers: [a.userId], text: 'me' }).expect(400);
    await post(a, { toUsers: Array.from({ length: 51 }, (_, i) => i + 1), text: 'too many' }).expect(400);
  });

  it('seen by: sender (or admin / developer) only; who opened it and who not yet', async () => {
    const c = await loginAs('viewer');
    await post(a, { toUsers: [b.userId, c.userId], text: 'read me' }).expect(201);
    const id = (await bell(b)).items[0].id;
    await seen(b);
    const r = (await reads(a, id).expect(200)).body.data as { total: number; seen: { id: number; name: string }[]; notSeen: { id: number }[] };
    expect(r.total).toBe(2);
    expect(r.seen.map((p) => p.id)).toEqual([b.userId]);
    expect(r.notSeen.map((p) => p.id)).toEqual([c.userId]);
    expect(JSON.stringify(r)).not.toContain('@mcaffeine.com');
    await reads(b, id).expect(403);
    await reads(admin, id).expect(200);
    await reads(a, '999999').expect(404);
  });

  it('take back: sender only, first 5 minutes; gone for everyone', async () => {
    await post(a, { to: b.userId, text: 'oops' }).expect(201);
    const id = (await bell(b)).items[0].id;
    expect((await bell(a)).items[0]).toMatchObject({ text: 'oops' });
    await api().delete(`${V}/${id}`).set('Cookie', b.cookie).expect(403);
    await api().delete(`${V}/${id}`).set('Cookie', a.cookie).expect(200);
    expect((await bell(b)).items).toHaveLength(0);
    await post(a, { to: b.userId, text: 'late' }).expect(201);
    await AppDataSource.query('UPDATE notices SET created_at = ? WHERE text = ?', [new Date(Date.now() - 6 * 60_000), 'late']);
    clearNoticeCache();
    const late = (await bell(a)).items[0] as unknown as { id: string; takeBackUntil: string | null };
    expect(late.takeBackUntil).toBeNull();
    expect((await api().delete(`${V}/${late.id}`).set('Cookie', a.cookie).expect(409)).body.error.code).toBe('NOTICE_TAKE_BACK_LATE');
  });

  it('days: 1 / 2 / 7 (default 2); anything else 400', async () => {
    await post(a, { to: b.userId, text: 'week', keepDays: 7 }).expect(201);
    await post(a, { to: b.userId, text: 'bad', keepDays: 3 }).expect(400);
    const [w] = await rows<{ created_at: Date; expires_at: Date }>('SELECT created_at, expires_at FROM notices');
    expect(Math.round((new Date(w.expires_at).getTime() - new Date(w.created_at).getTime()) / DAY)).toBe(7);
  });

  it('important + email: email admin / developer only and only when important; emailed after 15 min to who has not seen it, once', async () => {
    mail.sent.length = 0;
    const c = await loginAs('viewer');
    await post(a, { to: b.userId, text: 'x', important: true, email: true }).expect(403);
    await post(admin, { to: b.userId, text: 'x', email: true }).expect(400);
    await post(admin, { toRoles: ['viewer'], text: 'Server down at 6', important: true, email: true }).expect(201);
    expect((await bell(b)).items[0]).toMatchObject({ important: true, email: true, emailedAt: null });
    await seen(b);
    expect(await emailUrgentNotices()).toBe(0); // not 15 minutes yet
    await AppDataSource.query('UPDATE notices SET created_at = ?', [new Date(Date.now() - 16 * 60_000)]);
    expect(await emailUrgentNotices()).toBe(1);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].bcc).toEqual(expect.arrayContaining([a.email, c.email]));
    expect(mail.sent[0].bcc).not.toContain(b.email);
    expect(await emailUrgentNotices()).toBe(0);
    expect(mail.sent).toHaveLength(1);
  });

  it('email limit: past 20 emailed notices a day the notice goes in the app only', async () => {
    for (let i = 0; i < 20; i += 1) await insert('notices', row({ from_user_id: admin.userId, to_user_id: b.userId, text: `u${i}`, important: 1, email_wanted: 1, emailed_at: new Date() }));
    const dev = await loginAs('developer');
    const res = await post(dev, { to: b.userId, text: 'urgent', important: true, email: true }).expect(201);
    expect(res.body.data.emailLimitReached).toBe(true);
    const [n] = await rows<{ email_wanted: number; important: number }>("SELECT email_wanted, important FROM notices WHERE text = 'urgent'");
    expect(n).toMatchObject({ email_wanted: 0, important: 1 });
  });
});
