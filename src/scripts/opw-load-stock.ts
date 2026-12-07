/*
 * Open PO Working: load the daily stock now (modules/po-working/opw-stock.ts) from the robot's daily Uniware files in
 * this server's S3 bucket (read only). DRY RUN by default: reads the files and prints the counts, writes nothing (works
 * before the migration). The server does the same by itself every hour (not on a laptop); the screen has a Refresh button.
 *
 *   npm run opw:load-stock -- [--day YYYY-MM-DD] [--apply --by <email>]
 * --apply writes a new load into the opw_stock_* / opw_so_lines tables (needs the user's OK; prod: PROD_CHECKLIST first).
 */
import 'reflect-metadata';
import { AppDataSource } from '../config/data-source';
import { OPW_STOCK } from '../constants';
import { User } from '../entities';
import { loadStock } from '../modules/po-working/opw-stock';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes('--apply');
const USAGE = 'usage: npm run opw:load-stock -- [--day YYYY-MM-DD] [--apply --by <email>]';

const main = async () => {
  const day = arg('day');
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(USAGE);
  await AppDataSource.initialize();
  const email = arg('by');
  if (APPLY && !email) throw new Error(`--apply needs --by <email>\n${USAGE}`);
  const user = email ? await AppDataSource.getRepository(User).findOneBy({ email }) : null;
  if (email && !user) throw new Error(`no user ${email}`);

  const r = await loadStock({ day, trigger: OPW_STOCK.TRIGGER.SCRIPT, by: { id: user?.id ?? null }, apply: APPLY });
  console.log(`${APPLY ? 'APPLIED' : 'DRY RUN'} on ${String(AppDataSource.options.database)}: data as of ${r.dataDay}${r.loadId ? ` (load ${r.loadId})` : ''}`);
  for (const f of r.files) console.log(`  ${f.name}: ${f.day}  ${f.key}`);
  const c = r.counts;
  if (c) {
    console.log(`  mother warehouses: ${c.warehouses.join(', ')}${c.warehousesWithoutStock.length ? ` (no stock rows: ${c.warehousesWithoutStock.join(', ')})` : ''}`);
    console.log(`  shelfwise ${c.shelfwise.rows} rows (${c.shelfwise.keptRows} of the mother warehouses), snapshot ${c.snapshot.rows} (${c.snapshot.keptRows}), sale orders ${c.saleOrders.rows} (open lines ${c.saleOrders.openLines}, POs ${c.saleOrders.openPos})`);
    console.log(`  closed sale orders (POs) ${c.saleOrders.closedPos}; purchase orders ${c.purchases.missing ? 'file missing' : `${c.purchases.rows} rows, open lines ${c.purchases.openLines}, units ${c.purchases.units}`}`);
    for (const [w, v] of Object.entries(c.byWarehouse)) console.log(`  ${w}: ${Object.entries(v).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  }
};

main()
  .then(() => AppDataSource.destroy())
  .catch(async (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
    process.exit(1);
  });
