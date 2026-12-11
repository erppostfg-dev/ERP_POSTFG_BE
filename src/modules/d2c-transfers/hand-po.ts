import { EntityManager } from 'typeorm';
import { AppDataSource } from '../../config/data-source';
import { D2C_HAND_PO, D2C_PACKAGE_STATUS, D2C_PO_STATUS, D2C_REQUEST_STATE, D2C_STATE_KEY, isOwnD2cCode, TABLES } from '../../constants';
import { jsonOf } from './settings';
import { errorText, getPurchaseOrder, PoDetail, UniwarePoster } from './uniware-transfers';

/*
 * Inward POs made by hand in Uniware (user, 2026-12-11). Ops often make a transfer's inward PO themselves in Uniware;
 * the tool must then not make a second one. Before creating, it looks at the receiving facility's POs for one whose
 * ReferenceNo / ReferenceOrder holds the transfer's Reference ID, an invoice number of the transfer or its SO code:
 *   - one not cancelled, for this invoice (or for the transfer, which has just one package) -> linked to the invoice
 *     (inward PO state created: its GRN is followed like the tool's own), nothing created;
 *   - one for the transfer but 2+ packages (cannot tell which) -> every waiting package held, the reason names it;
 *   - only cancelled ones -> held: "check before making a new one".
 * Uniware's PO list takes no filter (only { }: every code of the facility, oldest first), so the sync keeps an index
 * per receiving facility in app_state (d2c:hand-po:<facility>, written only by the sync, under its lock) of the POs of
 * the last LOOK_BACK_DAYS; Create reads that index plus the POs made since the last sync (read live), and reads the
 * matched POs again before acting. The tool's own POs (<SO code>-<n>) are never in it.
 */

const R = D2C_REQUEST_STATE;
const CANCELLED = D2C_PO_STATUS.CANCELLED;

/** A PO made by hand, as kept in the index. refs = its ReferenceNo / ReferenceOrder (lower case, trimmed). */
export interface HandPo { code: string; status: string; refs: string[]; created: string | null; checkedAt: string }

/** One receiving facility. newest / oldest = the newest / oldest code read; done = read back to the look-back day. */
export interface HandIndex { newest: string | null; oldest: string | null; done: boolean; pos: HandPo[]; at: string | null }

const EMPTY: HandIndex = { newest: null, oldest: null, done: false, pos: [], at: null };

export const refKey = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase();

export const handPoOf = (d: PoDetail, at: Date): HandPo => ({
  code: d.code, status: (d.status || '').toUpperCase(), created: d.created ?? null, checkedAt: at.toISOString(),
  refs: [...new Set(Object.values(d.fields).map(refKey).filter(Boolean))],
});

// ---- the decision (pure) ---------------------------------------------------------------------------------------------

export interface HandInvoice {
  id: string; nos: (string | null | undefined)[]; packageStatus: string | null; inwardPoState: string | null; inwardPoCode: string | null;
}
export interface HandTransfer { reference: string | null; soCode: string | null; invoices: HandInvoice[] }
export type HandDecision =
  | { kind: 'link'; code: string; status: string; by: 'invoice' | 'reference' }
  | { kind: 'block'; reason: string; codes: string[] };

/** A package still waiting for an inward PO (not cancelled; none made, or the last request failed). */
export const isWaitingPackage = (i: Pick<HandInvoice, 'packageStatus' | 'inwardPoState'>): boolean =>
  i.packageStatus !== D2C_PACKAGE_STATUS.CANCELLED && (i.inwardPoState === null || i.inwardPoState === R.FAILED);

/** The POs that name this transfer (Reference ID, SO code or an invoice number), the tool's own left out. */
export const matchingPos = (t: HandTransfer, pos: HandPo[]): HandPo[] => {
  const keys = new Set([t.reference, t.soCode, ...t.invoices.flatMap((i) => i.nos)].map(refKey).filter(Boolean));
  return pos.filter((p) => !isOwnD2cCode(p.code) && p.refs.some((r) => keys.has(r)));
};

const list = (ps: HandPo[]) => ps.map((p) => p.code).join(', ');

/**
 * What to do for each waiting package of a transfer (no entry = nothing found: the tool may create). `taken` = codes
 * (lower case) already on an invoice of any transfer: never linked twice.
 */
