import { AppDataSource } from '../../config/data-source';
import { env } from '../../config/env';
import { D2C_HAND_PO, D2C_PACKAGE_STATUS, D2C_PO_STATUS, D2C_REQUEST_STATE, D2C_STATE_KEY, D2C_SYNC, isOwnD2cCode, TABLES } from '../../constants';
import { LOG_SOURCE } from '../../constants/logging';
import { log } from '../../utils/logger';
import { sleep } from '../intransit/sources/http';
import { currentLiveMode } from './auto-mode';
import { sendD2cAutoMail } from './d2c-mail';
import { HandIndex, HandInvoice, HandPo, HandTransfer, isWaitingPackage, matchingPos, recheckPos, refKey } from './hand-po';
import { jsonOf } from './settings';
import { errorText, getPurchaseOrder, UniwarePoster } from './uniware-transfers';

/*
 * Two live inward POs for one package (user, 2026-12-14): the tool made its inward PO (<SO code>-<n>) and someone also
 * made one by hand in Uniware (found in the hand-made PO index by the invoice number, or by the Reference ID / SO code
 * for a one-package transfer). Uniware then expects the goods twice: one must be cancelled in Uniware (by a person; the
 * tool never cancels). The sync (under its lock, full runs only) keeps the cases in app_state 'd2c:po-duplicates':
 * a new case is read again in Uniware first (both POs found, neither cancelled), an open one again after RECHECK_MIN;
 * it resolves when one PO is cancelled / gone, the package is cancelled, the invoice no longer holds the tool's code
 * or the hand-made PO got linked to an invoice. Mails (D2C_AUTO_UNIWARE, only where the auto inward guard is live):
 * the old backlog as ONE mail once every watched facility's index is complete, then one mail per new case. Only a PO
 * naming the invoice number is mailed; one naming only the transfer (Reference ID / SO code) is "ambiguous": page
 * only, never mailed, whatever the package count (2026-12-14: avoid false alarms).
 * Uniware is only read here (purchaseOrder get); a Uniware error stops the step, never the sync.
 */

const R = D2C_REQUEST_STATE;
const CANCELLED = D2C_PO_STATUS.CANCELLED;
const DUP = D2C_HAND_PO.DUP;
const LOG = '[d2c-po-duplicates]';

export interface DupInvoice extends HandInvoice {
  packageCode: string; receiving: string | null; inwardPoStatus: string | null; requestedAt: string | null; invoiceNo: string | null;
}
export interface DupTransfer extends HandTransfer { uid: string; transferCode: string; invoices: DupInvoice[] }

export interface DupCase {
  key: string; invoiceId: string; uid: string; transferCode: string; invoiceNo: string | null; packageCode: string; receiving: string | null;
  ownCode: string; handCode: string; handStatus: string; by: 'invoice' | 'reference'; ambiguous: boolean;
  firstSeenAt: string; checkedAt: string; mailedAt: string | null; resolvedAt: string | null; resolvedHow: string | null;
}
export type DupFind = Omit<DupCase, 'firstSeenAt' | 'checkedAt' | 'mailedAt' | 'resolvedAt' | 'resolvedHow'>;
export interface DupRecord { cases: Record<string, DupCase>; backlogMailedAt: string | null }

const EMPTY: DupRecord = { cases: {}, backlogMailedAt: null };

export const dupKey = (ownCode: string, handCode: string): string => `${ownCode.trim().toLowerCase()}|${handCode.trim().toLowerCase()}`;

// ---- the rules (pure, tested) ----------------------------------------------------------------------------------------

/** An inward PO the tool made for this package and that still stands. */
const isOwnLive = (i: DupInvoice): boolean => i.inwardPoState === R.CREATED && !!i.inwardPoCode && isOwnD2cCode(i.inwardPoCode) && !!i.requestedAt
  && i.packageStatus !== D2C_PACKAGE_STATUS.CANCELLED && (i.inwardPoStatus ?? '').toUpperCase() !== CANCELLED;

/**
 * The packages of one transfer with the tool's inward PO AND a live hand-made one. `pos` = the receiving facility's
 * hand-made POs, `taken` = codes (lower case) already on an invoice (linked: not a second PO).
 */
