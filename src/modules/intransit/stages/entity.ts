import { KREATIVE_FACILITIES } from '../../../constants';
import { Context, fmtInt } from '../context';

/*
 * Entity: the company the stock belongs to (user, 2026-11-30) - "Kreative" for stock on hand at, or on its way to,
 * HYP_B2B_MUM2 / HYP_B2B_GGN / HYP_B2B_KOL (KREATIVE_FACILITIES), else "Pep". Replaces the 2026-10-29 rule "HYP in
 * the SKU code". Set per row in the inventory stage from the Fulfilment Centre (the warehouse holding the stock, or
 * the one an open PO / transfer is going to) and carried through the splits, so Sheet35(2) and Final Sheet35(2) keep a
 * Kreative row apart from a Pep row of the same SKU and city. This stage only checks it and places it right after
 * Split2 SKU. Not on Full_Shipment_Enhanced (one row per PO, no SKU).
 */

export const ENTITY = { COLUMN: 'Entity', KREATIVE: 'Kreative', PEP: 'Pep' } as const;
const KREATIVE = new Set(KREATIVE_FACILITIES.map((f) => f.toLowerCase()));

export const entityOfFacility = (facility: string): string => (KREATIVE.has(facility.trim().toLowerCase()) ? ENTITY.KREATIVE : ENTITY.PEP);

/** [frame, its SKU column, sheet label]. */
const SHEETS: [string, string, string][] = [
  ['df_sheet35', 'Split2 SKU', 'Sheet35(2)'],
  ['df_final_sheet35', 'Split2 SKU', 'Final Sheet35(2)'],
];

export const run = async (ctx: Context): Promise<void> => {
  for (const [frame, skuCol, label] of SHEETS) {
    const df = ctx.get(frame);
    if (!df.has(ENTITY.COLUMN) || !df.has(skuCol)) {
      ctx.warn(`${label}: no '${ENTITY.COLUMN}' column`);
      continue;
    }
    const entity = df.get(ENTITY.COLUMN).map((e) => String(e ?? ''));
    ctx.set(frame, df.drop([ENTITY.COLUMN]).insert(df.columns.filter((c) => c !== ENTITY.COLUMN).indexOf(skuCol) + 1, ENTITY.COLUMN, entity));
    const kreative = entity.filter((e) => e === ENTITY.KREATIVE).length;
    ctx.log(`  ${label}: Entity ${ENTITY.KREATIVE} ${fmtInt(kreative)} | ${ENTITY.PEP} ${fmtInt(entity.length - kreative)} rows`);
  }
};