export const handPoDecisions = (t: HandTransfer, pos: HandPo[], taken: Set<string>): Map<string, HandDecision> => {
  const out = new Map<string, HandDecision>();
  const waiting = t.invoices.filter(isWaitingPackage);
  if (!waiting.length) return out;
  const usable = matchingPos(t, pos).filter((p) => !taken.has(refKey(p.code)));
  if (!usable.length) return out;
  const allNos = new Set(t.invoices.flatMap((i) => i.nos).map(refKey).filter(Boolean));
  const tKeys = new Set([t.reference, t.soCode].map(refKey).filter(Boolean));
  // for the transfer, not for one of its invoices
  const general = usable.filter((p) => p.refs.some((r) => tKeys.has(r)) && !p.refs.some((r) => allNos.has(r)));
  const live = (ps: HandPo[]) => ps.filter((p) => p.status !== CANCELLED);
  const packages = t.invoices.filter((i) => i.packageStatus !== D2C_PACKAGE_STATUS.CANCELLED).length;
  for (const i of waiting) {
    const nos = new Set(i.nos.map(refKey).filter(Boolean));
    const specific = usable.filter((p) => p.refs.some((r) => nos.has(r)));
    const ls = live(specific);
    const lg = live(general);
    if (ls.length === 1) out.set(i.id, { kind: 'link', code: ls[0].code, status: ls[0].status, by: 'invoice' });
    else if (ls.length > 1) {
      out.set(i.id, { kind: 'block', codes: ls.map((p) => p.code), reason: `inward POs ${list(ls)} made by hand in Uniware all name this invoice: type the right one in PO Number (Inward - CWH)` });
    } else if (lg.length === 1 && packages === 1) out.set(i.id, { kind: 'link', code: lg[0].code, status: lg[0].status, by: 'reference' });
    else if (lg.length) {
      out.set(i.id, {
        kind: 'block', codes: lg.map((p) => p.code),
        reason: `inward PO ${list(lg)} made by hand in Uniware for this transfer (Reference ID / SO code): check which package it covers and type it in PO Number (Inward - CWH)`,
      });
    } else {
      const dead = [...specific, ...general].filter((p) => p.status === CANCELLED);
      if (dead.length) out.set(i.id, { kind: 'block', codes: dead.map((p) => p.code), reason: `inward PO ${list(dead)} made by hand was cancelled in Uniware: check before making a new one` });
    }
  }
  return out;
};

// ---- the index (app_state, one row per facility) ---------------------------------------------------------------------

const keyOf = (facility: string) => `${D2C_STATE_KEY.HAND_PO_PREFIX}${facility}`.slice(0, 100);

export const readHandIndex = async (facility: string, m?: EntityManager): Promise<HandIndex | null> => {
  const [row] = await (m ?? AppDataSource.manager).query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [keyOf(facility)]);
  return row ? { ...EMPTY, ...jsonOf<Partial<HandIndex>>(row.value, {}) } : null;
};

