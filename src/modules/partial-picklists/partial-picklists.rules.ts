import { PARTIAL_PICKLISTS as P, PARTIAL_PICKLIST_STATUS as S, PartialPicklistStatus } from '../../constants';

/*
 * The upload's rows against the saved POs (pure, no database). A PO is found by its PO NUMBER; the UID only picks one when
 * the number is saved more than once. The team's sheet carries PEPIMS UIDs, which are other POs' UIDs here, so a UID is
 * never enough alone, and a UID we don't know is only a note when the PO number is clear.
 */
export interface PicklistPo { uid: string; poNumber: string; pepimsUid: string | null; active: boolean; channel: string | null; facility: string | null; pickListNo: string | null; editable: boolean }
export interface PicklistRow {
  row: number; poNumber: string; uid: string | null; channel: string | null; facility: string | null;
  from: string | null; to: string | null; status: PartialPicklistStatus; error: string | null; note: string | null;
  /** The file's number already ended in PP. */
  marked: boolean;
}

export const cellText = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '');
export const poKey = (v: string): string => v.trim().toLowerCase();

/** "PKV2339", "PKV2339/PP", "PKV2339 - (PP)" -> "PKV2339 / PP"; '' = no number in it. */
export const partialPicklist = (v: string): string => {
  const number = v.replace(P.MARK_RE, '').trim();
  return number ? number + P.MARK : '';
};

/** The saved PO a row means (also PO Overview's bulk update): its PO number, the UID only when the number is saved twice. */
export const poFinder = <T extends Omit<PicklistPo, 'pickListNo'>>(pos: T[]) => {
  const byNumber = new Map<string, T[]>();
  for (const p of pos) byNumber.set(poKey(p.poNumber), [...(byNumber.get(poKey(p.poNumber)) ?? []), p]);
  return (poNumber: string, uid: string): { po: T | null; error: string | null; note: string | null } => {
    const no = (error: string, po: T | null = null) => ({ po, error, note: null });
    if (!poNumber) return no('PO Number is empty');
    if (P.SHORTENED_RE.test(poNumber)) return no('Excel shortened this PO Number: format the column as text and type it again');
    const all = byNumber.get(poKey(poNumber)) ?? [];
    const found = all.some((p) => p.active) ? all.filter((p) => p.active) : all;
    if (!found.length) return no('This PO Number is not in PO Overview');
    const mine = uid ? found.filter((p) => p.uid === uid || p.pepimsUid === uid) : [];
    if (found.length > 1 && mine.length !== 1) {
      const which = found.map((p) => `${p.uid} (${p.channel ?? 'no channel'})`).join(', ');
      return no(uid ? `UID ${uid} does not tell which PO it is. Use one of these UIDs: ${which}` : `This PO Number is saved ${found.length} times. Add the UID: ${which}`);
    }
    const po = mine[0] ?? found[0];
    if (!po.editable) return no(`Not one of your warehouses (${po.facility ?? 'no warehouse'})`, po);
    return { po, error: null, note: uid && !mine.length ? `UID ${uid} is not this PO's UID here: matched by PO Number` : null };
  };
};

export const planRows = (input: Record<string, unknown>[], pos: PicklistPo[]): PicklistRow[] => {
  const find = poFinder(pos);

  const out = input.map((raw, i): PicklistRow => {
    const poNumber = cellText(raw.poNumber);
    const uid = cellText(raw.uid);
    const typed = cellText(raw.pickListNo);
    const base: PicklistRow = {
      row: Number.isInteger(raw._row) ? (raw._row as number) : i + 2, poNumber, uid: null, channel: null, facility: null,
      from: null, to: partialPicklist(typed) || null, status: S.ERROR, error: null, note: null, marked: !!typed && P.MARK_RE.test(typed),
    };
    const bad = (error: string, po?: PicklistPo): PicklistRow => ({ ...base, ...(po ? facts(po) : {}), error });
    if (!poNumber) return bad('PO Number is empty');
    if (P.SHORTENED_RE.test(poNumber)) return bad('Excel shortened this PO Number: format the column as text and type it again');
    if (!base.to) return bad('Pick List No is empty');
    if (base.to.length > P.PICKLIST_MAX) return bad('Pick List No is too long');

    const { po, error, note } = find(poNumber, uid);
    if (error || !po) return bad(error ?? '', po ?? undefined);
    return { ...base, ...facts(po), status: po.pickListNo === base.to ? S.SAME : S.CHANGE, note };
  });

  // the same PO twice: the same number = the first row counts; two different numbers = nobody can tell which is right
  const seen = new Map<string, PicklistRow>();
  for (const r of out) {
    if (r.status === S.ERROR || !r.uid) continue;
    const first = seen.get(r.uid);
    if (!first) { seen.set(r.uid, r); continue; }
    r.status = S.ERROR;
    r.error = `The same PO is also on row ${first.row}`;
    if (first.to !== r.to) { first.status = S.ERROR; first.error = `The same PO is on row ${r.row} with another Pick List No`; }
  }
  return out;
};

const facts = (po: PicklistPo) => ({ uid: po.uid, poNumber: po.poNumber, channel: po.channel, facility: po.facility, from: po.pickListNo });