export const duplicatesOf = (t: DupTransfer, pos: HandPo[], taken: Set<string>): DupFind[] => {
  const own = t.invoices.filter(isOwnLive);
  if (!own.length) return [];
  const hand = matchingPos(t, pos).filter((p) => p.status !== CANCELLED && !taken.has(refKey(p.code)));
  const packages = t.invoices.filter((i) => i.packageStatus !== D2C_PACKAGE_STATUS.CANCELLED).length;
  const waitingAny = t.invoices.some(isWaitingPackage);
  const out: DupFind[] = [];
  const add = (i: DupInvoice, p: HandPo, by: 'invoice' | 'reference', ambiguous: boolean) => out.push({
    key: dupKey(i.inwardPoCode as string, p.code), invoiceId: i.id, uid: t.uid, transferCode: t.transferCode, invoiceNo: i.invoiceNo, packageCode: i.packageCode,
    receiving: i.receiving, ownCode: i.inwardPoCode as string, handCode: p.code, handStatus: p.status, by, ambiguous,
  });
  for (const p of hand) {
    const named = t.invoices.filter((i) => i.nos.some((n) => refKey(n) && p.refs.includes(refKey(n))));
    if (named.length) {
      // a PO naming a waiting package's invoice is the hand-made PO step's (linked / held there): no case
      for (const i of named) if (own.includes(i)) add(i, p, 'invoice', false);
      continue;
    }
    // names the transfer only (Reference ID / SO code)
    // page only (ambiguous), never mailed: one Reference ID covers every package of the transfer
    if (packages === 1 && own.length === 1) add(own[0], p, 'reference', true);
    else if (!waitingAny) for (const i of own) add(i, p, 'reference', true);
  }
  return out;
};

/** Facts of an open case's invoice from the database (null = row gone). */
export interface DupDbFact { code: string | null; state: string | null; packageStatus: string | null }
/** A Uniware read of both POs: null = both found and live, else why the case is over. */
export interface DupCheck { dead: string | null; handStatus: string | null }

/** Why an open case is over by the database alone, or null. */
export const dbResolution = (c: Pick<DupCase, 'invoiceId' | 'ownCode' | 'handCode'>, facts: Map<string, DupDbFact>, takenHand: Set<string>): string | null => {
  const f = facts.get(c.invoiceId);
  if (!f || f.state !== R.CREATED || refKey(f.code) !== refKey(c.ownCode)) return `the invoice no longer holds the tool's inward PO ${c.ownCode}`;
  if (f.packageStatus === D2C_PACKAGE_STATUS.CANCELLED) return 'package cancelled';
  if (takenHand.has(refKey(c.handCode))) return `${c.handCode} is now linked to an invoice`;
  return null;
};

/**
 * The record after a run (pure, tested). A key never seen comes in only through `verified` (read in Uniware this run;
 * a dead one is stored resolved so it is not read again); a key in the record (open or resolved) is never new again.
 * Open cases resolve by the database (`facts`, `takenHand`) or by a Uniware read (`rechecked`). Resolved cases older than
 * KEEP_RESOLVED_DAYS are dropped.
 */
export const mergeCases = (
  rec: DupRecord, finds: DupFind[], verified: Map<string, DupCheck>, facts: Map<string, DupDbFact>, takenHand: Set<string>, rechecked: Map<string, DupCheck>, now: Date,
): { rec: DupRecord; added: DupCase[]; resolved: DupCase[] } => {
  const at = now.toISOString();
  const cases: Record<string, DupCase> = {};
  const added: DupCase[] = [];
  const resolved: DupCase[] = [];
  const cut = now.getTime() - DUP.KEEP_RESOLVED_DAYS * 864e5;
  for (const [k, c0] of Object.entries(rec.cases)) {
    if (c0.resolvedAt) {
      if (Date.parse(c0.resolvedAt) >= cut) cases[k] = c0;
      continue;
    }
    let c = { ...c0 };
    const how = dbResolution(c, facts, takenHand);
    const chk = rechecked.get(k);
    if (chk) c = { ...c, checkedAt: at, handStatus: chk.handStatus ?? c.handStatus };
    const over = how ?? chk?.dead ?? null;
    if (over) {
      c = { ...c, resolvedAt: at, resolvedHow: over };
      resolved.push(c);
    }
    cases[k] = c;
  }
  for (const f of finds) {
    if (cases[f.key] || rec.cases[f.key]) continue;
    const v = verified.get(f.key);
    if (!v) continue;
    const c: DupCase = {
      ...f, handStatus: v.handStatus ?? f.handStatus, firstSeenAt: at, checkedAt: at, mailedAt: null, resolvedAt: v.dead ? at : null, resolvedHow: v.dead,
    };
    cases[f.key] = c;
    if (!v.dead) added.push(c);
  }
  return { rec: { ...rec, cases }, added, resolved };
};

