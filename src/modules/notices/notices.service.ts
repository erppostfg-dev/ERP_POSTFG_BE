import { In, IsNull, LessThan, LessThanOrEqual, MoreThanOrEqual } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { ERROR_CODES, NOTICE_TO_EVERYONE, NOTICES, USER_STATUS } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { PO_TEAM_LABEL, PO_TEAM_ORDER, type PoTeam } from '../../constants/po-overview-columns';
import { USER_ADMIN_ROLES } from '../../constants/users';
import { AppState, Notice, NoticeRead, NoticeSeen, Role, User, UserRole } from '../../entities';
import { appError } from '../../utils/AppError';
import { log } from '../../utils/logger';
import { sendMail } from '../mail/mailer.service';
import { pushInBackground } from './push.service';

/*
 * Notices (2026-11-10, constants/notices.ts): one-way notes in the top-bar bell, no history.
 * v2 (2026-12-09, user): to roles / PO Overview teams (admin / developer), to people + @mentions (everyone), important
 * (stays until OK) + urgent email, seen by, kept 1 / 2 / 7 days, take back within 5 minutes, names only (no emails).
 * LOAD (user: "don't increase the load on the server and the DB"):
 *   - ONE row per notice whatever it goes to; who gets it is worked out from each person's roles / team when the bell
 *     is read (no row per person, a person in two picked groups gets it once); "seen" = one row per person (newest id
 *     seen) for the unread count, + notice_reads (one row per person per notice, written only when the bell is opened)
 *     for "seen by" and the urgent email;
 *   - the bell (GET /notices, every open app polls it) answers from a small in-memory snapshot: the active notices,
 *     every person's seen id, the names, the role labels and the admin switch. Re-read at most every NOTICES.CACHE_MS
 *     for the whole server, and at once after a send / seen / take back / switch change made on this server;
 *   - old notices are deleted (expires_at passed) on a send and at most once an hour on a refresh (one DELETE).
 */

export interface Actor { id: number; roles: string[]; team?: string | null }
interface Person { id: number; name: string }

export interface NoticeView {
  id: string;
  from: Person;
  /** 'everyone', the one person it went to, or null for a group notice (see toLabel). */
  to: typeof NOTICE_TO_EVERYONE | Person | null;
  /** Who it went to in words: "Everyone", "Asha", "COPT team, Operations Manager + 2 people". */
  toLabel: string;
  text: string;
  link: string | null;
  /** A reply: the start of the notice it answers. */
  replyQuote: string | null;
  /** I sent it (the "Sent" list); otherwise I received it. */
  sent: boolean;
  /** Received, not to everyone, not from POST_FG: I may reply (to the sender only). */
  canReply: boolean;
  /** I was @mentioned in it. */
  mentionedMe: boolean;
  important: boolean;
  /** Important + "also email": emailed (or will be) to whoever has not seen it. */
  email: boolean;
  emailedAt: string | null;
  read: boolean;
  createdAt: string;
  expiresAt: string;
  /** Mine: I may take it back until then (null = not mine / not any more). */
  takeBackUntil: string | null;
  /** The people @mentioned (their names show highlighted in the text). */
  mentions: Person[];
}

export interface MyNotices {
  enabled: boolean;
  /** Admin / developer: may pick "Everyone". */
  canSendEveryone: boolean;
  /** Admin / developer: may pick roles / teams. */
  canSendGroups: boolean;
  /** Admin / developer: may tick "also email" on an Important notice. */
  canEmail: boolean;
  unread: number;
  items: NoticeView[];
  /** Answer of a send that asked for an email past today's limit: sent in the app only. */
  emailLimitReached?: boolean;
}

interface Snapshot {
  at: number;
  enabled: boolean;
  notices: Notice[];
  seen: Map<number, bigint>;
  people: Map<number, Person>;
  roleLabels: Map<string, string>;
}

let snap: Snapshot | null = null;
let loading: Promise<Snapshot> | null = null;
let lastSweep = 0;

