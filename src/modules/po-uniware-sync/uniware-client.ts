import { env } from '../../config/env';
import { PO_UNIWARE_SYNC } from '../../constants';

/*
 * Our own Uniware client for the channel PO sync (2026-11-06, user: "use the same code in my application, not in
 * Ajay's code"): the sync no longer imports the D2C / in-transit modules. Same contract as theirs:
 *   - OAuth password grant on <tenant>/oauth/token (the same UNIWARE_* keys of .env); one login shared by parallel
 *     calls (several logins of one user at once fail in Uniware, seen 2026-10-25), renewed a minute before it expires,
 *     or when Uniware ends it early (401: one new login, the request sent once more);
 *   - JSON POST with Facility; a 429 is retried 1, 2, 4 ... 60 s apart (RETRIES_ON_429 tries), then thrown;
 *   - Uniware answers its own errors in a 200 (successful: false): thrown as "<path> refused: <errors JSON>".
 * The username / password travel in the login query (Uniware's documented way): that URL is never logged.
 */

export class UniwareHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'UniwareHttpError';
  }
}

/** What the sync needs from a client (a fake in tests). */
export interface UniwarePoster {
  post<T extends Record<string, unknown>>(apiPath: string, payload: unknown, facility?: string): Promise<T>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** https://<tenant>.unicommerce.com from the bare tenant name or an address copied from the browser. */
const tenantBase = (tenant: string): string => {
  let host = tenant.trim();
  if (host.includes('://')) host = host.split('://', 2)[1];
  host = host.split('/', 1)[0];
  return host.includes('.') ? `https://${host}` : `https://${host}.unicommerce.com`;
};

const failed = async (res: Response, what: string): Promise<UniwareHttpError> =>
  new UniwareHttpError(res.status, `${res.status} from ${what}: ${(await res.text().catch(() => '')).slice(0, 500)}`);

/** At most one new login in this time after a 401. */
const RELOGIN_GAP_MS = 60_000;

class Client implements UniwarePoster {
  private readonly base: string;
  private token: string | null = null;
  private expires = 0;
  private loggedInAt = 0;
  private loggingIn: Promise<string> | null = null;

  constructor(private readonly cfg: { tenant: string; username: string; password: string }) {
    this.base = tenantBase(cfg.tenant);
  }

  private login(): Promise<string> {
    if (this.token && Date.now() < this.expires - 60_000) return Promise.resolve(this.token);
    this.loggingIn ??= this.freshLogin().finally(() => {
      this.loggingIn = null;
    });
    return this.loggingIn;
  }

  private async freshLogin(): Promise<string> {
    const u = new URL(`${this.base}/oauth/token`);
    for (const [k, v] of Object.entries({ grant_type: 'password', client_id: 'my-trusted-client', username: this.cfg.username, password: this.cfg.password })) {
      u.searchParams.set(k, v);
    }
    const res = await fetch(u, { signal: AbortSignal.timeout(PO_UNIWARE_SYNC.HTTP_TIMEOUT_MS) });
    if (!res.ok) throw new UniwareHttpError(res.status, `Uniware login failed, ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
    const body = (await res.json()) as { access_token: string; expires_in?: number };
    this.token = body.access_token;
    this.loggedInAt = Date.now();
    this.expires = this.loggedInAt + Number(body.expires_in ?? 3600) * 1000;
    return this.token;
  }

  /**
   * Uniware answered 401: it ended the session before the token's own expiry (2026-12-31: every call failed for hours until
   * a restart). True = try the request once more: with a new login, or with the token another caller already renewed. A
   * token refused right after its login is not renewed again (a wrong account must not log in on every call). A 401 is
   * refused before Uniware does anything, so sending a create again cannot make it twice.
   */
  private renew(used: string | null): boolean {
    if (used !== this.token) return true;
    if (Date.now() - this.loggedInAt < RELOGIN_GAP_MS) return false;
    this.token = null;
    return true;
  }

  async post<T extends Record<string, unknown>>(apiPath: string, payload: unknown, facility?: string): Promise<T> {
    let res: Response | undefined;
    let renewed = false;
    for (let attempt = 0; attempt < PO_UNIWARE_SYNC.RETRIES_ON_429; attempt++) {
      const token = await this.login();
      res = await fetch(`${this.base}${apiPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `bearer ${token}`, ...(facility ? { Facility: facility } : {}) },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(PO_UNIWARE_SYNC.HTTP_TIMEOUT_MS),
      });
      if (res.status === 401 && !renewed && this.renew(token)) { renewed = true; continue; }
      if (res.status !== 429) break;
      await sleep(Math.min(2 ** attempt, 60) * 1000);
    }
    if (!res!.ok) throw await failed(res!, apiPath);
    const body = (await res!.json()) as T & { successful?: boolean; errors?: unknown; message?: string };
    if (body.successful === false) {
      // no reason given (errors + message empty, seen live 2026-12-28): keep Uniware's whole answer, never just "null"
      const why = Array.isArray(body.errors) && !body.errors.length ? null : body.errors;
      throw new Error(`${apiPath} refused: ${JSON.stringify(why ?? (body.message || body)).slice(0, 1500)}`);
    }
    return body;
  }
}

let shared: UniwarePoster | null = null;

/** The process-wide client of the sync. Throws when the UNIWARE_* keys are missing. */
export const poUniwareClient = (): UniwarePoster => {
  if (shared) return shared;
  const { username, password } = env.intransit.uniware;
  const tenant = env.intransit.uniware.tenant || env.poUniwareSync.tenantFallback;
  if (!tenant || !username || !password) throw new Error('Uniware is not set up here (UNIWARE_TENANT / UNIWARE_USERNAME / UNIWARE_PASSWORD)');
  shared = new Client({ tenant, username, password });
  return shared;
};

/** Tests swap the client. */
export const setPoUniwareClient = (api: UniwarePoster | null): void => {
  shared = api;
};

/** Uniware said 429 even after the retries: the run stops (the rest next time). */
export const isThrottled = (err: unknown): boolean => err instanceof UniwareHttpError && err.status === 429;

/** Uniware refused (successful: false) but said nothing about why: no errors, no message (seen live 4 times in Dec 2026). */
export const refusedWithoutReason = (err: unknown): boolean =>
  err instanceof Error && !(err instanceof UniwareHttpError) && / refused: (?:null|\{)/.test(err.message);

/** The messages of a refusal (successful: false), or null for any other error (HTTP, network, timeout). */
export const refusalMessages = (err: unknown): string[] | null => {
  if (!(err instanceof Error) || err instanceof UniwareHttpError) return null;
  const marker = ' refused: ';
  const i = err.message.indexOf(marker);
  if (i < 0) return null;
  const raw = err.message.slice(i + marker.length);
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return [raw];
  }
  if (!Array.isArray(list)) return [typeof list === 'string' ? list : JSON.stringify(list)];
  return (list as Record<string, unknown>[]).map((e) => [e?.message, e?.description].filter((x) => typeof x === 'string' && x).join(': '));
};