export type DupMailPlan = { kind: 'none' } | { kind: 'backlog'; cases: DupCase[] } | { kind: 'each'; cases: DupCase[] };

/**
 * What to mail now (pure, tested): nothing off the live guard or while a watched facility's index is not complete; the
 * first time ONE backlog mail of every unmailed case (may be empty: only the flag is set), then one mail per case.
 */
export const mailPlan = (rec: DupRecord, allIndexesDone: boolean, live: boolean): DupMailPlan => {
  if (!live || !allIndexesDone) return { kind: 'none' };
  const unmailed = Object.values(rec.cases).filter((c) => !c.resolvedAt && !c.ambiguous && !c.mailedAt).sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt));
  if (!rec.backlogMailedAt) return { kind: 'backlog', cases: unmailed };
  return unmailed.length ? { kind: 'each', cases: unmailed.slice(0, DUP.MAIL_MAX_PER_RUN) } : { kind: 'none' };
};

// ---- the record ------------------------------------------------------------------------------------------------------

export const readDupRecord = async (): Promise<DupRecord> => {
  const [row] = await AppDataSource.query<{ value: unknown }[]>(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [D2C_STATE_KEY.PO_DUPLICATES]);
  const r = jsonOf<Partial<DupRecord>>(row?.value, {});
  return { ...EMPTY, ...r, cases: r.cases && typeof r.cases === 'object' ? r.cases : {} };
};

