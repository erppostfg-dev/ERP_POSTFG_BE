import { env } from '../../config/env';
import { REPUNCH_ENGINE_TEXT as T, REPUNCH_FACILITY_CODES, REPUNCH_UC_CLIENT as C } from '../../constants/d2c-repunch';
import { createFailureBody, isSecurityBlock } from './rules';

/*
 * Uniware client for D2C Repunching (2026-12-17, port of Abhiraj's uc_client.py). Own client, own login (his, from SSM:
 * D2C_REPUNCH_UNIWARE_*), separate from the channel PO sync's. Rules kept from his measurements:
 *   - one call at a time, at most one every GAP_MS for the whole server (preflight + runs share the gate);
 *   - a 403 whose body is the firewall page = a block: every later call refuses at once (WafBlocked) for 15 min, doubling
 *     to 60 min per repeat; a clean call clears the streak;
 *   - a JSON 403 on saleorder/get = wrong Facility header: the facilities are tried in turn, the one that worked first;
 *   - saleOrder/search is eventually consistent (a new order may be missing), saleorder/get is not: a "missing" is
 *     confirmed with get, and a duplicate code on create is verified with get;
 *   - create is judged from the BODY (Uniware answers its refusals in a 200), and is refused here unless
 *     D2C_REPUNCH_CREATE_ENABLED=true (never on a laptop).
 * The username / password travel in the login query (Uniware's way): that URL and the password are never logged.
 */

export class WafBlocked extends Error { name = 'WafBlocked'; }
export class UcAuthError extends Error { name = 'UcAuthError'; }
export class CreateDisabled extends Error { name = 'CreateDisabled'; }

type Obj = Record<string, unknown>;
export interface CreateResult { ok: boolean; fail: string | null; parsed: unknown }

/** What the engine needs (a fake in tests: setRepunchClient). */
export interface RepunchUc {
  search(displayOrderCode: string): Promise<Obj[]>;
  get(saleOrderCode: string): Promise<Obj | null>;
  create(payload: unknown): Promise<CreateResult>;
  wafWaitSeconds(): number;
  calls(): number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const baseOf = (raw: string): string => {
  let host = raw.trim();
  if (host.includes('://')) host = host.split('://', 2)[1];
  host = host.split('/', 1)[0];
  return host.includes('.') ? `https://${host}` : `https://${host}.unicommerce.com`;
};

const redact = (s: string, secret: string): string => (secret ? s.split(secret).join('***') : s);

class UcClient implements RepunchUc {
  private readonly base: string;
  private token: string | null = null;
  private tokenAt = 0;
  private gate: Promise<void> = Promise.resolve();
  private last = 0;
  private wafUntil = 0;
  private wafStrikes = 0;
  private facility: string | undefined | null = null; // null = none proven yet; undefined = works with no header
  private n = 0;

  constructor(private readonly cfg: { baseUrl: string; username: string; password: string }) {
    this.base = baseOf(cfg.baseUrl);
  }

  calls(): number { return this.n; }
  wafWaitSeconds(): number { return Math.max(0, Math.ceil((this.wafUntil - Date.now()) / 1000)); }

  /** One global slot: wait for the previous caller, then the gap. Refuses at once during a firewall pause. */
  private pace(): Promise<void> {
    const mine = this.gate.then(async () => {
      if (this.wafUntil > Date.now()) throw new WafBlocked(T.WAF(this.wafWaitSeconds()));
      const wait = C.GAP_MS - (Date.now() - this.last);
      if (wait > 0) await sleep(wait);
      this.last = Date.now();
      this.n += 1;
    });
    this.gate = mine.catch(() => undefined);
    return mine;
  }

  private noteWaf(): void {
    this.wafStrikes += 1;
    this.wafUntil = Date.now() + Math.min(C.WAF_PAUSE_MS * 2 ** (this.wafStrikes - 1), C.WAF_PAUSE_MAX_MS);
  }

  private async login(force = false): Promise<string> {
    if (this.token && !force && Date.now() - this.tokenAt < C.TOKEN_REFRESH_MS) return this.token;
    const u = new URL(`${this.base}/oauth/token`);
    for (const [k, v] of Object.entries({ grant_type: 'password', client_id: 'my-trusted-client', username: this.cfg.username, password: this.cfg.password })) u.searchParams.set(k, v);
    let res: Response;
    try {
      res = await fetch(u, { signal: AbortSignal.timeout(C.HTTP_TIMEOUT_MS) });
    } catch (e) {
      throw new UcAuthError(redact(`could not reach ${this.base}: ${e instanceof Error ? e.message : String(e)}`, this.cfg.password));
    }
    if (!res.ok) throw new UcAuthError(redact(`Uniware login failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`, this.cfg.password));
    const body = (await res.json()) as { access_token?: string };
    if (!body.access_token) throw new UcAuthError('Uniware login answered without a token');
    this.token = body.access_token;
    this.tokenAt = Date.now();
    return this.token;
  }