const DAY_MS = 24 * 3600_000;
const isManager = (actor: Actor) => actor.roles.some((r) => (USER_ADMIN_ROLES as readonly string[]).includes(r));
const unknownPerson = (id: number): Person => ({ id, name: id === NOTICES.SYSTEM_FROM ? NOTICES.SYSTEM_NAME : `User ${id}` });
const bad = (field: string, message: string) => appError(ERROR_CODES.VALIDATION_FAILED).withDetails([{ field, code: ERROR_CODES.VALIDATION_FAILED, message }]);
const isEveryone = (n: Notice) => n.toUserId === null && !n.toRoles?.length && !n.toTeams?.length && !n.toUsers?.length;
const teamLabel = (t: string) => PO_TEAM_LABEL[t as PoTeam] ?? t;
/** When it goes: expires_at, or created_at + 2 days for a row the old code wrote (NULL). */
const endOf = (n: Notice): Date => n.expiresAt ?? new Date(n.createdAt.getTime() + NOTICES.KEEP_MS);
/** Active rows: expires_at not passed, or (old rows) created in the last 2 days. */
const activeWhere = () => [{ expiresAt: MoreThanOrEqual(new Date()) }, { expiresAt: IsNull(), createdAt: MoreThanOrEqual(new Date(Date.now() - NOTICES.KEEP_MS)) }];

/** Forget the snapshot (the next bell re-reads it). Tests call this after resetting the DB. */
export const clearNoticeCache = (): void => {
  snap = null;
  loading = null;
};

const sweep = async (): Promise<void> => {
  // ids first (plain read, no locks), then delete by id only: a range DELETE locked index gaps and deadlocked with a
  // bell being opened at the same moment (notice_reads insert checks its notice row)
  const repo = AppDataSource.getRepository(Notice);
  const gone = await repo.find({
    select: { id: true },
    where: [{ expiresAt: LessThan(new Date()) }, { expiresAt: IsNull(), createdAt: LessThan(new Date(Date.now() - NOTICES.KEEP_MS)) }],
  });
  lastSweep = Date.now();
  const res = gone.length ? await repo.delete({ id: In(gone.map((n) => n.id)) }) : { affected: 0 };
  if (res.affected) log.info(LOG_SOURCE.APP, `[notices] deleted ${res.affected} notice(s) past their days`);
};

const readSettings = async (): Promise<boolean> => {
  const row = await AppDataSource.getRepository(AppState).findOneBy({ key: NOTICES.SETTINGS_KEY });
  return row?.value?.enabled !== false;
};

const load = async (): Promise<Snapshot> => {
  if (Date.now() - lastSweep > 3_600_000) await sweep();
  const [enabled, notices, seenRows, roles] = await Promise.all([
    readSettings(),
    AppDataSource.getRepository(Notice).find({ where: activeWhere(), order: { id: 'DESC' } }),
    AppDataSource.getRepository(NoticeSeen).find(),
    AppDataSource.getRepository(Role).find({ select: { key: true, label: true } }),
  ]);
  const ids = [...new Set(notices.flatMap((n) => [n.fromUserId, ...(n.toUserId === null ? [] : [n.toUserId]), ...(n.toUsers ?? [])]))];
  const users = ids.length ? await AppDataSource.getRepository(User).find({ select: { id: true, name: true }, where: { id: In(ids) } }) : [];
  return {
    at: Date.now(), enabled, notices,
    seen: new Map(seenRows.map((s) => [s.userId, BigInt(s.seenId)])),
    people: new Map(users.map((u) => [u.id, { id: u.id, name: u.name }])),
    roleLabels: new Map(roles.map((r) => [r.key, r.label])),
  };
};

/** The snapshot, re-read when older than CACHE_MS (one load at a time for all callers). */
const snapshot = async (): Promise<Snapshot> => {
  if (snap && Date.now() - snap.at < NOTICES.CACHE_MS) return snap;
  loading ??= load().then((s) => (snap = s)).finally(() => { loading = null; });
  return loading;
};

/** For me: to everyone, to me, or to a role I have / my team / a list I am on (once, whatever matches). */
const forMe = (n: Notice, me: Actor) => {
  if (n.fromUserId === me.id || endOf(n) < new Date()) return false;
  if (isEveryone(n) || n.toUserId === me.id) return true;
  return Boolean(n.toUsers?.includes(me.id) || n.toRoles?.some((r) => me.roles.includes(r)) || (me.team && n.toTeams?.includes(me.team)));
};

