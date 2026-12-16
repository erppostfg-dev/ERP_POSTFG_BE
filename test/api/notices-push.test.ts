import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearNoticeCache, sendSystemNotices } from '../../src/modules/notices/notices.service';
import { pushesSettled } from '../../src/modules/notices/push.service';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { covers } from '../helpers/routes';

/*
 * Web Push (2026-12-16, backlog C14 option 2): pop-ups with POST FG closed. A browser turns it on (one row per browser,
 * the same browser again = the same row, moved to whoever signed in); a notice goes to every browser of every person it
 * is for (not the sender), with its title / text / link; gone browsers (404 / 410) are removed, other failures counted;
 * rows made with other server keys are never used; no VAPID keys = switched off (409), the notice itself still works.
 * The push service is a recorder (web-push mocked): nothing leaves the machine.
 */
covers(['GET /notices/push', 'POST /notices/push', 'DELETE /notices/push', 'POST /notices/push/test']);

type Sent = { endpoint: string; payload: Record<string, unknown>; urgency: string };
const push = vi.hoisted(() => ({ sent: [] as Sent[] }));
vi.mock('web-push', async (orig) => {
  const real = (await orig<{ default: Record<string, unknown> }>()).default;
  return {
    default: {
      ...real,
      sendNotification: vi.fn(async (sub: { endpoint: string }, body: string, opts: { urgency: string }) => {
        if (sub.endpoint.includes('gone')) throw Object.assign(new Error('Received unexpected response code'), { statusCode: 410 });
        if (sub.endpoint.includes('refused')) throw Object.assign(new Error('Received unexpected response code'), { statusCode: 403 });
        if (sub.endpoint.includes('down')) throw Object.assign(new Error('Received unexpected response code'), { statusCode: 503 });
        if (sub.endpoint.includes('net')) throw new Error('socket hang up');
        push.sent.push({ endpoint: sub.endpoint, payload: JSON.parse(body) as Record<string, unknown>, urgency: opts.urgency });
        return { statusCode: 201 };
      }),
    },
  };
});

const V = '/api/v1/notices';
const P = `${V}/push`;
const sub = (name: string) => ({ endpoint: `https://push.example.test/${name}`, keys: { p256dh: `p-${name}`, auth: `a-${name}` } });
let keys: { publicKey: string; privateKey: string };
let admin: TestLogin;
let a: TestLogin;
let b: TestLogin;

const on = (who: TestLogin, name: string) => api().post(P).set('Cookie', who.cookie).send(sub(name));
const notice = (who: TestLogin, body: Record<string, unknown>) => api().post(V).set('Cookie', who.cookie).send(body);
const sentTo = () => push.sent.map((s) => s.endpoint.split('/').pop()).sort();

beforeAll(async () => {
  const real = await vi.importActual<{ default: { generateVAPIDKeys: () => { publicKey: string; privateKey: string } } }>('web-push');
  keys = real.default.generateVAPIDKeys();
});
beforeEach(async () => {
  await resetDb();
  clearNoticeCache();
  push.sent = [];
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  admin = await loginAs('admin');
  a = await loginAs('viewer');
  b = await loginAs('viewer');
});
afterAll(async () => {
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  await closeDb();
});