  /** -> { status, text }; throws WafBlocked / UcAuthError / network after the retries. */
  private async post(path: string, body: unknown, facility?: string, retries: number = C.RETRIES): Promise<{ status: number; text: string }> {
    for (let attempt = 0; ; attempt++) {
      await this.pace();
      let res: Response;
      try {
        res = await fetch(`${this.base}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `bearer ${await this.login()}`, ...(facility ? { Facility: facility } : {}) },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(C.HTTP_TIMEOUT_MS),
        });
      } catch (e) {
        if (attempt < retries) { await sleep(2000 * (attempt + 1)); continue; }
        const err = new Error(`network: ${e instanceof Error ? e.message : String(e)}`);
        (err as Error & { cause?: unknown }).cause = e;
        throw err;
      }
      const text = await res.text().catch(() => '');
      if (res.status === 401) {
        await this.login(true);
        if (attempt < retries) continue;
        throw new UcAuthError('401 after a fresh Uniware login');
      }
      if (res.status === 403) {
        if (isSecurityBlock(text)) { this.noteWaf(); throw new WafBlocked(T.WAF(this.wafWaitSeconds())); }
        return { status: 403, text };
      }
      if (res.status === 429 && attempt < retries) { await sleep(Math.min(15_000 * 2 ** attempt, 60_000)); continue; }
      this.wafStrikes = 0;
      return { status: res.status, text };
    }
  }

  async search(displayOrderCode: string): Promise<Obj[]> {
    const r = await this.post(C.SEARCH, { displayOrderCode });
    if (r.status !== 200) return [];
    try {
      const d = JSON.parse(r.text) as { successful?: boolean; elements?: unknown };
      return d.successful && Array.isArray(d.elements) ? d.elements.filter(isObj) : [];
    } catch { return []; }
  }

  async get(saleOrderCode: string): Promise<Obj | null> {
    const tries: (string | undefined)[] = [];
    if (this.facility !== null) tries.push(this.facility);
    if (!tries.includes(undefined)) tries.push(undefined);
    for (const f of REPUNCH_FACILITY_CODES) if (!tries.includes(f)) tries.push(f);
    for (const fac of tries) {
      let r: { status: number; text: string };
      try {
        r = await this.post(C.GET, { code: saleOrderCode }, fac, 0);
      } catch (e) {
        if (e instanceof WafBlocked || e instanceof UcAuthError) throw e;
        continue;
      }
      if (r.status !== 200) continue;
      try {
        const d = JSON.parse(r.text) as { successful?: boolean; saleOrderDTO?: unknown };
        if (d.successful && isObj(d.saleOrderDTO)) { this.facility = fac; return d.saleOrderDTO; }
      } catch { /* next facility */ }
    }
    return null;
  }

  async create(payload: unknown): Promise<CreateResult> {
    if (!env.d2cRepunch.createEnabled) throw new CreateDisabled(T.CREATE_OFF);
    const r = await this.post(C.CREATE, payload);
    let parsed: unknown = null;
    try { parsed = JSON.parse(r.text); } catch { /* body kept as text */ }
    const fail = createFailureBody(r.status, r.text);
    return { ok: fail === null, fail, parsed };
  }
}

let client: RepunchUc | null = null;
let fake: RepunchUc | null = null;

export const repunchUcConfigured = (): boolean => !!fake || !!(env.d2cRepunch.uniware.baseUrl && env.d2cRepunch.uniware.username && env.d2cRepunch.uniware.password);

/** The one shared client (the pacing gate must be shared). Throws UcAuthError when the login is not set. */
export const repunchUc = (): RepunchUc => {
  if (fake) return fake;
  if (!repunchUcConfigured()) throw new UcAuthError(T.NO_LOGIN);
  client ??= new UcClient(env.d2cRepunch.uniware);
  return client;
};

/** Tests only: a fake Uniware (null = back to the real one). */
export const setRepunchClient = (c: RepunchUc | null): void => { fake = c; };