const toLabelOf = (s: Snapshot, n: Notice, person: (id: number) => Person): string => {
  if (isEveryone(n)) return 'Everyone';
  if (n.toUserId !== null) return person(n.toUserId).name;
  const groups = [...(n.toRoles ?? []).map((r) => s.roleLabels.get(r) ?? r), ...(n.toTeams ?? []).map((t) => `${teamLabel(t)} team`)];
  const people = (n.toUsers ?? []).map((id) => person(id).name);
  if (!groups.length) return people.length <= 3 ? people.join(', ') : `${people.slice(0, 2).join(', ')} + ${people.length - 2} more`;
  return people.length ? `${groups.join(', ')} + ${people.length} ${people.length === 1 ? 'person' : 'people'}` : groups.join(', ');
};

const view = (s: Snapshot, n: Notice, me: Actor): NoticeView => {
  const person = (id: number) => s.people.get(id) ?? unknownPerson(id);
  const seen = s.seen.get(me.id) ?? 0n;
  const sent = n.fromUserId === me.id;
  const backUntil = n.createdAt.getTime() + NOTICES.TAKE_BACK_MS;
  return {
    id: String(n.id), from: person(n.fromUserId),
    to: isEveryone(n) ? NOTICE_TO_EVERYONE : n.toUserId !== null ? person(n.toUserId) : null,
    toLabel: toLabelOf(s, n, person),
    text: n.text, link: n.link, replyQuote: n.replyQuote, sent,
    canReply: !sent && !isEveryone(n) && n.fromUserId !== NOTICES.SYSTEM_FROM,
    mentionedMe: !sent && Boolean(n.mentions?.includes(me.id)),
    important: n.important, email: n.emailWanted, emailedAt: n.emailedAt?.toISOString() ?? null,
    read: sent || BigInt(n.id) <= seen,
    createdAt: n.createdAt.toISOString(), expiresAt: endOf(n).toISOString(),
    takeBackUntil: sent && Date.now() < backUntil ? new Date(backUntil).toISOString() : null,
    mentions: (n.mentions ?? []).map(person),
  };
};

/** The bell: notices to me and the ones I sent, newest first; no DB query while the snapshot is fresh. */
export const myNotices = async (actor: Actor): Promise<MyNotices> => {
  const s = await snapshot();
  const manager = isManager(actor);
  const base = { enabled: s.enabled, canSendEveryone: manager, canSendGroups: manager, canEmail: manager };
  if (!s.enabled) return { ...base, unread: 0, items: [] };
  const now = new Date();
  const mine = s.notices.filter((n) => forMe(n, actor) || (n.fromUserId === actor.id && endOf(n) >= now)).slice(0, NOTICES.LIST_MAX);
  const items = mine.map((n) => view(s, n, actor));
  return { ...base, unread: items.filter((i) => !i.sent && !i.read).length, items };
};

/**
 * Opened the bell (or OK on the corner card): everything received up to now counts as read: the person's seen id (one
 * row) + a notice_reads row for each notice newly read (for "seen by" and the urgent email).
 */
export const markNoticesSeen = async (actor: Actor): Promise<MyNotices> => {
  const s = await snapshot();
  const was = s.seen.get(actor.id) ?? 0n;
  const fresh = s.notices.filter((n) => forMe(n, actor) && BigInt(n.id) > was);
  if (fresh.length) {
    const newest = fresh[0];
    await AppDataSource.getRepository(NoticeSeen).upsert({ userId: actor.id, seenId: String(newest.id), updatedAt: new Date() }, ['userId']);
    await AppDataSource.getRepository(NoticeRead).createQueryBuilder().insert().orIgnore()
      .values(fresh.map((n) => ({ noticeId: String(n.id), userId: actor.id }))).execute();
    s.seen.set(actor.id, BigInt(newest.id));
  }
  return myNotices(actor);
};

