import { AppDataSource } from '../../config/data-source';
import { FK_ONLY_CHANNEL_IDS, OPW_EXCEL, OPW_MASTER, OPW_TYPE_BY_GROUP, TABLES } from '../../constants';
import { jsonOf } from '../d2c-transfers/settings';
import { bulkApplyFromExcel, bulkCheck, BulkResult, OpwActor } from './opw-masters.service';

/*
 * ONE-TIME load of the planners' Excel sheet "Channel TAT" into opw_channel_rules (npm run opw:load; user 2026-12-02).
 *   - an Excel name -> our channel by display name or alias, letters + digits only, any case ("Reliance Retail (Tira)" =
 *     "Reliance Retail(Tira)"); names that are not our channels (PEPIMS party names) are skipped and listed;
 *   - several Excel spellings of one channel must agree (TAT + group), else that channel is a conflict (skipped, listed);
 *   - only EMPTY fields are filled (a value set on the screen is never overwritten; re-runs change nothing);
 *   - PO type suggested from the group (OPW_TYPE_BY_GROUP), Planning corrects it; priority is left for Planning;
 *   - written through the bulk apply (same checks, all or nothing, History source excel_load).
 */

export interface ExcelRow { channel: string; group: string; tat: string }
export interface LoadPlan {
  sheetRows: number;
  matched: { channel: string; excelNames: string[]; group: string; tat: number | null; poType: string | null; fills: string[] }[];
  conflicts: { channel: string; rows: ExcelRow[] }[];
  skipped: ExcelRow[];
  ourChannelsNotInExcel: string[];
  result: BulkResult | null;
  /** The opw tables are not on this DB yet (migration not run): matching only, nothing checked against saved rules. */
  tableMissing: boolean;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The sheet's rows (header found by name, any case). */
export const excelRowsOf = (grid: string[][]): ExcelRow[] => {
  const hi = grid.findIndex((r) => r.some((c) => c.trim().toLowerCase() === OPW_EXCEL.COL_CHANNEL));
  if (hi < 0) throw new Error(`no "${OPW_EXCEL.COL_CHANNEL}" column in sheet "${OPW_EXCEL.SHEET}"`);
  const head = grid[hi].map((h) => h.trim().toLowerCase());
  const [ci, gi, ti] = [OPW_EXCEL.COL_CHANNEL, OPW_EXCEL.COL_GROUP, OPW_EXCEL.COL_TAT].map((c) => head.indexOf(c));
  if (gi < 0 || ti < 0) throw new Error(`columns "${OPW_EXCEL.COL_GROUP}" and "${OPW_EXCEL.COL_TAT}" needed (found: ${grid[hi].join(', ')})`);
  return grid.slice(hi + 1).map((r) => ({ channel: (r[ci] ?? '').trim(), group: (r[gi] ?? '').trim(), tat: (r[ti] ?? '').trim() })).filter((r) => r.channel);
};

const tatOf = (s: string): number | null => {
  const n = Number(s);
  return Number.isFinite(n) && s !== '' ? Math.round(n) : null;
};

export const loadChannelTat = async (rows: ExcelRow[], apply: boolean, by: OpwActor): Promise<LoadPlan> => {
  const channels = await AppDataSource.query<{ id: number; display_name: string; db_aliases: unknown; is_active: number }[]>(
    `SELECT id, display_name, db_aliases, is_active FROM ${TABLES.MASTER_CHANNELS} WHERE id NOT IN (${FK_ONLY_CHANNEL_IDS.join(',')})`);
  const byName = new Map<string, { id: number; name: string; active: boolean }>();
  for (const c of channels) {
    const ch = { id: Number(c.id), name: c.display_name, active: !!Number(c.is_active) };
    for (const n of [c.display_name, ...jsonOf<string[]>(c.db_aliases, [])]) {
      const k = norm(String(n));
      // the active channel wins when an old switched-off one has the same name
      if (k && (!byName.has(k) || (!byName.get(k)!.active && ch.active))) byName.set(k, ch);
    }
  }
  const [{ n }] = await AppDataSource.query<{ n: number }[]>('SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', [TABLES.OPW_CHANNEL_RULES]);
  const tableMissing = !Number(n);
  if (tableMissing && apply) throw new Error(`${TABLES.OPW_CHANNEL_RULES} is not on this DB: run the migration first`);
  const existing = tableMissing ? new Map<number, { po_type: string | null; closing_tat_days: number | null; channel_group: string | null }>() : new Map((await AppDataSource.query<{ channel_id: number; po_type: string | null; closing_tat_days: number | null; channel_group: string | null }[]>(
    `SELECT channel_id, po_type, closing_tat_days, channel_group FROM ${TABLES.OPW_CHANNEL_RULES}`)).map((r) => [Number(r.channel_id), r]));

  const per = new Map<number, { name: string; rows: ExcelRow[] }>();
  const skipped: ExcelRow[] = [];
  for (const r of rows) {
    const ch = byName.get(norm(r.channel));
    if (!ch) { skipped.push(r); continue; }
    const e = per.get(ch.id) ?? { name: ch.name, rows: [] };
    e.rows.push(r);
    per.set(ch.id, e);
  }

  const plan: LoadPlan = { sheetRows: rows.length, matched: [], conflicts: [], skipped, ourChannelsNotInExcel: [], result: null, tableMissing };
  const bulkRows: Record<string, string>[] = [];
  for (const [id, e] of per) {
    const tats = [...new Set(e.rows.map((r) => tatOf(r.tat)))];
    const groups = [...new Set(e.rows.map((r) => r.group.toLowerCase()))];
    if (tats.length > 1 || groups.length > 1) { plan.conflicts.push({ channel: e.name, rows: e.rows }); continue; }
    const group = e.rows[0].group;
    const tat = tats[0];
    const poType = OPW_TYPE_BY_GROUP[group.toLowerCase()] ?? null;
    const now = existing.get(id);
    const row: Record<string, string> = { channel: e.name };
    const fills: string[] = [];
    if (tat !== null && (now?.closing_tat_days ?? null) === null) { row.closingTatDays = String(tat); fills.push(`Closing TAT ${tat}`); }
    if (group && !now?.channel_group) { row.channelGroup = group; fills.push(`Group ${group}`); }
    if (poType && !now?.po_type) { row.poType = poType; fills.push(`PO type ${poType} (suggested)`); }
    plan.matched.push({ channel: e.name, excelNames: e.rows.map((r) => r.channel), group, tat, poType, fills });
    if (fills.length || !now) bulkRows.push(row);
  }
  plan.ourChannelsNotInExcel = channels.filter((c) => Number(c.is_active) && !per.has(Number(c.id))).map((c) => c.display_name).sort();
  plan.matched.sort((a, b) => a.channel.localeCompare(b.channel));

  if (bulkRows.length && !tableMissing) {
    const body = { rows: bulkRows, remark: `Excel "${OPW_EXCEL.SHEET}" load` };
    plan.result = apply ? await bulkApplyFromExcel(OPW_MASTER.CHANNEL_RULE, body, by) : await bulkCheck(OPW_MASTER.CHANNEL_RULE, body, by);
  }
  return plan;
};
