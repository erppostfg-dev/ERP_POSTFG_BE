import crypto from 'node:crypto';
import webpush from 'web-push';
import { AppDataSource } from '../../config/data-source';
import { ERROR_CODES, NOTICES, USER_STATUS } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { PushSubscription } from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';

/*
 * Web Push (2026-12-16, backlog C14 option 2, constants/notices.ts NOTICES.PUSH): the computer's pop-up for a notice even
 * with POST FG closed. The browser turns it on (POST /notices/push with what pushManager.subscribe gave); a notice to that
 * person is then encrypted with the server's VAPID keys and handed to the browser's push service, which wakes the
 * service worker (POST_FG_FE public/notice-sw.js) to show it.
 * Keys come from env at every call (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT): missing = off, nothing else
 * changes (the bell, its 10 s check and the in-page pop-ups work as before). Sends never fail a notice: they run after
 * it is saved, errors are logged.
 */

const LOG = '[web-push]';
const PUSH = NOTICES.PUSH;

interface Keys { publicKey: string; privateKey: string; subject: string; appKey: string }

/** The keys last checked (same text = same answer, no re-check per notice). */
let checked: { text: string; keys: Keys | null } | null = null;

const keys = (): Keys | null => {
  const publicKey = (process.env.VAPID_PUBLIC_KEY ?? '').trim();
  const privateKey = (process.env.VAPID_PRIVATE_KEY ?? '').trim();
  if (!publicKey || !privateKey) return null;
  // the push services ask for a contact: mailto: or an https address (the app's own when VAPID_SUBJECT is not set)
  const own = (process.env.FRONTEND_ORIGIN ?? '').trim();
  const subject = (process.env.VAPID_SUBJECT ?? '').trim() || (own.startsWith('https://') ? own : 'mailto:postfg@localhost');
  const text = `${publicKey}|${privateKey}|${subject}`;
  if (checked?.text === text) return checked.keys;
  // wrong keys in SSM must not count as every browser failing (that would remove them all): checked once, off if wrong
  let k: Keys | null = null;
  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    k = { publicKey, privateKey, subject, appKey: crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, PUSH.APP_KEY_LENGTH) };
  } catch (err) {
    log.error(LOG_SOURCE.APP, `${LOG} VAPID keys refused, Web Push is OFF until they are fixed in the settings (npx web-push generate-vapid-keys): ${err instanceof Error ? err.message : String(err)}`);
  }
  checked = { text, keys: k };
  return k;
};

/** A DB write of the push bookkeeping: its failure is logged, never thrown (the other browsers still get theirs). */
const quietly = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
  try {
    await fn();
  } catch (err) {
    log.warn(LOG_SOURCE.APP, `${LOG} ${what} not saved: ${err instanceof Error ? err.message : String(err)}`);
  }
};
const isDuplicate = (err: unknown) => (err as { code?: string }).code === 'ER_DUP_ENTRY' || (err as { driverError?: { code?: string } }).driverError?.code === 'ER_DUP_ENTRY';

const hashOf = (endpoint: string) => crypto.createHash('sha256').update(endpoint).digest('hex');
const repo = () => AppDataSource.getRepository(PushSubscription);
const bad = (field: string, message: string) => appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field, code: ERROR_CODES.VALIDATION_FAILED, message }]);

export interface PushConfig {
  /** The server has VAPID keys. */
  enabled: boolean;
  /** For pushManager.subscribe (applicationServerKey); null when off. */
  publicKey: string | null;
  /** How many browsers of mine are on (with this server's keys). */
  mine: number;
}

export const pushConfig = async (userId: number): Promise<PushConfig> => {
  const k = keys();
  if (!k) return { enabled: false, publicKey: null, mine: 0 };
  return { enabled: true, publicKey: k.publicKey, mine: await repo().countBy({ userId, appKey: k.appKey }) };
};

const textOf = (v: unknown, field: string, max: number): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > max) throw bad(field, `${field} must be 1 to ${max} characters`);
  return s;
};

/**
 * Body = the browser's PushSubscription JSON: { endpoint, keys: { p256dh, auth } }. The same browser again = the row is
 * refreshed (and moved to me when someone else had it); a person keeps at most PER_USER_MAX browsers (oldest dropped).
 */