/** Role labels of these people: shown under a name (two people with the same name: the role tells them apart). */
const rolesByUser = async (ids: number[]): Promise<Map<number, string>> => {
  if (!ids.length) return new Map();
  const [links, roles] = await Promise.all([
    AppDataSource.getRepository(UserRole).find({ where: { userId: In(ids) } }),
    AppDataSource.getRepository(Role).find({ select: { key: true, label: true } }),
  ]);
  const label = new Map(roles.map((r) => [r.key, r.label]));
  const out = new Map<number, string[]>();
  for (const l of links) out.set(l.userId, [...(out.get(l.userId) ?? []), label.get(l.role) ?? l.role]);
  return new Map([...out].map(([id, ls]) => [id, ls.join(', ')]));
};

/** Active people to send to / @mention (not me): names + their roles only (no emails); read when the form opens. */
export const noticePeople = async (actor: Actor): Promise<(Person & { sub: string })[]> => {
  const users = (await AppDataSource.getRepository(User).find({ select: { id: true, name: true }, where: { status: USER_STATUS.ACTIVE }, order: { name: 'ASC' } }))
    .filter((u) => u.id !== actor.id);
  const roles = await rolesByUser(users.map((u) => u.id));
  return users.map((u) => ({ id: u.id, name: u.name, sub: roles.get(u.id) ?? '' }));
};

export interface NoticeGroup { key: string; label: string; people: number }

/** Admin / developer: the roles and PO Overview teams to send to, with how many active people each has now. */
export const noticeGroups = async (actor: Actor): Promise<{ roles: NoticeGroup[]; teams: NoticeGroup[] }> => {
  if (!isManager(actor)) throw appError(ERROR_CODES.NOTICE_GROUPS_NOT_ALLOWED);
  const [roles, roleCounts, teamCounts] = await Promise.all([
    AppDataSource.getRepository(Role).find({ select: { key: true, label: true }, order: { label: 'ASC' } }),
    AppDataSource.getRepository(UserRole).createQueryBuilder('ur').innerJoin(User, 'u', 'u.id = ur.user_id AND u.status = :s', { s: USER_STATUS.ACTIVE })
      .select('ur.role', 'k').addSelect('COUNT(*)', 'n').groupBy('ur.role').getRawMany<{ k: string; n: string }>(),
    AppDataSource.getRepository(User).createQueryBuilder('u').where('u.status = :s AND u.po_team IS NOT NULL', { s: USER_STATUS.ACTIVE })
      .select('u.po_team', 'k').addSelect('COUNT(*)', 'n').groupBy('u.po_team').getRawMany<{ k: string; n: string }>(),
  ]);
  const rc = new Map(roleCounts.map((r) => [r.k, Number(r.n)]));
  const tc = new Map(teamCounts.map((r) => [r.k, Number(r.n)]));
  return {
    roles: roles.map((r) => ({ key: r.key, label: r.label, people: rc.get(r.key) ?? 0 })),
    teams: PO_TEAM_ORDER.map((t) => ({ key: t, label: PO_TEAM_LABEL[t], people: tc.get(t) ?? 0 })),
  };
};

const idList = (v: unknown, field: string): number[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => !Number.isInteger(Number(x)) || Number(x) <= 0)) throw bad(field, `${field} must be a list of user ids`);
  return [...new Set(v.map(Number))];
};
const keyList = (v: unknown, field: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) throw bad(field, `${field} must be a list of names`);
  return [...new Set(v.map((x) => String(x).trim()))];
};

/** Notices asked to be emailed in the last 24 hours, the whole app (NOTICES.EMAIL.PER_DAY). */
const emailsToday = () => AppDataSource.getRepository(Notice).countBy({ emailWanted: true, createdAt: MoreThanOrEqual(new Date(Date.now() - DAY_MS)) });

