import {
  QC_CHANNELS, QC_CODE_MAP_FILE, QC_CODE_SOURCE, QC_NO_STATUS, QC_OPEN_PO, QC_STATUS_ORDER, QC_STOCK, QC_STOCK_TYPE_OF, type QcChannel,
} from '../../../constants';
import { Context, fmtInt } from '../context';
import { Col, Frame, pyStr, roundHalfEven, stripText as s, sum, toNum, toNumeric } from '../frame';
import { cleanCols } from '../io';
import { ENTITY, entityOfFacility } from '../stages/entity';
import { aggregate, canonicalise, KEY, locationResolver, numCol, OUT_COLS, readClean, skuNameMap } from '../stages/inventory';

const OPEN = QC_OPEN_PO.COLUMN;

/**
 * The D2C stage's aggregate with the Open PO Qty summed too (QC report, 2026-12-10; the shared aggregate stays as it
 * is so the D2C report cannot change). A frame without the column counts 0.
 */
export const aggregateQc = (df: Frame): Frame => {
  const d = df.has(OPEN) ? df : df.set(OPEN, 0);
  const out = d.groupBy(KEY, false).agg({ 'Final Units': ['Final Units', 'sum'], [OPEN]: [OPEN, 'sum'] }).select([...OUT_COLS, OPEN]);
  return out.set('Final Units', out.get('Final Units').map((v) => roundHalfEven(v as number))).set(OPEN, out.get(OPEN).map((v) => roundHalfEven(v as number)));
};

/**
 * Stock Type of an in-transit line: its Final Status (one of QC_STATUS_ORDER) by QC_STOCK_TYPE_OF (Intransit ->
 * Dispatched, 2026-12-11); anything else -> QC_NO_STATUS, counted.
 */
export const stockTypeOf = (status: readonly string[]): { types: string[]; odd: number } => {
  let odd = 0;
  const types = status.map((v) => {
    const hit = QC_STATUS_ORDER.find((st) => st.toLowerCase() === v.trim().toLowerCase());
    if (hit) return QC_STOCK_TYPE_OF[hit];
    odd++;
    return QC_STOCK_TYPE_OF[QC_NO_STATUS];
  });
  return { types, odd };
};

/**
 * Where a line's Open PO Qty is counted (user, 2026-12-11), the status row keeping its Open PO Qty as a memo:
 *   - a Manual Check line: in its own units (Manual Check = all the units of POs whose stage is not known);
 *   - any other line: a row of its own with Stock Type 'Unallocated (Uniware)', units = the open qty, Open PO Qty 0.
 */
export const withUnallocatedRows = (it: Frame): Frame => {
  if (!it.has(OPEN) || it.empty) return it;
  const open = toNum(it.get(OPEN));
  const manual = s(it.get('Stock Type')).map((t) => t === QC_STOCK_TYPE_OF[QC_NO_STATUS]);
  const units = toNum(it.get('Final Units'));
  const out = it.set('Final Units', units.map((u, i) => (manual[i] ? u + open[i] : u)));
  const un = it.filter(open.map((v, i) => v > 0 && !manual[i]));
  if (un.empty) return out;
  return Frame.concat([out, un.set('Stock Type', QC_STOCK.UNALLOCATED).set('Final Units', un.get(OPEN)).set(OPEN, 0)]);
};

/*
 * Stock on hand at the QC channels + their in-transit units (the QC report, 2026-12-02): the D2C inventory stage's
 * twin. Same output frames and columns (df_current_inventory, df_combined_soh, df_channel_location_master,
 * df_missing_items), same Location Master resolution, Entity by Fulfilment Centre, canonicalise / aggregate; only the
 * SOH comes from the portals' files and a channel code is turned into our SKU by (first hit wins):
 *   1. Channel SKU Mapping.csv (the D2C report's map; Consider = No -> the row is not counted, as D2C)
 *   2. QC Code Map.csv by channel + code: the in-transit channel SKU map, then the channel SKU master
 *   3. PEPIMS PO lines of the channel (Channel SKU Code -> SKU Code) when they give ONE SKU; several = Conflict
 *   4. EAN: the channel SKU master's, then the product master's
 * else the channel code itself (Missing_Items_Report "SKU Mapping Not Found (QC)"). Which one hit: df_qc_code_mapping.
 * Channel Name = Channel type = the report channel (Zepto ...), so Final Sheet35(2) has one column per channel.
 */