export const saveHandIndex = (facility: string, idx: HandIndex) => AppDataSource.query(
  `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), NOW())
   ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
  [keyOf(facility), JSON.stringify(idx)],
);

/** Every PO code of the facility, oldest first (Uniware takes no filter). */
export const listPoCodes = async (api: UniwarePoster, facility: string): Promise<string[]> => {
  const r = await api.post<{ purchaseOrderCodes?: unknown }>(D2C_HAND_PO.LIST, {}, facility);
  return Array.isArray(r?.purchaseOrderCodes) ? r.purchaseOrderCodes.map(String) : [];
};

const cutoffOf = (now: Date) => now.getTime() - (D2C_HAND_PO.LOOK_BACK_DAYS + D2C_HAND_PO.SLACK_DAYS) * 864e5;

/** Upsert by code; drop POs older than the look-back; keep the newest KEEP. */
export const mergePos = (pos: HandPo[], add: HandPo[], now: Date): HandPo[] => {
  const by = new Map(pos.map((p) => [p.code, p]));
  for (const p of add) by.set(p.code, p);
  const cut = cutoffOf(now);
  return [...by.values()].filter((p) => !p.created || Date.parse(p.created) >= cut).slice(-D2C_HAND_PO.KEEP);
};

export interface RefreshBudget { left: number; read: number }

/**
 * The sync's refresh of one facility (single writer: under the sync lock): the POs made since the last run, then (until
 * done) further back until one older than the look-back. Each detail read counts against `budget`; progress is saved
 * even when a read fails (the error is thrown after).
 */
export const refreshHandIndex = async (
  api: UniwarePoster, facility: string, budget: RefreshBudget, now: Date, pause: () => Promise<void>,
): Promise<HandIndex> => {
  const codes = await listPoCodes(api, facility);
  let idx = (await readHandIndex(facility)) ?? { ...EMPTY };
  if (idx.newest && !codes.includes(idx.newest)) idx = { ...EMPTY };
  const cut = cutoffOf(now);
  const found: HandPo[] = [];
  const read = async (code: string): Promise<PoDetail | null> => {
    budget.left -= 1;
    budget.read += 1;
    const { po } = await getPurchaseOrder(api, code, facility);
    await pause();
    return po;
  };
  const keep = (po: PoDetail | null) => {
    if (!po) return;
    const h = handPoOf(po, now);
    if (h.refs.length) found.push(h);
  };
  try {
    if (!idx.newest) {
      idx = { ...EMPTY, newest: codes.at(-1) ?? null, done: codes.length === 0 };
    } else {
      // made since the last run (oldest first, so newest only moves forward)
      for (const code of codes.slice(codes.lastIndexOf(idx.newest) + 1)) {
        if (budget.left <= 0) break;
        if (!isOwnD2cCode(code)) keep(await read(code));
        idx.newest = code;
      }
    }
    if (!idx.done) {
      let b = idx.oldest ? codes.lastIndexOf(idx.oldest) - 1 : codes.lastIndexOf(idx.newest as string);
      if (idx.oldest && b < -1) b = -1;
      for (; b >= 0; b--) {
        if (budget.left <= 0) break;
        const code = codes[b];
        if (!isOwnD2cCode(code)) {
          const po = await read(code);
          if (po?.created && Date.parse(po.created) < cut) {
            idx.done = true;
            break;
          }
          keep(po);
        }
        idx.oldest = code;
      }
      if (b < 0) idx.done = true;
    }
  } finally {
    idx = { ...idx, pos: mergePos(idx.pos, found, now), at: now.toISOString() };
    await saveHandIndex(facility, idx);
  }
  return idx;
};

/** Read the given POs again (status may have changed); unknown codes are dropped. */
export const recheckPos = async (api: UniwarePoster, facility: string, ps: HandPo[], now: Date, pause: () => Promise<void>): Promise<{ fresh: HandPo[]; gone: string[] }> => {
  const fresh: HandPo[] = [];
  const gone: string[] = [];
  for (const p of ps) {
    const { po } = await getPurchaseOrder(api, p.code, facility);
    if (po) fresh.push(handPoOf(po, now));
    else gone.push(p.code);
    await pause();
  }
  return { fresh, gone };
};

// ---- Create: index + the POs made since the last sync ---------------------------------------------------------------

export type HandPosResult = { pos: HandPo[] } | { skip: string };

const notChecked = (facility: string) => `not yet checked for inward POs made by hand at ${facility}: wait for the next sync (or press Sync now), then create`;

/**
 * One Create job / automatic run: the POs made by hand at a facility (index + the ones made since the sync, read live),
 * listed once per facility per MEMO_MS. A facility with no PO at all needs no index.
 */
export class HandPoLookup {
  private memo = new Map<string, { at: number; p: Promise<HandPosResult> }>();

  constructor(private api: UniwarePoster, private pause: () => Promise<void> = () => Promise.resolve()) {}

  posFor(facility: string): Promise<HandPosResult> {
    const hit = this.memo.get(facility);
    if (hit && Date.now() - hit.at < D2C_HAND_PO.MEMO_MS) return hit.p;
    const p = this.load(facility);
    this.memo.set(facility, { at: Date.now(), p });
    return p;
  }

  /** The matched POs read again just before acting (a cancelled one must not be linked). */
  async fresh(facility: string, ps: HandPo[]): Promise<HandPosResult> {
    try {
      const live = ps.filter((p) => p.status !== CANCELLED);
      const { fresh } = await recheckPos(this.api, facility, live, new Date(), this.pause);
      return { pos: [...ps.filter((p) => p.status === CANCELLED), ...fresh] };
    } catch (err) {
      return { skip: `could not check Uniware for an inward PO made by hand: ${errorText(err)}` };
    }
  }

  private async load(facility: string): Promise<HandPosResult> {
    try {
      const codes = await listPoCodes(this.api, facility);
      if (!codes.length) return { pos: [] };
      const idx = await readHandIndex(facility);
      if (!idx || !idx.done || !idx.newest) return { skip: notChecked(facility) };
      const at = codes.lastIndexOf(idx.newest);
      if (at < 0) return { skip: notChecked(facility) };
      const tail = codes.slice(at + 1).filter((c) => !isOwnD2cCode(c));
      if (tail.length > D2C_HAND_PO.TAIL_MAX) return { skip: `${tail.length} new POs at ${facility} since the last sync: wait for the next sync, then create` };
      const now = new Date();
      const add: HandPo[] = [];
      for (const code of tail) {
        const { po } = await getPurchaseOrder(this.api, code, facility);
        if (po) add.push(handPoOf(po, now));
        await this.pause();
      }
      return { pos: mergePos(idx.pos, add.filter((p) => p.refs.length), now) };
    } catch (err) {
      return { skip: `could not check Uniware for an inward PO made by hand: ${errorText(err)}` };
    }
  }
}