/** Who it goes to: the reply's sender, or the recipients of the body (checked); fills the row's to_* columns. */
const recipientsFrom = async (body: Record<string, unknown>, actor: Actor, row: Partial<Notice>): Promise<void> => {
  const roles = keyList(body.toRoles, 'toRoles');
  const teams = keyList(body.toTeams, 'toTeams');
  const mentions = idList(body.mentions, 'mentions').filter((id) => id !== actor.id);
  let users = idList(body.toUsers, 'toUsers');
  const everyone = body.to === NOTICE_TO_EVERYONE;
  if (body.to !== undefined && !everyone) {
    const to = typeof body.to === 'number' ? body.to : typeof body.to === 'string' && /^\d{1,9}$/.test(body.to) ? Number(body.to) : NaN;
    if (!Number.isInteger(to) || to === actor.id) throw bad('to', `to must be another person's user id${isManager(actor) ? ` or "${NOTICE_TO_EVERYONE}"` : ''}`);
    users = [...new Set([to, ...users])];
  }
  users = [...new Set([...users, ...mentions])];
  if (users.includes(actor.id)) throw bad('toUsers', 'you cannot send a notice to yourself');
  if (everyone && !isManager(actor)) throw appError(ERROR_CODES.NOTICE_EVERYONE_NOT_ALLOWED);
  if ((roles.length || teams.length) && !isManager(actor)) throw appError(ERROR_CODES.NOTICE_GROUPS_NOT_ALLOWED);
  if (!everyone && !roles.length && !teams.length && !users.length) throw bad('to', 'pick who it goes to: a role, a team or a person');
  if (users.length > NOTICES.MAX_PEOPLE) throw bad('toUsers', `at most ${NOTICES.MAX_PEOPLE} people on one notice (pick a role or a team instead)`);
  if (users.length) {
    const found = await AppDataSource.getRepository(User).find({ select: { id: true }, where: { id: In(users), status: USER_STATUS.ACTIVE } });
    if (found.length !== users.length) throw bad(body.to !== undefined && users.length === 1 ? 'to' : 'toUsers', 'that person is not an active user');
  }
  if (roles.length) {
    const known = new Set((await AppDataSource.getRepository(Role).find({ select: { key: true }, where: { key: In(roles) } })).map((r) => r.key));
    const unknown = roles.filter((r) => !known.has(r));
    if (unknown.length) throw bad('toRoles', `unknown role: ${unknown.join(', ')}`);
  }
  const wrongTeam = teams.filter((t) => !(PO_TEAM_ORDER as readonly string[]).includes(t));
  if (wrongTeam.length) throw bad('toTeams', `unknown team: ${wrongTeam.join(', ')} (one of ${PO_TEAM_ORDER.join(', ')})`);
  if (!everyone) {
    // one person alone (no group, no mention) keeps the old shape: to_user_id
    if (!roles.length && !teams.length && users.length === 1 && !mentions.length) row.toUserId = users[0];
    else Object.assign(row, { toRoles: roles.length ? roles : null, toTeams: teams.length ? teams : null, toUsers: users.length ? users : null });
  }
  row.mentions = mentions.length ? mentions : null;
};

/**
 * Sends one notice. Body: { text, link?, important?, email?, keepDays? (1 / 2 / 7) } and EITHER { replyToId } (to that
 * notice's sender) OR recipients: to: 'everyone' (admin / developer) | userId (one person, as before), and / or
 * toRoles: [role key] + toTeams: [PO team] (admin / developer), toUsers: [user id] + mentions: [user id] (anyone; at
 * most MAX_PEOPLE together). 409 switched off, 403 everyone / groups / email without admin / developer, 429 more than
 * PER_DAY in 24 hours, 400 bad fields / reply not allowed. Email past today's limit = sent in the app only
 * (emailLimitReached on the answer).
 */