export interface CodeHit { sku: string | null; source: string; consider: boolean }

const lower = (v: string): string => v.trim().toLowerCase();
const digits = (v: string): string => v.replace(/\D/g, '');

/** The code -> SKU resolver of the QC channels (pure: built from the frames). */
export const codeResolver = (csm: Frame, qcMap: Frame, poFormat: Frame): ((ch: QcChannel, code: string, ean: string) => CodeHit) => {
  // 1. the D2C Channel SKU Mapping (no channel column: code -> listing SKU)
  const d2c = new Map<string, { sku: string; consider: boolean }>();
  const code = s(csm.has('Channel Codes') ? csm.get('Channel Codes') : []);
  const listing = s(csm.has('Listing SKU Codes at Channel') ? csm.get('Listing SKU Codes at Channel') : []);
  const cons = csm.has('Consider') ? s(csm.get('Consider')) : [];
  code.forEach((c, i) => {
    if (c !== '' && listing[i] !== '' && !d2c.has(lower(c))) d2c.set(lower(c), { sku: listing[i], consider: lower(cons[i] ?? '') !== 'no' });
  });
  // 2 + 4. QC Code Map: (channel, code) and EANs, in file order
  const byCode = new Map<string, { sku: string; source: string; consider: boolean }>();
  const eanCh = new Map<string, string>();
  const eanAny = new Map<string, string>();
  if (qcMap.length) {
    const [mc, mcode, mean, msku, msrc, mcons] = ['Channel', 'Code', 'EAN', 'SKU Code', 'Source', 'Consider'].map((c) => s(qcMap.has(c) ? qcMap.get(c) : new Array(qcMap.length).fill('')));
    for (let i = 0; i < qcMap.length; i++) {
      if (msku[i] === '') continue;
      const consider = lower(mcons[i]) !== 'no';
      if (mcode[i] !== '') {
        const k = `${lower(mc[i])}|${lower(mcode[i])}`;
        if (!byCode.has(k)) byCode.set(k, { sku: msku[i], source: msrc[i] || QC_CODE_SOURCE.CHANNEL_MASTER, consider });
      }
      const e = digits(mean[i]);
      if (e) {
        if (mc[i] !== '' && !eanCh.has(`${lower(mc[i])}|${e}`)) eanCh.set(`${lower(mc[i])}|${e}`, msku[i]);
        if (!eanAny.has(e)) eanAny.set(e, msku[i]);
      }
    }
  }
  // 3. PEPIMS PO lines: (channel, Channel SKU Code) -> distinct SKU Codes
  const lines = new Map<string, Set<string>>();
  if (poFormat.length && poFormat.has('Channel SKU Code') && poFormat.has('SKU Code')) {
    const pch = s(poFormat.get('Channel'));
    const pcode = s(poFormat.get('Channel SKU Code'));
    const psku = s(poFormat.get('SKU Code'));
    const chOf = new Map(QC_CHANNELS.flatMap((c) => c.pepims.map((p) => [p, c.name] as const)));
    pch.forEach((p, i) => {
      const name = chOf.get(p);
      if (!name || pcode[i] === '' || psku[i] === '') return;
      const k = `${lower(name)}|${lower(pcode[i])}`;
      if (!lines.has(k)) lines.set(k, new Set());
      (lines.get(k) as Set<string>).add(psku[i]);
    });
  }
  return (ch, rawCode, rawEan) => {
    const c = lower(rawCode);
    if (c) {
      const a = d2c.get(c);
      if (a) return { sku: a.sku, source: QC_CODE_SOURCE.CHANNEL_SKU_MAPPING, consider: a.consider };
      for (const m of [ch.name, ...ch.master]) {
        const b = byCode.get(`${lower(m)}|${c}`);
        if (b) return { sku: b.sku, source: b.source, consider: b.consider };
      }
      const l = lines.get(`${lower(ch.name)}|${c}`);
      if (l && l.size === 1) return { sku: [...l][0], source: QC_CODE_SOURCE.PEPIMS_LINES, consider: true };
      if (l && l.size > 1) return { sku: null, source: QC_CODE_SOURCE.CONFLICT, consider: true };
    }
    const e = digits(rawEan);
    if (e) {
      for (const m of [ch.name, ...ch.master]) {
        const x = eanCh.get(`${lower(m)}|${e}`);
        if (x) return { sku: x, source: QC_CODE_SOURCE.EAN_CHANNEL, consider: true };
      }
      const y = eanAny.get(e);
      if (y) return { sku: y, source: QC_CODE_SOURCE.EAN_PRODUCT, consider: true };
    }
    return { sku: null, source: QC_CODE_SOURCE.NOT_MAPPED, consider: true };
  };
};

