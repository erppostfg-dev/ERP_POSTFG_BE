/*
 * D2C transfers: put back the inward PO codes made by hand in Uniware (user, 2026-12-01).
 *
 *   npm run d2c:inward-codes            dry run: lists what would change, writes nothing
 *   npm run d2c:inward-codes -- --apply  writes it (logged in each transfer's History)
 *
 * Why: the warehouses typed these codes in PEPIMS's "PO Number (Inward - CWH)" and the PEPIMS sync brought them over,
 * but before PR #32 the D2C sync emptied the field when the tool's own inward PO was cancelled in Uniware (28 Nov). The
 * PEPIMS sync does not bring them back (PEPIMS did not change since). With the codes back, the D2C sync takes them onto
 * the waiting invoices (sync-plan planAdoption) and follows their GRN.
 * What: every D2C transfer linked to a PEPIMS PO whose PEPIMS value has codes the tool did not make, while ours is
 * empty or holds only the tool's own codes: ours becomes our codes + PEPIMS's (each once). PEPIMS is only read.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { AppDataSource } from '../config/data-source';
import { env } from '../config/env';
import { PEPIMS_PO_TABLES, SHIPMENT_LOG_ACTION, SHIPMENT_LOG_SOURCE, TABLES } from '../constants';
import { inwardCodesAreOurs, typedInwardCodes } from '../modules/d2c-transfers/sync-plan';
import { lockTransfer, writeLogs } from '../modules/d2c-transfers/transfers.service';

const REMARK = "put back from PEPIMS: inward PO made by hand in Uniware (emptied by the D2C sync on a cancelled tool inward PO)";

const main = async (): Promise<void> => {
  const apply = process.argv.includes('--apply');
  await AppDataSource.initialize();
  const db = String(AppDataSource.options.database);
  const rows = await AppDataSource.query<{ uid: string | number; tc: string; ours: string | null; pep: string | null }[]>(
    `SELECT p.uid, p.transferCode tc, p.poNumberInwardCWH ours, s.poNumberInwardCWH pep
       FROM ${TABLES.MASTER_PURCHASE_ORDERS} p
       JOIN ${TABLES.PEPIMS_SYNC_LINKS} l ON l.po_uid = p.uid
       JOIN \`${env.pepimsSync.sourceDb}\`.${PEPIMS_PO_TABLES.PO} s ON s.uid = l.pepims_uid
      WHERE p.transferCode IS NOT NULL AND s.poNumberInwardCWH IS NOT NULL AND TRIM(s.poNumberInwardCWH) <> ''
      ORDER BY p.uid`,
  );
  const todo = rows.flatMap((r) => {
    const typed = typedInwardCodes(r.pep);
    if (!typed.length || !inwardCodesAreOurs(r.ours)) return [];
    const mine = (r.ours ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const next = [...new Set([...mine, ...typed])].join(', ').slice(0, 255);
    return next === (r.ours ?? '') ? [] : [{ uid: String(r.uid), tc: r.tc, from: r.ours, to: next }];
  });
  console.log(`${db}: ${rows.length} D2C transfer(s) with an inward PO in PEPIMS; ${todo.length} to put back${apply ? '' : ' (dry run: --apply writes)'}`);
  for (const t of todo) console.log(`  ${t.tc} (uid ${t.uid}): ${t.from ?? '(empty)'} -> ${t.to}`);
  if (apply) {
    const batch = randomUUID();
    for (const t of todo) {
      await AppDataSource.transaction(async (m) => {
        const cur = await lockTransfer(m, t.uid);
        if ((cur.poNumberInwardCWH ?? null) !== (t.from ?? null)) { console.log(`  ${t.tc}: changed meanwhile, left`); return; }
        await m.query(`UPDATE ${TABLES.MASTER_PURCHASE_ORDERS} SET poNumberInwardCWH = ?, updatedAt = NOW(6) WHERE uid = ?`, [t.to, t.uid]);
        await writeLogs(m, [{ uid: t.uid, action: SHIPMENT_LOG_ACTION.FIELD_CHANGED, field: 'poNumberInwardCWH', oldValue: t.from, newValue: t.to, remark: REMARK }],
          batch, null, SHIPMENT_LOG_SOURCE.SCRIPT);
      });
    }
    console.log(`written: ${todo.length}. The next D2C sync takes them onto their invoices and reads their GRN.`);
  }
  await AppDataSource.destroy();
};

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