describe('web push: turning it on / off', () => {
  it('needs a login', async () => {
    await api().get(P).expect(401);
    await api().post(P).send(sub('x')).expect(401);
    await api().delete(P).send({ endpoint: sub('x').endpoint }).expect(401);
    await api().post(`${P}/test`).expect(401);
  });

  it('no VAPID keys = off: config says so, turning on is refused, a notice still saves', async () => {
    delete process.env.VAPID_PUBLIC_KEY;
    expect((await api().get(P).set('Cookie', a.cookie).expect(200)).body.data).toEqual({ enabled: false, publicKey: null, mine: 0 });
    expect((await on(a, 'x').expect(409)).body.error.code).toBe('PUSH_OFF');
    await api().post(`${P}/test`).set('Cookie', a.cookie).expect(409);
    await notice(a, { to: b.userId, text: 'still works' }).expect(201);
    await pushesSettled();
    expect(push.sent).toHaveLength(0);
  });

  it('checks the subscription fields', async () => {
    const bad = async (body: Record<string, unknown>, field: string) =>
      expect((await api().post(P).set('Cookie', a.cookie).send(body).expect(400)).body.error.details[0].field).toBe(field);
    await bad({}, 'endpoint');
    await bad({ ...sub('x'), endpoint: 'http://push.example.test/x' }, 'endpoint');
    await bad({ endpoint: sub('x').endpoint, keys: { auth: 'a' } }, 'keys.p256dh');
    await bad({ endpoint: sub('x').endpoint, keys: { p256dh: 'p' } }, 'keys.auth');
    expect(await count('push_subscriptions')).toBe(0);
  });

  it('one row per browser: again = same row, another person on it = moved; off removes only mine', async () => {
    const r = await on(a, 'laptop').expect(201);
    expect(r.body.data).toEqual({ enabled: true, publicKey: keys.publicKey, mine: 1 });
    await on(a, 'laptop').expect(201);
    expect(await count('push_subscriptions')).toBe(1);
    await on(b, 'laptop').expect(201);
    expect((await api().get(P).set('Cookie', a.cookie).expect(200)).body.data.mine).toBe(0);
    expect((await api().get(P).set('Cookie', b.cookie).expect(200)).body.data.mine).toBe(1);
    await api().delete(P).set('Cookie', a.cookie).send({ endpoint: sub('laptop').endpoint }).expect(200);
    expect(await count('push_subscriptions')).toBe(1);
    expect((await api().delete(P).set('Cookie', b.cookie).send({ endpoint: sub('laptop').endpoint }).expect(200)).body.data.mine).toBe(0);
    expect(await count('push_subscriptions')).toBe(0);
  });

  it('at most 10 browsers a person: the oldest goes', async () => {
    for (let i = 1; i <= 11; i += 1) await on(a, `b${i}`).expect(201);
    const left = await rows<{ endpoint: string }>('SELECT endpoint FROM push_subscriptions');
    expect(left).toHaveLength(10);
    expect(left.map((r) => r.endpoint)).not.toContain(sub('b1').endpoint);
  });
});

describe('web push: sending', () => {
  it('a notice to a person: their browsers only (not the sender), with title, text and link', async () => {
    await on(b, 'b-laptop').expect(201);
    await on(b, 'b-phone').expect(201);
    await on(a, 'a-laptop').expect(201);
    await notice(a, { to: b.userId, text: 'Please   check PO 123', link: '/operations/po-review?tab=processed' }).expect(201);
    await pushesSettled();
    expect(sentTo()).toEqual(['b-laptop', 'b-phone']);
    expect(push.sent[0].payload).toMatchObject({ title: expect.stringContaining('Test viewer'), body: 'Please check PO 123', link: '/operations/po-review?tab=processed', important: false });
    expect(push.sent[0].payload.from).toMatchObject({ id: a.userId });
    expect(push.sent[0].urgency).toBe('normal');
  });

  it('roles / teams / everyone follow the bell rule; @mention says so; important = high urgency + title', async () => {
    const ops = await loginAs('operations-manager');
    await on(ops, 'ops').expect(201);
    await on(a, 'a').expect(201);
    await on(b, 'b').expect(201);
    await notice(admin, { toRoles: ['operations-manager'], text: 'stock count at 4', important: true }).expect(201);
    await pushesSettled();
    expect(sentTo()).toEqual(['ops']);
    expect(push.sent[0].urgency).toBe('high');
    expect(push.sent[0].payload.title).toMatch(/^Important · .* → /);

    push.sent = [];
    await notice(a, { toUsers: [ops.userId], mentions: [b.userId], text: 'see this' }).expect(201);
    await pushesSettled();
    expect(sentTo()).toEqual(['b', 'ops']);
    expect(push.sent.find((s) => s.endpoint.endsWith('/b'))!.payload.body).toBe('@ mentioned you · see this');

    push.sent = [];
    await notice(admin, { to: 'everyone', text: 'deploy at 6' }).expect(201);
    await pushesSettled();
    expect(sentTo()).toEqual(['a', 'b', 'ops']);
  });

  it('gone browser (410) = removed; refused (403) = counted; another server\'s rows and inactive people are never used', async () => {
    await on(b, 'gone').expect(201);
    await on(b, 'refused').expect(201);
    await on(b, 'ok').expect(201);
    await insert('push_subscriptions', { user_id: b.userId, app_key: 'otherserverkey00', endpoint_hash: 'h'.repeat(64), endpoint: 'https://push.example.test/other', p256dh: 'p', auth: 'a' });
    const off = await loginAs('viewer', { status: 'inactive' });
    await insert('push_subscriptions', { user_id: off.userId, app_key: (await rows<{ app_key: string }>('SELECT app_key FROM push_subscriptions LIMIT 1'))[0].app_key, endpoint_hash: 'i'.repeat(64), endpoint: 'https://push.example.test/inactive', p256dh: 'p', auth: 'a' });
    await notice(admin, { to: 'everyone', text: 'hello' }).expect(201);
    await pushesSettled();
    expect(sentTo()).toEqual(['ok']);
    const left = await rows<{ endpoint: string; fail_count: number; last_error: string | null }>('SELECT endpoint, fail_count, last_error FROM push_subscriptions ORDER BY id');
    expect(left.map((r) => r.endpoint.split('/').pop())).toEqual(['refused', 'ok', 'other', 'inactive']);
    expect(left[0]).toMatchObject({ fail_count: 1, last_error: expect.stringContaining('403') });
  });

  it('the app\'s own notices push too; Test sends to my browsers only', async () => {
    await on(a, 'a').expect(201);
    await on(b, 'b').expect(201);
    await sendSystemNotices([a.userId], 'Myntra login lost', '/channel-pulls');
    await pushesSettled();
    expect(sentTo()).toEqual(['a']);
    expect(push.sent[0].payload).toMatchObject({ title: 'POST_FG', body: 'Myntra login lost', link: '/channel-pulls', from: null });

    push.sent = [];
    expect((await api().post(`${P}/test`).set('Cookie', b.cookie).expect(200)).body.data).toEqual({ sent: 1 });
    expect(sentTo()).toEqual(['b']);
  });
});