export const savePushSubscription = async (body: Record<string, unknown>, userId: number, userAgent: string | null): Promise<PushConfig> => {
  const k = keys();
  if (!k) throw appError(ERROR_CODES.PUSH_OFF);
  const endpoint = textOf(body.endpoint, 'endpoint', PUSH.ENDPOINT_MAX);
  if (!/^https:\/\/\S+$/.test(endpoint)) throw bad('endpoint', 'endpoint must be the https address the browser gave');
  const kk = (body.keys ?? {}) as Record<string, unknown>;
  const p256dh = textOf(kk.p256dh, 'keys.p256dh', PUSH.KEY_MAX);
  const auth = textOf(kk.auth, 'keys.auth', PUSH.KEY_MAX);
  const endpointHash = hashOf(endpoint);
  const now = new Date();
  const ua = userAgent ? userAgent.slice(0, PUSH.USER_AGENT_MAX) : null;
  const fields = { userId, appKey: k.appKey, endpoint, p256dh, auth, userAgent: ua, failCount: 0, lastError: null, updatedAt: now };
  const found = await repo().findOne({ select: ['id'], where: { endpointHash } });
  if (found) {
    await repo().update({ id: found.id }, fields);
  } else {
    try {
      await repo().insert({ ...fields, endpointHash, createdAt: now });
    } catch (err) {
      // two tabs of the same browser turned it on at the same moment: the other one saved it first
      if (!isDuplicate(err)) throw err;
      await repo().update({ endpointHash }, fields);
      return pushConfig(userId);
    }
    const mine = await repo().find({ select: ['id'], where: { userId }, order: { updatedAt: 'DESC', id: 'DESC' } });
    if (mine.length > PUSH.PER_USER_MAX) await repo().delete(mine.slice(PUSH.PER_USER_MAX).map((r) => r.id));
  }
  return pushConfig(userId);
};

/** This browser turned it off (or signed out): its row goes. Unknown endpoint = nothing to do. */
export const deletePushSubscription = async (body: Record<string, unknown>, userId: number): Promise<PushConfig> => {
  const endpoint = textOf(body.endpoint, 'endpoint', PUSH.ENDPOINT_MAX);
  await repo().delete({ endpointHash: hashOf(endpoint), userId });
  return pushConfig(userId);
};

/** What the service worker gets (and shows): kept small, the push services allow ~4 KB. */
export interface PushPayload {
  id: string;
  title: string;
  body: string;
  link: string | null;
  important: boolean;
  from: { id: number; name: string } | null;
}

interface Target { id: string; userId: number; endpoint: string; p256dh: string; auth: string; failCount: number; roles: string[]; team: string | null }

/** Every browser with this server's keys whose person is active, with their roles / team (one query). */
const targets = async (appKey: string, userIds?: number[]): Promise<Target[]> => {
  const q = AppDataSource.getRepository(PushSubscription).createQueryBuilder('s')
    .innerJoin('users', 'u', 'u.id = s.user_id AND u.status = :active', { active: USER_STATUS.ACTIVE })
    .leftJoin('user_roles', 'ur', 'ur.user_id = s.user_id')
    .select(['s.id AS id', 's.user_id AS userId', 's.endpoint AS endpoint', 's.p256dh AS p256dh', 's.auth AS auth', 's.fail_count AS failCount', 'u.po_team AS team'])
    .addSelect('GROUP_CONCAT(ur.role)', 'roles')
    .where('s.app_key = :appKey', { appKey })
    .groupBy('s.id');
  if (userIds) q.andWhere('s.user_id IN (:...userIds)', { userIds: userIds.length ? userIds : [0] });
  const raw = await q.getRawMany<{ id: string; userId: number; endpoint: string; p256dh: string; auth: string; failCount: number; team: string | null; roles: string | null }>();
  return raw.map((r) => ({ ...r, id: String(r.id), userId: Number(r.userId), failCount: Number(r.failCount), roles: r.roles ? r.roles.split(',') : [] }));
};

/*
 * What a push service answer means for the browser's row:
 *   404 / 410            = the browser dropped it (turned off, reset, uninstalled): row removed
 *   400 / 401 / 403 / 413 = this row is wrong for the service: counted, removed after FAIL_MAX
 *   anything else (429 too many, 5xx, timeout, network) = the push service's trouble, not the browser's: logged only
 */
const FAULT_OF_ROW = [400, 401, 403, 413];

