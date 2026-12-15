import fsp from 'fs/promises';
import path from 'path';
import { env } from '../../../../config/env';
import { INTRANSIT_FOLDERS, QC_NYKAA_LOGIN_TEXT, QC_PORTAL_SESSION_FILE, QC_PORTAL_URLS, QcPortal } from '../../../../constants';
import { readCache } from '../../s3/caches';
import { storageOn } from '../../s3/scope';
import type { SavedSession } from './browser';
import type { LoginDay } from './ledger';

/*
 * A person's login for a portal robot (Connect Nykaa on the B2B page, 2026-12-14; Nykaa's reCAPTCHA stops server logins).
 * The saved login itself (the robot's session file) carries who connected it and when, when it last worked and when it
 * stopped: no other record. Nykaa keeps its login in seller.nykaa.com's localStorage `user` (JSON with `token`), not in a
 * cookie. Nothing here ever returns the token.
 */

const NYKAA_ORIGIN = new URL(QC_PORTAL_URLS.nykaa.login).origin;

export interface PersonLogin {
  connectedAt: string | null;
  connectedBy: string | null;
  workedAt: string | null;
  deadAt: string | null;
  hasToken: boolean;
}

interface SessionFile extends SavedSession {
  origins?: { origin: string; localStorage?: { name: string; value: string }[] }[];
}

/** True when `user` parses as JSON with a non-empty string `token`. */
export const hasNykaaToken = (value: string | undefined): boolean => {
  if (!value) return false;
  try {
    const token = (JSON.parse(value) as { token?: unknown }).token;
    return typeof token === 'string' && token.trim() !== '';
  } catch {
    return false;
  }
};

/** The person's login in a saved session file's text (null = no file). */
export const personLoginOf = (text: string | null): PersonLogin | null => {
  if (!text) return null;
  let s: SessionFile;
  try {
    s = JSON.parse(text) as SessionFile;
  } catch {
    return null;
  }
  const user = s.origins?.find((o) => o.origin === NYKAA_ORIGIN)?.localStorage?.find((i) => i.name === 'user')?.value;
  return { connectedAt: s.connectedAt ?? null, connectedBy: s.connectedBy ?? null, workedAt: s.workedAt ?? null, deadAt: s.deadAt ?? null, hasToken: hasNykaaToken(user) };
};

/** Why the robot may not visit with this login (plain words), or null. Only a login a person connected counts. */
export const personLoginRefusal = (p: PersonLogin | null): string | null => {
  if (!p?.connectedAt) return QC_NYKAA_LOGIN_TEXT.MISSING;
  if (p.hasToken && !p.deadAt) return null;
  return QC_NYKAA_LOGIN_TEXT.STOPPED;
};

/** What the B2B page shows (never the token). */
export interface PersonLoginView {
  state: 'connected' | 'stopped' | 'missing' | 'blocked';
  connectedAt: string | null;
  connectedBy: string | null;
  workedAt: string | null;
  deadAt: string | null;
  blockedAt: string | null;
  reopenedAt: string | null;
}

export const personLoginView = (p: PersonLogin | null, day: LoginDay | null): PersonLoginView => {
  const state: PersonLoginView['state'] = day?.blocked ? 'blocked' : !p?.connectedAt ? 'missing' : personLoginRefusal(p) ? 'stopped' : 'connected';
  return {
    state,
    connectedAt: p?.connectedAt ?? null,
    connectedBy: p?.connectedBy ?? null,
    workedAt: p?.workedAt ?? null,
    deadAt: p?.deadAt ?? null,
    blockedAt: day?.blocked ? (day.blockedAt ?? null) : null,
    reopenedAt: day?.reopenedAt ?? null,
  };
};

/** The portal's saved login where this server's robot reads it (app_state with the S3 store on, else the cache folder). */
export const readPersonLogin = async (portal: QcPortal): Promise<PersonLogin | null> => {
  const file = QC_PORTAL_SESSION_FILE[portal];
  const text = storageOn()
    ? await readCache(file)
    : await fsp.readFile(path.join(path.resolve(env.intransit.dir), INTRANSIT_FOLDERS.CACHE, file), 'utf8').catch(() => null);
  return personLoginOf(text);
};
