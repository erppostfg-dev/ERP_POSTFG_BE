import fsp from 'fs/promises';
import path from 'path';
import { QC_CHANNELS } from '../../../constants';
import { Context } from '../context';
import { Cell, Frame } from '../frame';
import { ColKind, XCell, xlsxBytes, XSheet } from '../xlsx-lite';

/*
 * The QC report's workbook (2026-12-02): values only (xlsx-lite, no template), the D2C report's sheet names in its
 * order for the frames the two share, plus the QC Summary (per channel + how it is worked out), the channel x status
 * dashboard and Code_Mapping (which master turned each portal code into our SKU).
 */

/** [sheet, frame] in workbook order after Summary. */
export const QC_SHEETS: readonly [string, string][] = [
  ['Summary_Dashboard', 'df_qc_dashboard'],
  ['Final Sheet35(2)', 'df_final_sheet35'],
  ['Sheet35(2)', 'df_sheet35'],
  ['Intransit_Stock', 'df_intransit_stock_v2'],
  ['Full_Shipment_Enhanced', 'df_full_shipment_v2'],
  ['Export_B2B_InTransit_Orders', 'df_b2b_intransit'],
  ['PO_Not_Found_in_Export_B2B', 'df_po_not_found'],
  ['Combined_InTransit_Units', 'df_combined_intransit'],
  ['Current_Inventory', 'df_current_inventory'],
  ['Code_Mapping', 'df_qc_code_mapping'],
  ['Combined_SOH_Intransit', 'df_combined_soh'],
  ['Channel_Location_Master', 'df_channel_location_master'],
  ['Missing_Items_Report', 'df_missing_items'],
  ['SOH+Intransit-Split1', 'df_split1'],
  ['SOH+Intransit-Split2', 'df_split2'],
  ['SKU not available in Split1', 'df_gap_split1'],
  ['SKU not available in Split2', 'df_gap_split2'],
  ['SKU not available in Sheet35(2)', 'df_gap_sheet35'],
  ['Final SKU Not Mapped', 'df_final_sku_not_mapped'],
  ['Final SKU Code Missing', 'df_final_sku_code_missing'],
];

const cell = (c: Cell): XCell => (c === null || c === undefined || (typeof c === 'number' && Number.isNaN(c)) ? null : typeof c === 'number' ? c : String(c));

/** A frame as a sheet: a column whose values are all numbers (or blank) is a number column. */
export const frameSheet = (name: string, df: Frame): XSheet => {
  const columns = df.columns.map((c) => {
    const v = df.get(c);
    const numeric = v.length > 0 && v.every((x) => x === null || x === undefined || x === '' || typeof x === 'number');
    const dec = numeric && v.some((x) => typeof x === 'number' && !Number.isInteger(x));
    return { header: c, kind: (numeric ? (dec ? 'dec' : 'int') : 'text') as ColKind };
  });
  const rows: XCell[][] = Array.from({ length: df.length }, (_, i) => df.columns.map((c) => cell(df.get(c)[i])));
  return { name, columns, rows };
};

const summarySheet = (ctx: Context, days: number): XSheet => {
  const rows = ctx.qcSummary ?? [];
  const tot = rows.reduce((t, r) => ({ soh: t.soh + r.sohUnits, it: t.it + r.intransitUnits, u: t.u + r.units, g: t.g + r.gmv, c: t.c + r.cogs }), { soh: 0, it: 0, u: 0, g: 0, c: 0 });
  const src = (f: string | null) => f ?? 'none';
  const table: XCell[][] = [
    ...rows.map((r) => {
      const ch = QC_CHANNELS.find((c) => c.name === r.channel);
      return [r.channel, r.sohUnits, r.intransitUnits, r.units, r.gmv, r.cogs, r.cogsSplit, src(ch?.soh ?? null), src(ch?.grn ?? null)];
    }),
    ['Total', tot.soh, tot.it, tot.u, tot.g, tot.c, tot.c ? 1 : 0, '', ''],
  ];
  const notes: XCell[][] = [
    [],
    ['How it is worked out: the D2C in-transit report\'s own stages and rules, on these channels\' data.'],
    ['In transit: our PEPIMS shipments to the channel; Final Status as the D2C report (GRN found and <= 50% pending = GRN Done, some = Partial GRN Done,'],
    [`  cancelled / RTO = Don't Consider, delivered more than ${days} days ago with no GRN = GRN-Done(Delivered)); units from Uniware Export-B2B where the PO is there, else PEPIMS.`],
    ['Lines counted in transit: Working, Working Hold, RTS, Intransit, Manual Check (as D2C).'],
    ['Stock on hand: the channel\'s own stock file; its codes turned into our SKU by the D2C Channel SKU Mapping, the in-transit map, the channel SKU master,'],
    ['  PEPIMS PO lines (only when they give one SKU) or EAN (sheet Code_Mapping says which).'],
    ['Then Final SKU Mapping, Split1, Split2 and Sheet35(2) for MRP / COGS, Entity by facility, as D2C. GMV / COGS: rows with Consider? = Yes only.'],
    ['Purplle and BigBasket have no stock-on-hand source (in transit only).'],
    [],
    ...(ctx.warnings.length ? [['Warnings:'], ...ctx.warnings.map((w) => [`  ${w}`])] : []),
  ];
  return {
    name: 'Summary',
    title: `Quick-commerce / B2B channels: stock on hand + in transit, as of ${ctx.settings.asOf}`,
    columns: [
      { header: 'Channel', width: 14 }, { header: 'SOH Units', kind: 'int' }, { header: 'In-Transit Units', kind: 'int' }, { header: 'Total Units', kind: 'int' },
      { header: 'GMV (Rs)', kind: 'int' }, { header: 'COGS (Rs)', kind: 'int' }, { header: 'COGS Split', kind: 'pct' }, { header: 'SOH file', width: 22 },
      { header: 'GRN file', width: 22 },
    ],
    rows: [...table, ...notes],
  };
};

/** Write the workbook; returns the row count per sheet. */
export const writeQcReport = async (ctx: Context, file: string, days: number): Promise<Record<string, number>> => {
  const sheets: XSheet[] = [summarySheet(ctx, days)];
  const counts: Record<string, number> = { Summary: (ctx.qcSummary ?? []).length };
  for (const [name, frame] of QC_SHEETS) {
    if (!ctx.frames.has(frame)) continue;
    const df = ctx.get(frame);
    sheets.push(frameSheet(name, df));
    counts[name] = df.length;
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, xlsxBytes(sheets));
  return counts;
};