const send = async (k: Keys, list: Target[], payload: (t: Target) => PushPayload, urgent: boolean): Promise<{ sent: number; gone: number; failed: number; skipped: number }> => {
  const out = { sent: 0, gone: 0, failed: 0, skipped: 0 };
  for (let i = 0; i < list.length; i += PUSH.BATCH) {
    await Promise.all(list.slice(i, i + PUSH.BATCH).map(async (t) => {
      try {
        await webpush.sendNotification({ endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } }, JSON.stringify(payload(t)), {
          vapidDetails: { subject: k.subject, publicKey: k.publicKey, privateKey: k.privateKey }, TTL: PUSH.TTL_SECONDS, urgency: urgent ? 'high' : 'normal',
          timeout: PUSH.TIMEOUT_MS,
        });
        out.sent += 1;
        if (t.failCount) await quietly(`row ${t.id} reset`, () => repo().update({ id: t.id }, { failCount: 0, lastError: null }));
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        const why = `${status ?? ''} ${err instanceof Error ? err.message : String(err)}`.trim().slice(0, 300);
        if (status === 404 || status === 410 || (status !== undefined && FAULT_OF_ROW.includes(status) && t.failCount + 1 >= PUSH.FAIL_MAX)) {
          out.gone += 1;
          await quietly(`row ${t.id} removal`, () => repo().delete({ id: t.id }));
        } else if (status !== undefined && FAULT_OF_ROW.includes(status)) {
          out.failed += 1;
          await quietly(`row ${t.id} failure`, () => repo().update({ id: t.id }, { failCount: t.failCount + 1, lastError: why }));
        } else {
          out.skipped += 1;
          log.warn(LOG_SOURCE.APP, `${LOG} push service did not take it for row ${t.id} (kept): ${why}`);
        }
      }
    }));
  }
  return out;
};

/** The notice fields the push needs (a saved notice + who it goes to, as the bell works it out). */
export interface PushNotice {
  id: string; fromUserId: number; fromName: string; groupLabel: string | null; text: string; link: string | null; important: boolean;
  mentions: number[] | null;
  /** Does it go to this person (roles / team / lists, the bell's own rule)? */
  isFor: (p: { id: number; roles: string[]; team: string | null }) => boolean;
}

const bodyOf = (text: string, mentioned: boolean) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  const cut = flat.length <= PUSH.BODY_MAX ? flat : `${flat.slice(0, PUSH.BODY_MAX - 1).trimEnd()}…`;
  return mentioned ? `${PUSH.MENTIONED} ${cut}` : cut;
};

/** After a notice is saved: a pop-up to every browser of every person it goes to. Never throws (logged). */
export const pushNotice = async (n: PushNotice): Promise<number> => {
  const k = keys();
  if (!k) return 0;
  try {
    const list = (await targets(k.appKey)).filter((t) => t.userId !== n.fromUserId && n.isFor({ id: t.userId, roles: t.roles, team: t.team }));
    if (!list.length) return 0;
    const r = await send(k, list, (t) => ({
      id: n.id, title: PUSH.TITLE(n.fromName, n.groupLabel, n.important), body: bodyOf(n.text, Boolean(n.mentions?.includes(t.userId))),
      link: n.link, important: n.important, from: n.fromUserId === NOTICES.SYSTEM_FROM ? null : { id: n.fromUserId, name: n.fromName },
    }), n.important);
    log.info(LOG_SOURCE.APP, `${LOG} notice ${n.id}: ${r.sent} sent, ${r.gone} gone, ${r.failed} failed, ${r.skipped} push service trouble`);
    return r.sent;
  } catch (err) {
    log.warn(LOG_SOURCE.APP, `${LOG} notice ${n.id} not pushed: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
};

const running = new Set<Promise<unknown>>();
/** Push without making the sender wait (the notice is already saved). */
export const pushInBackground = (n: PushNotice): void => {
  const p: Promise<unknown> = pushNotice(n).catch(() => 0).finally(() => running.delete(p));
  running.add(p);
};
/** Tests: wait for the background pushes. */
export const pushesSettled = async (): Promise<void> => { await Promise.allSettled([...running]); };

/** "Test" from the bell: one pop-up to every browser of mine (with POST FG closed it still comes). */
export const pushTest = async (userId: number): Promise<{ sent: number }> => {
  const k = keys();
  if (!k) throw appError(ERROR_CODES.PUSH_OFF);
  const r = await send(k, await targets(k.appKey, [userId]), () => ({
    id: `test-${Date.now()}`, title: PUSH.TEST_TITLE, body: PUSH.TEST_BODY, link: null, important: false, from: null,
  }), false);
  return { sent: r.sent };
};