/** One channel's SOH file as rows of (location, code, ean, name, units, detail) (pure). */
export const sohRowsOf = (channel: string, raw: Frame): Frame => {
  const df = cleanCols(raw);
  const c = (n: string): string[] => (df.has(n) ? s(df.get(n)) : new Array<string>(df.length).fill(''));
  const u = (n: string): number[] => numCol(df, n);
  const make = (loc: string[], code: string[], ean: string[], name: string[], units: number[], detail: string[] | string): Frame =>
    Frame.from({ Location: loc, Code: code, EAN: ean, Name: name, Units: units, Detail: detail }, loc.length);
  switch (channel) {
    case 'Zepto':
      return make(c('City'), c('SKU Code'), c('EAN'), c('SKU Name'), u('Units'), '');
    case 'Blinkit': {
      const b = u('backend_inv_qty');
      const f = u('frontend_inv_qty');
      return make(c('backend_facility_name'), c('item_id'), new Array<string>(df.length).fill(''), c('item_name'), b.map((x, i) => x + f[i]),
        b.map((x, i) => `backend ${x} + frontend ${f[i]}`));
    }
    case 'Instamart': {
      const city = c('City');
      const fac = c('FacilityName');
      return make(city.map((x, i) => [x, fac[i]].filter(Boolean).join(' / ')), c('SkuCode'), new Array<string>(df.length).fill(''), c('SkuDescription'),
        u('WarehouseQtyAvailable'), c('StorageType'));
    }
    case 'Nykaa':
      return make(c('Location Name'), c('Product Code'), c('Barcode'), c('Product Name'), u('Lot Qty (SOH)'), 'lots summed');
    default:
      throw new Error(`no SOH reader for channel ${channel}`);
  }
};

/** Report channel of a PEPIMS channel name (null = not a QC channel). */
export const qcChannelOf = (pepims: string): QcChannel | null => QC_CHANNELS.find((c) => c.pepims.some((p) => lower(p) === lower(pepims))) ?? null;