export const sendNotice = async (body: Record<string, unknown>, actor: Actor): Promise<MyNotices> => {
  if (!(await readSettings())) throw appError(ERROR_CODES.NOTICES_OFF);
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > NOTICES.TEXT_MAX) throw bad('text', `text must be 1 to ${NOTICES.TEXT_MAX} characters`);
  let link: string | null = null;
  if (body.link !== undefined && body.link !== null && body.link !== '') {
    link = typeof body.link === 'string' ? body.link.trim() : '';
    if (!/^\/(?!\/)\S*$/.test(link) || link.length > NOTICES.LINK_MAX) throw bad('link', `link must be a page of this app starting with "/" (at most ${NOTICES.LINK_MAX} characters)`);
  }
  const keepDays = body.keepDays === undefined || body.keepDays === null ? NOTICES.DEFAULT_KEEP_DAYS : Number(body.keepDays);
  if (!(NOTICES.KEEP_DAYS as readonly number[]).includes(keepDays)) throw bad('keepDays', `keepDays must be ${NOTICES.KEEP_DAYS.join(', ')}`);
  if (body.important !== undefined && typeof body.important !== 'boolean') throw bad('important', 'important must be true or false');
  if (body.email !== undefined && typeof body.email !== 'boolean') throw bad('email', 'email must be true or false');
  const important = body.important === true;
  let emailWanted = body.email === true;
  if (emailWanted && !isManager(actor)) throw appError(ERROR_CODES.NOTICE_EMAIL_NOT_ALLOWED);
  if (emailWanted && !important) throw bad('email', 'only an Important notice can be emailed');

  const repo = AppDataSource.getRepository(Notice);
  const row: Partial<Notice> = { fromUserId: actor.id, toUserId: null, toRoles: null, toTeams: null, toUsers: null, mentions: null, replyToId: null, replyQuote: null };
  if (body.replyToId !== undefined) {
    const id = typeof body.replyToId === 'string' || typeof body.replyToId === 'number' ? String(body.replyToId) : '';
    if (!/^\d{1,18}$/.test(id)) throw bad('replyToId', 'replyToId must be a notice id');
    const original = await repo.findOne({ where: activeWhere().map((w) => ({ ...w, id })) });
    if (!original || !forMe(original, actor) || isEveryone(original) || original.fromUserId === NOTICES.SYSTEM_FROM) throw appError(ERROR_CODES.NOTICE_REPLY_NOT_ALLOWED);
    row.toUserId = original.fromUserId;
    row.replyToId = String(original.id);
    row.replyQuote = original.text.slice(0, NOTICES.REPLY_QUOTE_MAX);
  } else {
    await recipientsFrom(body, actor, row);
  }

  const sentToday = await repo.countBy({ fromUserId: actor.id, createdAt: MoreThanOrEqual(new Date(Date.now() - DAY_MS)) });
  if (sentToday >= NOTICES.PER_DAY) throw appError(ERROR_CODES.NOTICE_DAILY_LIMIT, NOTICES.PER_DAY);
  let emailLimitReached = false;
  if (emailWanted && (await emailsToday()) >= NOTICES.EMAIL.PER_DAY) {
    emailWanted = false;
    emailLimitReached = true;
  }

  const now = new Date();
  const saved = { ...row, text, link, important, emailWanted, emailedAt: null, createdAt: now, expiresAt: new Date(now.getTime() + keepDays * DAY_MS) };
  const ins = await repo.insert(saved);
  await sweep();
  clearNoticeCache();
  const out = await myNotices(actor);
  // 2026-12-16 Web Push: the computer's pop-up even with POST FG closed (push.service; nothing when it is not set up)
  try {
    const id = String(ins.identifiers[0]?.id ?? '');
    const mineSent = out.items.find((i) => i.id === id);
    if (id && mineSent) {
      const n = { ...saved, id } as Notice;
      pushInBackground({
        id, fromUserId: actor.id, fromName: mineSent.from.name, groupLabel: mineSent.to === null || mineSent.to === NOTICE_TO_EVERYONE ? mineSent.toLabel : null,
        text, link, important, mentions: row.mentions ?? null, isFor: (p) => forMe(n, p),
      });
    }
  } catch (err) {
    log.warn(LOG_SOURCE.APP, `[web-push] notice not pushed (the notice itself is sent): ${err instanceof Error ? err.message : String(err)}`);
  }
  return emailLimitReached ? { ...out, emailLimitReached } : out;
};

const mineOrManager = async (id: string, actor: Actor): Promise<Notice> => {
  if (!/^\d{1,18}$/.test(id)) throw appError(ERROR_CODES.NOTICE_NOT_FOUND, id);
  const n = await AppDataSource.getRepository(Notice).findOne({ where: activeWhere().map((w) => ({ ...w, id })) });
  if (!n) throw appError(ERROR_CODES.NOTICE_NOT_FOUND, id);
  if (n.fromUserId !== actor.id && !isManager(actor)) throw appError(ERROR_CODES.NOTICE_NOT_YOURS);
  return n;
};

