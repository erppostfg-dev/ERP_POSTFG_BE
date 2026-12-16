import { env } from '../../../config/env';
import { D2C_INVOICE_DOCS } from '../../../constants';
import { tenantBase } from '../../intransit/sources/uniware';

/*
 * Uniware PO documents, plain fetch (ported from pre-FG lib/uniware/document.ts, measured against prod 2026-09-01):
 *   1. mint  POST <tenant>/data/document/auth/details/get { identifier }  with the WEB LOGIN cookie (the REST bearer
 *            gets 500, nobody 401). Answers token + checksum + the document host. The only step that needs the cookie
 *            and the only one that tells the login has died.
 *   2. list / upload / acknowledge on that host with token + checksum alone.
 * SECURITY: the cookie, token and checksum are never logged, returned or put in an error text (errors name the step
 * and the HTTP status only).
 */

const P = D2C_INVOICE_DOCS.PATH;

/** The saved login is missing or Uniware no longer takes it: someone must press Connect Uniware. */
export class UniwareSessionStale extends Error {
  /** obtainedAt of the saved login that was used (2026-12-14): only that login is marked stale, never a newer Connect. */
  obtainedAt?: string | null;

  constructor(message = 'the saved Uniware login expired: press Connect Uniware on D2C Transfers', obtainedAt?: string | null) {
    super(message);
    this.name = 'UniwareSessionStale';
    this.obtainedAt = obtainedAt;
  }
}

/** Uniware answered 429 (or, at the document login, 5xx: busy, not a dead login). */
export class UniwareDocsThrottled extends Error {}

export interface DocCapability { identifier: string; token: string; checksum: string; docsHost: string }
export interface UniwareDocument { fileName: string; created: string | null }

export const tenantUrl = (): string => tenantBase(env.intransit.uniware.tenant ?? '');
/** The tenant's host name (the only host whose cookies are taken). */
export const tenantHost = (): string => new URL(tenantUrl()).host;

const timeout = () => AbortSignal.timeout(D2C_INVOICE_DOCS.TIMEOUT_MS);
const throttled = (status: number, step: string) => {
  if (status === 429) throw new UniwareDocsThrottled(`Uniware answered 429 at ${step}`);
};

/** What the HTTP status of a mint says before its body (pure, tested): 429 / 5xx busy, a redirect = the sign-in page. */
export const mintStatusOf = (status: number): 'busy' | 'stale' | null => {
  if (status === 429 || status >= 500) return 'busy';
  if (status >= 300 && status < 400) return 'stale';
  return null;
};

interface MintAnswer { successful?: boolean; token?: string; checksum?: string; url?: string; identifier?: string; errors?: { message?: string }[] }

/** What a mint answer means (pure, tested). */
export const capabilityOf = (status: number, text: string, identifier: string): DocCapability => {
  let d: MintAnswer;
  try {
    d = JSON.parse(text) as MintAnswer;
  } catch {
    // the sign-in page instead of JSON = not logged in
    throw new UniwareSessionStale();
  }
  if (!d.successful) {
    const msg = (d.errors ?? []).map((e) => e.message).filter(Boolean).join('; ');
    if (status === 401 || /USER_NOT_LOGGED_IN/i.test(msg)) throw new UniwareSessionStale();
    throw new Error(`document login for ${identifier} refused: ${msg.slice(0, 200) || `HTTP ${status}`}`);
  }
  if (!d.token || !d.checksum || !d.url || !d.identifier) throw new Error(`document login for ${identifier} answered without a capability`);
  return { identifier: d.identifier, token: d.token, checksum: d.checksum, docsHost: d.url.replace(/\/+$/, '') };
};