export const run = async (ctx: Context, has: (name: string) => boolean): Promise<void> => {
  const csm = has('Channel SKU Mapping.csv') ? await readClean(ctx, 'Channel SKU Mapping.csv') : Frame.empty();
  const qcMap = has(QC_CODE_MAP_FILE) ? await readClean(ctx, QC_CODE_MAP_FILE) : Frame.empty();
  if (!has(QC_CODE_MAP_FILE)) ctx.warn(`${QC_CODE_MAP_FILE} not there: channel codes are mapped by the Channel SKU Mapping and PEPIMS lines only`);
  const resolve = codeResolver(csm, qcMap, await ctx.readInput('PO_Format.csv'));
  const ex = await readClean(ctx, 'Export-Inventory Snapshot.csv');
  const names = skuNameMap(ex);
  const locate = locationResolver(await readClean(ctx, 'Location Master.csv'));

  // ---- SOH: one part per channel file
  const parts: Frame[] = [];
  const used: Frame[] = [];
  let dropped = 0;
  for (const ch of QC_CHANNELS) {
    if (!ch.soh) continue;
    if (!has(ch.soh)) {
      ctx.warn(`${ch.soh} not there: no ${ch.name} stock on hand this build`);
      continue;
    }
    const rows = sohRowsOf(ch.name, await ctx.readInput(ch.soh));
    const code = rows.get('Code') as string[];
    const ean = rows.get('EAN') as string[];
    const hits = code.map((c, i) => resolve(ch, c, ean[i]));
    const keep = hits.map((h) => h.consider);
    dropped += keep.filter((k) => !k).length;
    const r = rows.assign({
      'SKU Code': hits.map((h, i) => h.sku ?? code[i]), 'Mapped by': hits.map((h) => h.source), _missing: hits.map((h) => h.sku === null),
    }).filter(keep);
    used.push(r.assign({ Channel: ch.name }));
    const sku = r.get('SKU Code') as string[];
    const nm = (r.get('Name') as string[]).map((n, i) => n || names.get(sku[i].toLowerCase()) || '');
    parts.push(Frame.from({
      'Channel SKU Code': r.get('Code'), 'SKU Code': sku, 'SKU Name': nm, 'Fulfilment Centre': r.get('Location'), 'Channel Name': ch.name,
      'Channel type': ch.name, 'Stock Type': 'SOH', 'Final Units': r.get('Units'), _missing: r.get('_missing'), _lookup: ch.pepims[0],
    }, r.length));
    ctx.log(`  ${ch.name} SOH: ${fmtInt(r.length)} rows, ${fmtInt(sum(r.get('Units')))} units, mapped ${fmtInt(hits.filter((h) => h.sku).length)} / ${fmtInt(hits.length)}`);
  }
  if (dropped) ctx.log(`  SOH: ${fmtInt(dropped)} row(s) of codes marked Consider = No left out`);

  let soh = parts.length ? Frame.concat(parts) : Frame.empty(['Channel SKU Code', 'SKU Code', 'SKU Name', 'Fulfilment Centre', 'Channel Name', 'Channel type', 'Stock Type', 'Final Units', '_missing', '_lookup']);
  soh = soh.set(ENTITY.COLUMN, s(soh.get('Fulfilment Centre')).map(entityOfFacility));
  const [sohLoc, sohLocMissing] = locate(soh.get('_lookup'), soh.get('Fulfilment Centre'));
  soh = soh.set('Final Location', sohLoc);
  soh = soh.set(OPEN, 0); // stock on hand has no open PO (Current_Inventory drops the column: aggregate)

  const missing: Frame[] = [];
  const flag = (df: Frame, mask: readonly boolean[], kind: string): void => {
    if (mask.some(Boolean)) missing.push(df.filter([...mask]).set('Missing Type', kind));
  };
  flag(soh, soh.get('_missing') as boolean[], 'SKU Mapping Not Found (QC, used the channel code)');
  flag(soh, sohLocMissing, 'Final Location Not Found (used Fulfilment Centre)');
  const cur = aggregate(canonicalise(soh));
  ctx.set('df_current_inventory', cur);
  ctx.log(`current inventory (QC): ${fmtInt(cur.length)} rows, ${fmtInt(sum(cur.get('Final Units')))} units`);

  // the code mapping used (one row per channel + code)
  const u = used.length ? Frame.concat(used) : Frame.empty(['Channel', 'Code', 'EAN', 'Name', 'SKU Code', 'Mapped by', 'Units']);
  const cm = u.groupBy(['Channel', 'Code', 'EAN', 'Name', 'SKU Code', 'Mapped by'], false).sum('Units')
    .rename({ Code: 'Channel SKU Code', Units: 'SOH Units' }).sortValues(['Channel', 'Mapped by', 'SOH Units'], [true, true, false]);
  ctx.set('df_qc_code_mapping', cm);

  // ---- in transit: the combined in-transit rows of the QC channels, as the D2C stage takes them; Stock Type = the
  // line's Final Status and its Open PO Qty carried (2026-12-10)
  const combIt = ctx.get('df_combined_intransit');
  const ch = s(combIt.get('Channel')).map((c) => qcChannelOf(c));
  const name = ch.map((c, i) => c?.name ?? pyStr(combIt.get('Channel')[i]));
  const st = stockTypeOf(s(combIt.get('Final Status')));
  if (st.odd) ctx.warn(`${fmtInt(st.odd)} in-transit row(s) with a status outside ${QC_STATUS_ORDER.join(' / ')}: counted as ${QC_NO_STATUS}`);
  let it = Frame.from({
    'Channel SKU Code': s(combIt.get('Channel SKU Code')),
    'SKU Code': s(combIt.get('SKU Code')),
    'SKU Name': s(combIt.get('SKU Name')),
    'Fulfilment Centre': s(combIt.get('Location')),
    'Channel Name': name,
    'Channel type': name,
    'Stock Type': st.types,
    'Final Units': toNumeric(combIt.get('final Intransit units')).map((v) => v ?? 0),
    [OPEN]: combIt.has(OPEN) ? toNum(combIt.get(OPEN)) : 0,
  }, combIt.length);
  it = it.set(ENTITY.COLUMN, s(it.get('Fulfilment Centre')).map(entityOfFacility));
  const [itLoc, itLocMissing] = locate(s(combIt.get('Channel')) as Col, it.get('Fulfilment Centre'));
  it = it.set('Final Location', itLoc);
  flag(it, itLocMissing, 'Final Location Not Found (used Fulfilment Centre)');
  it = withUnallocatedRows(canonicalise(it));

  const combined = aggregateQc(canonicalise(Frame.concat([cur.set(OPEN, 0), aggregateQc(it)])));
  ctx.set('df_combined_soh', combined);
  ctx.log(`SOH + in-transit (QC): ${fmtInt(combined.length)} rows, ${fmtInt(sum(combined.get('Final Units')))} units, open PO ${fmtInt(sum(combined.get(OPEN)))}`);

  // Total Units here stays stock + in transit (the Unallocated rows left out); the open PO units beside it (user, 2026-12-10)
  const dims = ['Channel Name', 'Channel type', 'Final Location'];
  let master = combined.select(dims).dropDuplicates().sortValues(dims);
  const stockType = s(combined.get('Stock Type'));
  const units = combined.groupBy(dims, false).map((g) => sum(g.rows.map((i) => (stockType[i] === QC_STOCK.UNALLOCATED ? 0 : combined.get('Final Units')[i]))));
  const open = combined.groupBy(dims, false).map((g) => sum(g.rows.map((i) => combined.get(OPEN)[i])));
  const keys = master.keys(dims);
  master = master.set('Total Units', keys.map((k) => Math.trunc(units.get(k) ?? 0))).set(OPEN, keys.map((k) => Math.trunc(open.get(k) ?? 0)));
  ctx.set('df_channel_location_master', master);

  const cols = ['Missing Type', ...KEY, 'Row Count', 'Total Units', OPEN];
  ctx.set('df_missing_items', missing.length
    ? Frame.concat(missing.map((m) => m.select([...KEY, 'Final Units', OPEN, 'Missing Type'])))
      .groupBy([...KEY, 'Missing Type'], false)
      .agg({ 'Total Units': ['Final Units', 'sum'], 'Row Count': ['Final Units', 'size'], [OPEN]: [OPEN, 'sum'] })
      .select(cols)
      .sortValues(['Missing Type', 'Channel Name', 'Row Count'], [true, true, false])
    : Frame.empty(cols));
  ctx.log(`missing items (QC): ${fmtInt(ctx.get('df_missing_items').length)} rows`);
};
