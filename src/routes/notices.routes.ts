import { NextFunction, Request, Response, Router } from 'express';
import { ERROR_CODES, NOTICES } from '../constants';
import { USER_ADMIN_ROLES } from '../constants/users';
import { requireAuth } from '../modules/auth/auth.middleware';
import { Actor, markNoticesSeen, myNotices, noticeGroups, noticePeople, noticeReads, noticeSettings, saveNoticeSettings, sendNotice, takeBackNotice } from '../modules/notices/notices.service';
import { deletePushSubscription, pushConfig, pushTest, savePushSubscription } from '../modules/notices/push.service';
import { appError } from '../utils/AppError';

/*
 * Notices (2026-11-10, constants/notices.ts, modules/notices). Every signed-in person:
 *   GET   /notices            my bell part: { enabled, canSendEveryone, unread, items } (to me / everyone + sent by me, 2 days)
 *   POST  /notices            { to: userId | 'everyone', text, link? } or { replyToId, text, link? } -> 201 my bell part
 *   POST  /notices/seen       {} : everything received so far counts as read -> my bell part
 *   GET   /notices/people     active people to send to / @mention (not me): { id, name, sub (their roles) }, no emails
 *   GET   /notices/groups     admin / developer: { roles, teams } [{ key, label, people }] (2026-12-09)
 *   GET   /notices/:id/reads  sender or admin / developer: { total, seen [{ id, name, at }], notSeen [{ id, name }] }
 *   DELETE /notices/:id       sender, first 5 minutes: take it back -> my bell part
 * Admin / developer (403 NOT_A_USER_ADMIN otherwise):
 *   GET   /notices/settings   { enabled }        PUT /notices/settings { enabled }
 * Web Push (2026-12-16, every signed-in person, for their own browsers; push.service):
 *   GET    /notices/push       { enabled, publicKey, mine }
 *   POST   /notices/push       the browser's subscription { endpoint, keys: { p256dh, auth } } -> 201 { enabled, publicKey, mine }
 *   DELETE /notices/push       { endpoint }: this browser off -> { enabled, publicKey, mine }
 *   POST   /notices/push/test  {} : a pop-up to every browser of mine -> { sent }
 */

const router = Router();
const actor = (req: Request): Actor => ({ id: req.auth!.user.id, roles: req.auth!.roles, team: req.auth!.user.poTeam });
const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
const send = (fn: (req: Request) => Promise<unknown>, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(status).json({ data: await fn(req) });
  } catch (err) {
    next(err);
  }
};
const adminOnly = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth?.roles.some((r) => (USER_ADMIN_ROLES as readonly string[]).includes(r))) {
    return next(appError(ERROR_CODES.NOT_A_USER_ADMIN, USER_ADMIN_ROLES.join(' / ')));
  }
  next();
};

router.get(NOTICES.ROUTES.MINE, requireAuth, send((req) => myNotices(actor(req))));
router.post(NOTICES.ROUTES.SEND, requireAuth, send((req) => sendNotice(body(req), actor(req)), 201));
router.post(NOTICES.ROUTES.SEEN, requireAuth, send((req) => markNoticesSeen(actor(req))));
router.get(NOTICES.ROUTES.PEOPLE, requireAuth, send((req) => noticePeople(actor(req))));
router.get(NOTICES.ROUTES.GROUPS, requireAuth, send((req) => noticeGroups(actor(req))));
router.get(NOTICES.ROUTES.SETTINGS, requireAuth, adminOnly, send(() => noticeSettings()));
router.put(NOTICES.ROUTES.SETTINGS, requireAuth, adminOnly, send((req) => saveNoticeSettings(body(req))));
router.get(NOTICES.PUSH.ROUTES.CONFIG, requireAuth, send((req) => pushConfig(req.auth!.user.id)));
router.post(NOTICES.PUSH.ROUTES.SUBSCRIBE, requireAuth, send((req) => savePushSubscription(body(req), req.auth!.user.id, req.get('user-agent') ?? null), 201));
router.delete(NOTICES.PUSH.ROUTES.SUBSCRIBE, requireAuth, send((req) => deletePushSubscription(body(req), req.auth!.user.id)));
router.post(NOTICES.PUSH.ROUTES.TEST, requireAuth, send((req) => pushTest(req.auth!.user.id)));
router.get(NOTICES.ROUTES.READS, requireAuth, send((req) => noticeReads(String(req.params.id), actor(req))));
router.delete(NOTICES.ROUTES.TAKE_BACK, requireAuth, send((req) => takeBackNotice(String(req.params.id), actor(req))));

export default router;