/** Take back my notice in its first TAKE_BACK_MS: deleted for everyone (never emailed: the email waits longer). */
export const takeBackNotice = async (id: string, actor: Actor): Promise<MyNotices> => {
  const n = await mineOrManager(id, actor);
  if (n.fromUserId !== actor.id) throw appError(ERROR_CODES.NOTICE_NOT_YOURS);
  if (Date.now() - n.createdAt.getTime() > NOTICES.TAKE_BACK_MS) throw appError(ERROR_CODES.NOTICE_TAKE_BACK_LATE, NOTICES.TAKE_BACK_MS / 60_000);
  await AppDataSource.getRepository(Notice).delete({ id: n.id });
  clearNoticeCache();
  return myNotices(actor);
};

/** The active people a notice goes to now (roles / team / list as they are today), not its sender. */
const recipientsOf = async (n: Notice): Promise<{ id: number; name: string; email: string }[]> => {
  const users = AppDataSource.getRepository(User);
  const sel = { id: true, name: true, email: true } as const;
  if (isEveryone(n)) return (await users.find({ select: sel, where: { status: USER_STATUS.ACTIVE }, order: { name: 'ASC' } })).filter((u) => u.id !== n.fromUserId);
  const ids = new Set<number>([...(n.toUserId === null ? [] : [n.toUserId]), ...(n.toUsers ?? [])]);
  if (n.toRoles?.length) for (const r of await AppDataSource.getRepository(UserRole).find({ where: { role: In(n.toRoles) } })) ids.add(r.userId);
  if (n.toTeams?.length) {
    const byTeam = await users.createQueryBuilder('u').select('u.id', 'id').where('u.status = :s AND u.po_team IN (:...t)', { s: USER_STATUS.ACTIVE, t: n.toTeams }).getRawMany<{ id: number }>();
    for (const u of byTeam) ids.add(Number(u.id));
  }
  ids.delete(n.fromUserId);
  return ids.size ? users.find({ select: sel, where: { id: In([...ids]), status: USER_STATUS.ACTIVE }, order: { name: 'ASC' } }) : [];
};

/** Seen by (sender or admin / developer): who it goes to now, who opened it (when) and who not yet. Names only. */
export const noticeReads = async (id: string, actor: Actor) => {
  const n = await mineOrManager(id, actor);
  const [people, reads] = await Promise.all([recipientsOf(n), AppDataSource.getRepository(NoticeRead).find({ where: { noticeId: n.id } })]);
  const at = new Map(reads.map((r) => [r.userId, r.readAt.toISOString()]));
  return {
    total: people.length,
    seen: people.filter((p) => at.has(p.id)).map((p) => ({ id: p.id, name: p.name, at: at.get(p.id) ?? '' })),
    notSeen: people.filter((p) => !at.has(p.id)).map((p) => ({ id: p.id, name: p.name })),
  };
};

const HTML_ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => HTML_ESC[c] ?? c);

/**
 * The urgent email job (NOTICES.EMAIL): important notices with "also email", sent more than AFTER_MS ago, not yet
 * taken: claimed first (emailed_at set: never twice, also with 2 servers), then ONE email per BATCH people who have not
 * seen it (BCC). A failure is logged, not retried (user: don't overwhelm the mail service).
 */