const saveDupRecord = (r: DupRecord) => AppDataSource.query(
  `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), NOW())
   ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
  [D2C_STATE_KEY.PO_DUPLICATES, JSON.stringify(r)],
);

// ---- mails -----------------------------------------------------------------------------------------------------------

const lineOf = (c: DupCase, ownMadeAt: Map<string, string | null>) => [
  `${c.packageCode} (${c.transferCode}, invoice ${c.invoiceNo ?? '-'}, receiving ${c.receiving ?? '-'}):`,
  `${c.ownCode} made by the tool${ownMadeAt.get(c.invoiceId) ? ` on ${ownMadeAt.get(c.invoiceId)}` : ''};`,
  `${c.handCode} (${c.handStatus}) made by hand in Uniware, matched by ${c.by === 'invoice' ? 'the invoice number' : 'the Reference ID / SO code'}`,
].join(' ');

// ---- the step --------------------------------------------------------------------------------------------------------

export interface PoDuplicateCounts { open: number; new: number; resolved: number; mailed: number; error: string | null }

interface Row {
  uid: string | number; transferCode: string; poNumber: string | null; orderNo1: string | null; id: string | number; invoice_display_code: string | null;
  invoice_code: string | null; shipping_package_code: string; package_status: string | null; inward_po_state: string | null; inward_po_code: string | null;
  inward_po_status: string | null; inward_po_requested_at: Date | string | null; receiving_facility_code: string | null;
}

/** Transfers (all their packages) with a package whose inward PO the tool made in the watch window at a watched facility. */
const watchedTransfers = async (watched: string[], scope: { sql: string; args: unknown[] }): Promise<DupTransfer[]> => {
  if (!watched.length) return [];
  const rows = await AppDataSource.query<Row[]>(
    `SELECT p.uid, p.transferCode, p.poNumber, p.orderNo1, i.id, i.invoice_display_code, i.invoice_code, i.shipping_package_code, i.package_status,
            i.inward_po_state, i.inward_po_code, i.inward_po_status, i.inward_po_requested_at, i.receiving_facility_code
       FROM ${TABLES.PO_INVOICES} i JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = i.po_uid
      WHERE p.transferCode IS NOT NULL AND p.uid IN (SELECT o.po_uid FROM ${TABLES.PO_INVOICES} o WHERE o.inward_po_state = ?
              AND o.inward_po_requested_at >= NOW() - INTERVAL ? DAY AND o.receiving_facility_code IN (?) AND COALESCE(o.package_status, '') <> ?)${scope.sql}
      ORDER BY p.uid, i.id`,
    [R.CREATED, DUP.WATCH_DAYS, watched, D2C_PACKAGE_STATUS.CANCELLED, ...scope.args],
  );
  const by = new Map<string, DupTransfer>();
  for (const r of rows) {
    const uid = String(r.uid);
    let t = by.get(uid);
    if (!t) {
      t = { uid, transferCode: r.transferCode, reference: r.poNumber, soCode: r.orderNo1, invoices: [] };
      by.set(uid, t);
    }
    t.invoices.push({
      id: String(r.id), nos: [r.invoice_display_code, r.invoice_code], packageStatus: r.package_status, inwardPoState: r.inward_po_state, inwardPoCode: r.inward_po_code,
      packageCode: r.shipping_package_code, receiving: r.receiving_facility_code, inwardPoStatus: r.inward_po_status,
      requestedAt: r.inward_po_requested_at ? new Date(r.inward_po_requested_at).toISOString() : null, invoiceNo: r.invoice_display_code ?? r.invoice_code,
    });
  }
  return [...by.values()];
};

/** Both POs read in Uniware at the receiving facility: dead = why the case is over (one gone / cancelled), else null. */
const readBoth = async (api: UniwarePoster, c: Pick<DupCase, 'ownCode' | 'handCode' | 'receiving'>, hand: HandPo | undefined, now: Date, pause: () => Promise<void>): Promise<DupCheck> => {
  const facility = c.receiving as string;
  const { po } = await getPurchaseOrder(api, c.ownCode, facility);
  await pause();
  const h: HandPo = hand ?? { code: c.handCode, status: '', refs: [], created: null, checkedAt: now.toISOString() };
  const { fresh } = await recheckPos(api, facility, [h], now, pause);
  const handPo = fresh[0];
  if (!po) return { dead: `${c.ownCode} not found in Uniware`, handStatus: handPo?.status ?? null };
  if (po.status === CANCELLED) return { dead: `${c.ownCode} cancelled in Uniware`, handStatus: handPo?.status ?? null };
  if (!handPo) return { dead: `${c.handCode} not found in Uniware`, handStatus: null };
  if (handPo.status === CANCELLED) return { dead: `${c.handCode} cancelled in Uniware`, handStatus: handPo.status };
  return { dead: null, handStatus: handPo.status };
};

/**
 * The sync's two-live-POs step (full runs, after the GRN reads, under the sync lock = the only writer of the record).
 * `index` / `watched` = the hand-made PO step's index and the facilities with the tool's POs.
 */
export const runPoDuplicateStep = async (
  api: UniwarePoster, o: { index: Map<string, HandIndex>; watched: string[]; scope: { sql: string; args: unknown[] } },
): Promise<PoDuplicateCounts> => {
  const counts: PoDuplicateCounts = { open: 0, new: 0, resolved: 0, mailed: 0, error: null };
  const now = new Date();
  const pause = () => sleep(D2C_SYNC.CALL_GAP_MS);
  const rec = await readDupRecord();
  // 1-2. the watched transfers and their cases against the facility's hand-made POs
  const transfers = await watchedTransfers(o.watched, o.scope);
  const found: { t: DupTransfer; pos: HandPo[] }[] = [];
  const ownMadeAt = new Map<string, string | null>();
  for (const t of transfers) {
    const own = t.invoices.find(isOwnLive);
    const idx = own?.receiving ? o.index.get(own.receiving) : undefined;
    if (!idx) continue;
    found.push({ t, pos: idx.pos });
    for (const i of t.invoices) ownMadeAt.set(i.id, i.requestedAt);
  }
  // 3. hand codes already on an invoice (new finds + open cases)
  const open = Object.values(rec.cases).filter((c) => !c.resolvedAt);
  const handCodes = [...new Set([...found.flatMap(({ t, pos }) => matchingPos(t, pos).map((p) => p.code)), ...open.map((c) => c.handCode)])];
  const takenRows = handCodes.length
    ? await AppDataSource.query<{ c: string }[]>(`SELECT inward_po_code c FROM ${TABLES.PO_INVOICES} WHERE inward_po_code IN (?)`, [handCodes]) : [];
  const taken = new Set(takenRows.map((r) => refKey(r.c)));
  const finds: DupFind[] = [];
  const handOf = new Map<string, HandPo>();
  for (const { t, pos } of found) {
    for (const f of duplicatesOf(t, pos, taken)) {
      finds.push(f);
      const p = pos.find((x) => x.code === f.handCode);
      if (p) handOf.set(f.key, p);
    }
  }
  // 5. database facts of the open cases
  const ids = [...new Set(open.map((c) => c.invoiceId))];
  const factRows = ids.length
    ? await AppDataSource.query<{ id: string | number; inward_po_code: string | null; inward_po_state: string | null; package_status: string | null }[]>(
      `SELECT id, inward_po_code, inward_po_state, package_status FROM ${TABLES.PO_INVOICES} WHERE id IN (?)`, [ids]) : [];
  const facts = new Map(factRows.map((r) => [String(r.id), { code: r.inward_po_code, state: r.inward_po_state, packageStatus: r.package_status }]));
  // 4 + 6. Uniware reads: new keys first (verified before they count), then open cases not read for RECHECK_MIN
  const verified = new Map<string, DupCheck>();
  const rechecked = new Map<string, DupCheck>();
  try {
    const fresh = finds.filter((f) => !rec.cases[f.key] && f.receiving);
    for (const f of [...new Map(fresh.map((x) => [x.key, x])).values()].slice(0, DUP.VERIFY_MAX_PER_RUN)) {
      verified.set(f.key, await readBoth(api, f, handOf.get(f.key), now, pause));
    }
    const old = open.filter((c) => c.receiving && !dbResolution(c, facts, taken) && now.getTime() - Date.parse(c.checkedAt) > D2C_HAND_PO.RECHECK_MIN * 60_000)
      .sort((a, b) => a.checkedAt.localeCompare(b.checkedAt)).slice(0, DUP.RECHECK_MAX_PER_RUN);
    for (const c of old) rechecked.set(c.key, await readBoth(api, c, undefined, now, pause));
  } catch (err) {
    // a 429 / no answer: stop reading; what was read still counts
    counts.error = errorText(err).slice(0, 300);
  }
  // 7. merge, then the mails
  const merged = mergeCases(rec, finds, verified, facts, taken, rechecked, now);
  const next = merged.rec;
  counts.new = merged.added.length;
  counts.resolved = merged.resolved.length;
  const live = currentLiveMode('D2C_AUTO_INWARD_LIVE', env.d2c.autoInward.liveFlag).live;
  const allDone = o.watched.every((f) => o.index.get(f)?.done);
  const plan = mailPlan(next, allDone, live);
  const at = now.toISOString();
  if (plan.kind === 'backlog') {
    if (!plan.cases.length) next.backlogMailedAt = at;
    else {
      const shown = plan.cases.slice(0, DUP.MAIL_LIST_MAX);
      const more = plan.cases.length - shown.length;
      const text = [
        `Uniware has two live inward POs for each of these ${plan.cases.length} package(s): one made by the tool and one made by hand. Cancel one of each in Uniware.`,
        '',
        ...shown.map((c) => `- ${lineOf(c, ownMadeAt)}`),
        ...(more > 0 ? ['', `and ${more} more on the D2C page`] : []),
      ].join('\n');
      if (await sendD2cAutoMail(`D2C: ${plan.cases.length} packages have two live inward POs in Uniware: cancel one of each`, text)) {
        next.backlogMailedAt = at;
        for (const c of plan.cases) next.cases[c.key] = { ...next.cases[c.key], mailedAt: at };
        counts.mailed += plan.cases.length;
      }
    }
  } else if (plan.kind === 'each') {
    for (const c of plan.cases) {
      const text = `Uniware has two live inward POs for one package: cancel one in Uniware.\n\n${lineOf(c, ownMadeAt)}`;
      if (await sendD2cAutoMail(`D2C: two live inward POs for package ${c.packageCode} (${c.transferCode}): cancel one in Uniware`, text)) {
        next.cases[c.key] = { ...next.cases[c.key], mailedAt: at };
        counts.mailed++;
      }
    }
  }
  // 9. the record (only the sync writes it)
  await saveDupRecord(next);
  counts.open = Object.values(next.cases).filter((c) => !c.resolvedAt).length;
  if (counts.new || counts.resolved || counts.mailed || counts.error) log.info(LOG_SOURCE.APP, `${LOG} ${JSON.stringify(counts)}`);
  return counts;
};
