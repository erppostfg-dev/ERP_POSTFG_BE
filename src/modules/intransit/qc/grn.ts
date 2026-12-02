import { QC_CHANNELS } from '../../../constants';
import { Context, fmtInt } from '../context';
import { Frame, normKey, pyStr, stripped, toNumber } from '../frame';
import { cleanCols } from '../io';

/*
 * The QC channels' GRNs as the shipments stage matches them (constants/intransit-qc.ts; user 2026-12-02: the D2C
 * report's Final Status rules): per channel, normalised PO key -> [status, units received]. Each file is the
 * channel's own GRN export (or the merged GRN history); its units are summed per PO:
 *   Zepto      GRN Quantity per PO Code
 *   Blinkit    Quantity - GRN per po_number, a (po_number, Item Code) row once (the daily mails overlap)
 *   Instamart  GRNRCVDQTY under POCODE and EXTERNPOCODE (once when the two are the same)
 *   Nykaa      GRN Qty per PO Number, cancelled GRNs left out
 *   Purplle    GRN QUANTITY (SUM) per PO NUMBER (one row per PO)
 *   BigBasket  Accepted Quantity per PO No, a (PO No, GRN No, Sku Code) row once, the mail's "Total:" rows left out
 * A file not there = no GRN for that channel (logged): its POs fall to the other rules (delivered > N days, ...).
 */

export type GrnTable = Map<string, [string, string]>;
export const GRN_FOUND = 'Found';

const num = (v: unknown): number => toNumber(pyStr(v as string).replace(/,/g, '').trim()) ?? 0;

/** Rows of `df` once per key built from `cols` (first kept). */
const once = (df: Frame, cols: string[]): boolean[] => {
  const seen = new Set<string>();
  const keys = cols.map((c) => (df.has(c) ? stripped(df.get(c)) : new Array<string>(df.length).fill('')));
  return Array.from({ length: df.length }, (_, i) => {
    const k = keys.map((col) => col[i].toLowerCase()).join('\u0001');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

/** Units per PO key from parallel arrays (several keys per row allowed: counted once per distinct key). */
const table = (keys: string[][], units: number[]): GrnTable => {
  const acc = new Map<string, number>();
  keys.forEach((ks, i) => {
    for (const k of new Set(ks.filter((x) => x !== ''))) acc.set(k, (acc.get(k) ?? 0) + units[i]);
  });
  return new Map([...acc].map(([k, u]) => [k, [GRN_FOUND, String(u)]]));
};

const col = (df: Frame, c: string): string[] => (df.has(c) ? stripped(df.get(c)) : new Array<string>(df.length).fill(''));

/** The GRN table of one channel from its file (pure). */
export const grnTableOf = (channel: string, raw: Frame): GrnTable => {
  const df = cleanCols(raw);
  switch (channel) {
    case 'Zepto':
      return table(normKey(col(df, 'PO Code')).map((k) => [k]), col(df, 'GRN Quantity').map(num));
    case 'Blinkit': {
      const f = df.filter(once(df, ['po_number', 'Item Code']));
      return table(normKey(col(f, 'po_number')).map((k) => [k]), col(f, 'Quantity - GRN').map(num));
    }
    case 'Instamart': {
      const a = normKey(col(df, 'POCODE'));
      const b = normKey(col(df, 'EXTERNPOCODE'));
      return table(a.map((k, i) => [k, b[i]]), col(df, 'GRNRCVDQTY').map(num));
    }
    case 'Nykaa': {
      const f = df.filter(col(df, 'GRN Status').map((s) => s.toLowerCase() !== 'cancelled'));
      return table(normKey(col(f, 'PO Number')).map((k) => [k]), col(f, 'GRN Qty').map(num));
    }
    case 'Purplle':
      return table(normKey(col(df, 'PO NUMBER')).map((k) => [k]), col(df, 'GRN QUANTITY (SUM)').map(num));
    case 'BigBasket': {
      let f = df.filter(col(df, 'Sku Code').map((s, i) => s.toLowerCase() !== 'total:' && col(df, 'PO No')[i] !== ''));
      f = f.filter(once(f, ['PO No', 'GRN No', 'Sku Code']));
      return table(normKey(col(f, 'PO No')).map((k) => [k]), col(f, 'Accepted Quantity').map(num));
    }
    default:
      throw new Error(`no GRN reader for channel ${channel}`);
  }
};

/** Every QC channel's GRN table, in QC_CHANNELS order, from the run's input folder. */
export const readQcGrns = async (ctx: Context, has: (name: string) => boolean): Promise<{ name: string; table: GrnTable }[]> => {
  const out: { name: string; table: GrnTable }[] = [];
  for (const ch of QC_CHANNELS) {
    if (!ch.grn) continue;
    if (!has(ch.grn)) {
      ctx.warn(`${ch.grn} not there: ${ch.name} POs have no GRN this build`);
      continue;
    }
    const t = grnTableOf(ch.name, await ctx.readInput(ch.grn));
    ctx.log(`  ${ch.name} GRN: ${fmtInt(t.size)} PO(s) (${ch.grn})`);
    out.push({ name: `${ch.name} GRN`, table: t });
  }
  return out;
};
