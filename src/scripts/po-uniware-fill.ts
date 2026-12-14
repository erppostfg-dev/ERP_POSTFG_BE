/*
 * One-time fill of EMPTY PO Overview columns from what the PO Uniware sync already stored (2026-12-09, user). New answers
 * fill by themselves in the sync (fill-empty.ts); this catches the POs read before that. No Uniware call: it reads only
 * po_uniware_state + the 5 columns of the PO (dispatch date, invoice number / date / value, delivery date), in chunks
 * of FILL_CHUNK POs with a pause, only POs fully out in Uniware with at least one of those columns empty, never D2C
 * transfers (Ajay's sync). Each write re-checks "still empty" in SQL, so a value typed meanwhile is never overwritten.
 * History row per filled field (source uniware, remark FILL_REMARK). DRY RUN by default; --apply writes. Safe to re-run.
 *
 *   npm run po:uniware-fill [-- --apply]
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { AppDataSource } from '../config/data-source';
import { PO_UNIWARE_SYNC, SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, TABLES } from '../constants';
import { ShipmentLog } from '../entities';
import { fillEmpty, type FillView } from '../modules/po-uniware-sync/fill-empty';

const APPLY = process.argv.includes('--apply');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const COLS = PO_UNIWARE_SYNC.FILL_EMPTY.map((f) => f.col);
const isEmpty = (c: string) => `(p.${c} IS NULL${c === 'invoiceChallanNumber' ? ` OR TRIM(p.${c}) = ''` : ''})`;

type Row = { uid: string } & Record<string, unknown>;

const main = async (): Promise<void> => {
  await AppDataSource.initialize();
  console.log(APPLY ? `APPLY -> ${AppDataSource.options.database}` : 'DRY RUN: nothing is written');
  const per: Record<string, number> = Object.fromEntries(COLS.map((c) => [c, 0]));
  let pos = 0;
  let last = '0';
  try {
    for (;;) {
      const rows = await AppDataSource.query<Row[]>(
        `SELECT p.uid, ${COLS.map((c) => `p.${c}`).join(', ')}, u.fully_dispatched fullyDispatched, u.so_status soStatus, u.dispatch_date dispatchDate_u,
                u.invoice_codes invoiceCodes, u.invoice_date invoiceDate_u, u.invoice_value invoiceValue_u, u.delivered_date deliveredDate
           FROM ${TABLES.PO_UNIWARE_STATE} u JOIN ${TABLES.MASTER_PURCHASE_ORDERS} p ON p.uid = u.po_uid
          WHERE u.po_uid > ? AND p.transferCode IS NULL AND (u.fully_dispatched = 1 OR u.so_status = 'COMPLETE')
            AND (${COLS.map(isEmpty).join(' OR ')})
          ORDER BY u.po_uid LIMIT ?`, [last, PO_UNIWARE_SYNC.FILL_CHUNK]);
      if (!rows.length) break;
      last = String(rows[rows.length - 1].uid);
      const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : (v as string | null));
      const work = rows.map((r) => {
        const v: FillView = { fullyDispatched: Number(r.fullyDispatched), soStatus: r.soStatus as string | null, dispatchDate: day(r.dispatchDate_u),
          invoiceCodes: r.invoiceCodes as string | null, invoiceDate: day(r.invoiceDate_u), invoiceValue: typeof r.invoiceValue_u === 'string' || typeof r.invoiceValue_u === 'number' ? `${r.invoiceValue_u}` : null, deliveredDate: day(r.deliveredDate) };
        return { uid: String(r.uid), ...fillEmpty(r, v) };
      }).filter((w) => w.logs.length);
      for (const w of work) { pos++; for (const l of w.logs) per[l.field]++; }
      if (APPLY && work.length) {
        await AppDataSource.transaction(async (m) => {
          const now = new Date();
          for (const w of work) {
            const cols = Object.keys(w.set);
            await m.query(`UPDATE ${TABLES.MASTER_PURCHASE_ORDERS} p SET ${cols.map((c) => `p.${c} = IF(${isEmpty(c)}, ?, p.${c})`).join(', ')}, p.updatedAt = ? WHERE p.uid = ?`,
              [...cols.map((c) => w.set[c as keyof typeof w.set]), now, w.uid]);
          }
          const batchId = randomUUID();
          await m.getRepository(ShipmentLog).insert(work.flatMap((w) => w.logs.map((l) => ({
            shipmentUid: w.uid, userId: null, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, source: SHIPMENT_LOG_SOURCE.UNIWARE, fieldName: l.field, lineId: null,
            batchId, oldValue: null, newValue: String(l.newValue), remark: PO_UNIWARE_SYNC.FILL_REMARK, uniwareStatus: null,
          }))));
        });
      }
      await sleep(PO_UNIWARE_SYNC.FILL_PAUSE_MS);
    }
    console.log(`${pos} PO(s) ${APPLY ? 'filled' : 'to fill'}: ${COLS.map((c) => `${c} ${per[c]}`).join(', ')}`);
    if (!APPLY) console.log('Dry run only. Add --apply to write.');
  } finally {
    await AppDataSource.destroy();
  }
};

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
