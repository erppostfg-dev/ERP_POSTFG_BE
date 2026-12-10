import fsp from 'fs/promises';
import path from 'path';
import { QC_CHANNELS, QC_STATUS_ORDER } from '../../../constants';
import { Context } from '../context';
import { Cell, Frame } from '../frame';
import { ColKind, XCell, xlsxBytes, XSheet } from '../xlsx-lite';
import type { QcInputUsed, QcSettings } from './pipeline';

/*
 * The QC report's workbook (2026-12-02): values only (xlsx-lite, no template), the D2C report's sheet names in its
 * order for the frames the two share, plus the QC Summary (per channel + how it is worked out), the channel x status
 * dashboard and Code_Mapping (which master turned each portal code into our SKU). 2026-12-10: the Summary splits in
 * transit per Stock Type (the line's Final Status) and adds the Open PO units, counted in Total / GMV / COGS.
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
  const stale = (ctx.settings as QcSettings).staleNotes ?? [];
  const src = (f: string | null) => f ?? 'none';
  const nums = (r: (typeof rows)[number]): number[] => [
    r.sohUnits, ...QC_STATUS_ORDER.map((s) => r.statusUnits[s]), r.intransitUnits, r.openPoUnits, r.units, r.gmv, r.cogs,
  ];
  // SOH, the statuses, In-Transit, Open PO, Total, GMV, COGS
  const tot = rows.reduce((t, r) => nums(r).map((v, i) => t[i] + v), new Array<number>(QC_STATUS_ORDER.length + 6).fill(0));
  const table: XCell[][] = [
    ...rows.map((r) => {
      const ch = QC_CHANNELS.find((c) => c.name === r.channel);
      return [r.channel, ...nums(r), r.cogsSplit, src(ch?.soh ?? null), src(ch?.grn ?? null)];
    }),
    ['Total', ...tot, tot[tot.length - 1] ? 1 : 0, '', ''],
  ];
  const notes: XCell[][] = [
    [],
    ['How it is worked out: the D2C in-transit report\'s own stages and rules, on these channels\' data.'],
    ['In transit: our PEPIMS shipments to the channel; Final Status as the D2C report (GRN found and <= 50% pending = GRN Done, some = Partial GRN Done,'],
    [`  cancelled / RTO = Don't Consider, delivered more than ${days} days ago with no GRN = GRN-Done(Delivered)); units from Uniware Export-B2B where the PO is there, else PEPIMS.`],
    ['Lines counted in transit: Working, Working Hold, RTS, Intransit, Manual Check (as D2C), each in its own column and as the Stock Type in Sheet35(2) /'],
    ['  Final Sheet35(2). "Intransit" is only the lines whose status is Intransit. A sale-order line with no PEPIMS shipment status counts as Manual Check.'],
    ['Open PO Units: what Uniware still has to allocate or cannot fulfil (Unallocated + Unfulfillable Quantity) on the sale orders of POs in Working,'],
    ['  Working Hold or Manual Check; never more than ordered - cancelled - already in transit. RTS / Intransit lines and COMPLETE / CANCELLED orders count none.'],
    ['  Combos are split like the stock. Total Units, GMV and COGS include the Open PO Units.'],
    ['Stock on hand: the channel\'s own stock file; its codes turned into our SKU by the D2C Channel SKU Mapping, the in-transit map, the channel SKU master,'],
    ['  PEPIMS PO lines (only when they give one SKU) or EAN (sheet Code_Mapping says which).'],
    ['Then Final SKU Mapping, Split1, Split2 and Sheet35(2) for MRP / COGS, Entity by facility, as D2C. GMV / COGS: rows with Consider? = Yes only.'],
    ['Purplle and BigBasket have no stock-on-hand source (in transit only).'],
    [],
    ...(stale.length ? [['Files not had fresh at the time of the build (sheet Files_Used lists every file and its copy):'], ...stale.map((w) => [`  ${w}`]), []] : []),
    ...(ctx.warnings.length ? [['Warnings:'], ...ctx.warnings.map((w) => [`  ${w}`])] : []),
  ];
  return {
    name: 'Summary',
    title: `Quick-commerce / B2B channels: stock on hand + in transit + open PO, as of ${ctx.settings.asOf}`,
    columns: [
      { header: 'Channel', width: 14 }, { header: 'SOH Units', kind: 'int' },
      ...QC_STATUS_ORDER.map((s) => ({ header: s, kind: 'int' as ColKind })),
      { header: 'In-Transit Units', kind: 'int' }, { header: 'Open PO Units', kind: 'int' }, { header: 'Total Units', kind: 'int' },
      { header: 'GMV (Rs)', kind: 'int' }, { header: 'COGS (Rs)', kind: 'int' }, { header: 'COGS Split', kind: 'pct' }, { header: 'SOH file', width: 22 },
      { header: 'GRN file', width: 22 },
    ],
    rows: [...table, ...notes],
  };
};

const USED_TEXT: Record<QcInputUsed['from'], string> = {
  uniware: 'exported from Uniware now', pepims: 'read from PEPIMS now', date: "the day's copy", history: 'GRN history (mails + uploads + robots)',
  earlier: 'an EARLIER copy (today\'s not available)', missing: 'NONE - left out',
};

/** Files_Used (user, 2026-12-10): every input file of the build and which copy it was. */
export const filesUsedSheet = (used: readonly QcInputUsed[]): XSheet => ({
  name: 'Files_Used',
  columns: [{ header: 'File', width: 32 }, { header: 'Copy used', width: 40 }, { header: 'Of day', width: 12 }, { header: 'Saved / read at (UTC)', width: 24 }],
  rows: used.map((u) => [u.name, USED_TEXT[u.from], u.day ?? '', u.at ?? '']),
});

/** Write the workbook; returns the row count per sheet. */
export const writeQcReport = async (ctx: Context, file: string, days: number): Promise<Record<string, number>> => {
  const sheets: XSheet[] = [summarySheet(ctx, days)];
  const counts: Record<string, number> = { Summary: (ctx.qcSummary ?? []).length };
  const used = (ctx.settings as QcSettings).filesUsed;
  if (used?.length) {
    sheets.push(filesUsedSheet(used));
    counts.Files_Used = used.length;
  }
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