export const mintWithCookie = async (cookie: string, identifier: string): Promise<DocCapability> => {
  const res = await fetch(`${tenantUrl()}${P.AUTH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie },
    body: JSON.stringify({ identifier }),
    signal: timeout(),
    redirect: 'manual',
  });
  const k = mintStatusOf(res.status);
  if (k === 'busy') throw new UniwareDocsThrottled(`Uniware answered ${res.status} at document login`);
  // a redirect = sent to the sign-in page
  if (k === 'stale') throw new UniwareSessionStale();
  return capabilityOf(res.status, await res.text(), identifier);
};

/** Does this cookie hold a live Uniware login? (mint on an identifier no PO uses) */
export const cookieWorks = async (cookie: string): Promise<boolean> => {
  try {
    await mintWithCookie(cookie, D2C_INVOICE_DOCS.HEALTHCHECK_ID);
    return true;
  } catch {
    return false;
  }
};

/** Uniware's own reason from an error answer: only message-like fields (never the request, token or checksum). */
const uniwareSays = (data: unknown): string => {
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  const errs = Array.isArray(d.errors) ? (d.errors as Record<string, unknown>[]) : [];
  const parts = [d.message, d.error, d.description, ...errs.flatMap((e) => [e.code, e.message, e.description])]
    .filter((x) => (typeof x === 'string' && x.trim()) || typeof x === 'number').map(String);
  const text = parts.join('; ').replace(/(token|checksum)=[^&\s;]+/gi, '$1=***').slice(0, 200);
  return text ? `: ${text}` : `; keys ${JSON.stringify(Object.keys(d).slice(0, 10))}`;
};

const docsQuery = (cap: DocCapability, extra: Record<string, string> = {}) => new URLSearchParams({
  identifier: cap.identifier,
  token: cap.token,
  checksum: cap.checksum,
  ...(env.d2c.invoiceAttach.webUser ? { username: env.d2c.invoiceAttach.webUser } : {}),
  ...extra,
});

export const listDocuments = async (cap: DocCapability): Promise<UniwareDocument[]> => {
  const res = await fetch(`${cap.docsHost}${P.LIST}?${docsQuery(cap).toString()}`, { signal: timeout() });
  throttled(res.status, 'document list');
  const data: unknown = await res.json().catch(() => undefined);
  if (data === null) return [];
  if (!Array.isArray(data)) throw new Error(`document list of ${cap.identifier}: not a list (HTTP ${res.status}${uniwareSays(data)})`);
  return (data as Record<string, unknown>[])
    .map((d) => ({ fileName: typeof d.fileName === 'string' ? d.fileName : '', created: typeof d.created === 'string' ? d.created : null }))
    .filter((d) => d.fileName);
};

export type UploadLinkAnswer = { preSignedUploadUrl?: unknown; message?: unknown; errors?: { code?: number; message?: string; description?: string }[] } | null;

/** The upload link answer: a link, 'exists' (code 1003 / DOCUMENT_ALREADY_EXIST = already on the PO), or why not. */
export const uploadLinkOf = (a: UploadLinkAnswer): { url: string } | { exists: true } | { refused: string } => {
  if (typeof a?.preSignedUploadUrl === 'string' && a.preSignedUploadUrl) return { url: a.preSignedUploadUrl };
  if ((a?.errors ?? []).some((e) => e.code === 1003 || /DOCUMENT_ALREADY_EXIST/i.test(e.message ?? ''))) return { exists: true };
  const why = [a?.message, ...(a?.errors ?? []).map((e) => [e.code, e.message, e.description].filter(Boolean).join(' '))]
    .filter((x): x is string => typeof x === 'string' && !!x.trim()).join('; ');
  return { refused: why.slice(0, 300) || 'no reason given' };
};

/** Puts one file on the PO. true = uploaded, false = a file of that name was already there. */
export const uploadDocument = async (cap: DocCapability, fileName: string, body: Buffer, contentType = 'application/pdf'): Promise<boolean> => {
  if (body.length > D2C_INVOICE_DOCS.MAX_BYTES) throw new Error(`${fileName} is ${body.length} bytes; Uniware takes at most ${D2C_INVOICE_DOCS.MAX_BYTES}`);
  const q = docsQuery(cap, { filename: fileName, maxFileSize: '2' }).toString();
  const r1 = await fetch(`${cap.docsHost}${P.UPLOAD}?${q}`, { signal: timeout() });
  throttled(r1.status, 'upload link');
  const link = uploadLinkOf(await r1.json().catch(() => null) as UploadLinkAnswer);
  if ('exists' in link) return false;
  if ('refused' in link) throw new Error(`Uniware refused the upload link for ${fileName}: ${link.refused}`);
  const put = await fetch(link.url, { method: 'PUT', body: new Uint8Array(body), headers: { 'Content-Type': contentType }, signal: timeout() });
  if (!put.ok) throw new Error(`upload of ${fileName}: HTTP ${put.status}`);
  const ack = await fetch(`${cap.docsHost}${P.UPLOAD_ACK}?${q}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: timeout() });
  throttled(ack.status, 'upload acknowledge');
  const a = await ack.json().catch(() => null) as { successful?: boolean } | null;
  if (!a?.successful) throw new Error(`upload acknowledge of ${fileName} failed (HTTP ${ack.status})`);
  return true;
};