describe('web push: a problem stays in Web Push (user 2026-12-16: "only that part fails")', () => {
  it('push service down / network error: the browser is kept, nothing counted, the notice is sent', async () => {
    await on(b, 'down').expect(201);
    await on(b, 'net').expect(201);
    await on(b, 'ok').expect(201);
    for (let i = 0; i < 6; i += 1) await notice(a, { to: b.userId, text: `n${i}` }).expect(201);
    await pushesSettled();
    const left = await rows<{ endpoint: string; fail_count: number }>('SELECT endpoint, fail_count FROM push_subscriptions ORDER BY id');
    expect(left.map((r) => [r.endpoint.split('/').pop(), r.fail_count])).toEqual([['down', 0], ['net', 0], ['ok', 0]]);
    expect(push.sent).toHaveLength(6);
    expect(await count('notices')).toBe(6);
  });

  it('refused 5 times in a row = that browser removed (only it)', async () => {
    await on(b, 'refused').expect(201);
    await on(b, 'ok').expect(201);
    for (let i = 0; i < 5; i += 1) await notice(a, { to: b.userId, text: `n${i}` }).expect(201);
    await pushesSettled();
    expect((await rows<{ endpoint: string }>('SELECT endpoint FROM push_subscriptions')).map((r) => r.endpoint.split('/').pop())).toEqual(['ok']);
  });

  it('wrong VAPID keys: Web Push OFF (nobody\'s browser removed), notices still sent', async () => {
    await on(b, 'ok').expect(201);
    process.env.VAPID_PUBLIC_KEY = 'not-a-key';
    expect((await api().get(P).set('Cookie', b.cookie).expect(200)).body.data.enabled).toBe(false);
    for (let i = 0; i < 6; i += 1) await notice(a, { to: b.userId, text: `n${i}` }).expect(201);
    await pushesSettled();
    expect(push.sent).toHaveLength(0);
    expect(await count('push_subscriptions')).toBe(1);
    expect(await count('notices')).toBe(6);
  });

  it('the push table missing (deploy before its migration) does not stop a notice', async () => {
    await on(b, 'ok').expect(201);
    await rows('RENAME TABLE push_subscriptions TO push_subscriptions_away');
    try {
      await notice(a, { to: b.userId, text: 'still sent' }).expect(201);
      await pushesSettled();
      expect(await count('notices')).toBe(1);
    } finally {
      await rows('RENAME TABLE push_subscriptions_away TO push_subscriptions');
    }
  });
});