export const emailUrgentNotices = async (): Promise<number> => {
  const repo = AppDataSource.getRepository(Notice);
  const due = await repo.find({ where: { emailWanted: true, emailedAt: IsNull(), createdAt: LessThanOrEqual(new Date(Date.now() - NOTICES.EMAIL.AFTER_MS)), expiresAt: MoreThanOrEqual(new Date()) } });
  let mails = 0;
  for (const n of due) {
    const claimed = await repo.update({ id: n.id, emailedAt: IsNull() }, { emailedAt: new Date() });
    if (!claimed.affected) continue;
    const [people, reads, from] = await Promise.all([
      recipientsOf(n),
      AppDataSource.getRepository(NoticeRead).find({ select: { userId: true }, where: { noticeId: n.id } }),
      n.fromUserId === NOTICES.SYSTEM_FROM ? null : AppDataSource.getRepository(User).findOne({ select: { name: true }, where: { id: n.fromUserId } }),
    ]);
    const seen = new Set(reads.map((r) => r.userId));
    const to = people.filter((p) => !seen.has(p.id) && p.email).map((p) => p.email);
    const sender = from?.name ?? NOTICES.SYSTEM_NAME;
    const page = `${env.auth.redirectUrl.replace(/\/$/, '')}${n.link ?? ''}`;
    for (let i = 0; i < to.length; i += NOTICES.EMAIL.BATCH) {
      try {
        await sendMail({
          to: env.gmail.mailbox, bcc: to.slice(i, i + NOTICES.EMAIL.BATCH),
          subject: `Important notice from ${sender} (POST_FG)`,
          text: `${sender} sent an important notice in POST_FG:\n\n${n.text}\n\nOpen POST_FG: ${page}`,
          html: `<p><b>${escapeHtml(sender)}</b> sent an important notice in POST_FG:</p><p style="white-space:pre-wrap;border-left:3px solid #dc2626;padding-left:10px">${escapeHtml(n.text)}</p><p><a href="${escapeHtml(page)}">Open POST_FG</a></p>`,
        });
        mails++;
      } catch (err) {
        log.warn(LOG_SOURCE.MAIL, `[notices] urgent email of notice ${n.id} failed (not retried): ${(err as Error).message}`);
      }
    }
    log.info(LOG_SOURCE.APP, `[notices] notice ${n.id}: urgent email to ${to.length} of ${people.length} (the others had seen it)`);
  }
  if (due.length) clearNoticeCache();
  return mails;
};

/** Starts the urgent email job (server.ts; never on a laptop). */
export const startNoticeMailer = (): NodeJS.Timeout => {
  const tick = () => void emailUrgentNotices().catch((err: unknown) => log.warn(LOG_SOURCE.APP, `[notices] urgent email job failed: ${(err as Error).message}`));
  const t = setInterval(tick, NOTICES.EMAIL.CHECK_MS);
  t.unref();
  return t;
};

/**
 * The app's own notice to these people (2026-11-27: Myntra STR alerts), from NOTICES.SYSTEM_FROM (shown as POST_FG, no
 * reply). Nothing when notices are switched off. One row per person, like any notice to one person.
 */
export const sendSystemNotices = async (userIds: number[], text: string, link: string | null): Promise<number> => {
  if (!userIds.length || !(await readSettings())) return 0;
  const now = new Date();
  const body = text.slice(0, NOTICES.TEXT_MAX);
  const ins = await AppDataSource.getRepository(Notice).insert(userIds.map((toUserId) => ({
    fromUserId: NOTICES.SYSTEM_FROM, toUserId, text: body, link, replyToId: null, replyQuote: null,
    createdAt: now, expiresAt: new Date(now.getTime() + NOTICES.KEEP_MS),
  })));
  clearNoticeCache();
  try {
    userIds.forEach((toUserId, i) => {
      const id = String(ins.identifiers[i]?.id ?? '');
      if (id) pushInBackground({ id, fromUserId: NOTICES.SYSTEM_FROM, fromName: NOTICES.SYSTEM_NAME, groupLabel: null, text: body, link, important: false, mentions: null, isFor: (p) => p.id === toUserId });
    });
  } catch (err) {
    log.warn(LOG_SOURCE.APP, `[web-push] app notices not pushed (saved anyway): ${err instanceof Error ? err.message : String(err)}`);
  }
  return userIds.length;
};

export interface NoticeSettings { enabled: boolean }

/** Admin / developer (the route checks): the switch. */
export const noticeSettings = async (): Promise<NoticeSettings> => ({ enabled: await readSettings() });

export const saveNoticeSettings = async (body: Record<string, unknown>): Promise<NoticeSettings> => {
  if (typeof body.enabled !== 'boolean') throw bad('enabled', 'enabled must be true or false');
  await AppDataSource.getRepository(AppState).save({ key: NOTICES.SETTINGS_KEY, value: { enabled: body.enabled }, updatedAt: new Date() });
  clearNoticeCache();
  return { enabled: body.enabled };
};
