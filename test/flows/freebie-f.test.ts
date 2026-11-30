import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { CHANNELS } from '../../src/constants';
import { MasterDataReader } from '../../src/modules/po-validation/master-data';
import { validatePo } from '../../src/modules/po-validation/validate-po';
import { api, loginAs } from '../helpers/auth';
import { closeDb, db, insert, resetDb, rows } from '../helpers/db';
import { s3Objects } from '../helpers/fake-s3';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo, type Upload } from '../helpers/po-flow';

/*
 * Freebies (user + PM 2026-11-30): a channel SKU mapped to one of our _F codes is a free item the warehouse stickers.
 * The saved PO line (PO Overview) keeps the _F code; the Uniware CSV punches the code without it, at the PO's own token
 * price (min Rs 0.01), as PEPIMS did. The _F row may be inactive in the SKU master; the base SKU must be active.
 * Seeded: BB-TEST-ITEM-1 -> MCAFF_TEST_001 (paid line). Added here: BB-FREE-1 -> MCAFF_TEST_001_F (inactive _F row).
 */
const V = '/api/v1';
const FREE_CODE = 'BB-FREE-1';
let m: Masters;
let freeCode: string;

const sql = async (q: string, params: unknown[] = []) => (await db()).query(q, params);
const addSku = (pepCode: string, isActive = 1, finalPepCode: string | null = null) =>
  insert('master_skus', { pep_code: pepCode, product_name: `Freebie ${pepCode}`, brand_name: 'mCaffeine', product_type: 'SIMPLE', mrp: 499, gst_tax_type: '18', is_active: isActive, final_pep_code: finalPepCode, created_at: new Date(), updated_at: new Date() });
const addFreebieRow = (pepCode: string) =>
  insert('master_channel_skus', { pep_code: pepCode, channel_id: m.channelId, channel_name: 'BigBasket', channel_code: FREE_CODE, product_name: 'Free sample', brand_name: 'mCaffeine', mrp: 499, margin: 0.3, rate_after_margin: 349.3, is_active: 1 });

/** The seeded paid line + 500 free units at Rs 0.002 (line value Rs 1, MRP Rs 0.002), as Nykaa / Tira send them. */
const po = (overrides = {}) => {
  const base = bigBasketPo(m);
  const paid = base.line_items[0];
  return bigBasketPo(m, {
    total_line_items: 2, total_qty: 510, po_value: 3494, net_amount: 3494,
    line_items: [paid, { ...paid, line_no: 2, channel_sku_code: FREE_CODE, description: 'Free sample', qty: 500, channel_mrp: 0.002, landing_rate: 0.002, line_total: 1 }],
    ...overrides,
  });
};
const validate = async () => validatePo(po(), await new MasterDataReader(await db()).forChannel(CHANNELS.BIGBASKET), new Date('2026-10-30T06:00:00Z'));

/** The CSV line of the freebie: [Sale Order Item Code, Item SKU Code, Selling Price]. */
const csvFree = (u: Upload) => {
  const csv = s3Objects().get(u.uniware_csv_url!.replace(/^s3:\/\/[^/]+\//, ''))!;
  const cells = csv.trim().split(/\r?\n/)[2].split(',');
  return [cells[4], cells[6], cells[8]];
};
const saved = async (u: Upload) =>
  rows<{ skuCode: string; poValue: string; gmv: string }>('SELECT skuCode, poValue, gmv FROM details_purchase_orders WHERE shipmentOrderId = ? ORDER BY CAST(srNo AS UNSIGNED)', [u.po_uid]);

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  freeCode = `${m.pepCode}_F`;
});
afterAll(closeDb);

describe('a freebie (_F) line', () => {
  it('saved PO line keeps _F, the CSV punches the code without it at the PO price (min Rs 0.01); no price / MRP issue; total by the PO value', async () => {
    await addSku(freeCode, 0); // the _F row is inactive, as most are in the master
    await addFreebieRow(freeCode);
    const v = await validate();
    expect(v.issues).toEqual([]);
    expect(v.lines[1]).toMatchObject({ pepCode: freeCode, punchCode: m.pepCode, freebie: true, ourRate: 0.01, ourMrp: 0, poLineValue: 1 });
    expect(v.totals).toMatchObject({ poValue: 3494, ourValue: 3494, difference: 0 });

    const u = await runPo(po());
    expect(u.status).toBe('completed');
    expect(csvFree(u)).toEqual([m.pepCode, m.pepCode, '0.01']);
    const lines = await saved(u);
    expect(lines.map((l) => l.skuCode)).toEqual([m.pepCode, freeCode]);
    expect(Number(lines[1].poValue)).toBe(1);
  });

  it('final_pep_code naming an active code wins over cutting _F', async () => {
    await addSku('MCAFF_TEST_009');
    await addSku(freeCode, 0, 'MCAFF_TEST_009');
    await addFreebieRow(freeCode);
    expect((await validate()).lines[1]).toMatchObject({ pepCode: freeCode, punchCode: 'MCAFF_TEST_009' });
  });

  it('the code without _F is not in our master: review (SKU), says what to add', async () => {
    await sql('UPDATE master_channel_skus SET pep_code = ? WHERE id = ?', ['MCAFF_GONE_F', m.channelSkuId]);
    await addSku('MCAFF_GONE_F', 0);
    const v = await validatePo(bigBasketPo(m), await new MasterDataReader(await db()).forChannel(CHANNELS.BIGBASKET), new Date('2026-10-30T06:00:00Z'));
    expect(v.issues.map((i) => [i.type, i.message])).toEqual([['SKU_NOT_MAPPED', expect.stringContaining('its code without _F (MCAFF_GONE) is not in the PEP SKU master')]]);
  });

  it('the base SKU switched off: review (inactive), as for any line', async () => {
    await addSku(freeCode, 0);
    await addFreebieRow(freeCode);
    await sql('UPDATE master_skus SET is_active = 0 WHERE pep_code = ?', [m.pepCode]);
    const v = await validate();
    expect(v.issues.some((i) => i.type === 'SKU_NOT_MAPPED' && String(i.message).includes(`${m.pepCode} is inactive`))).toBe(true);
  });

  it('the paid line next to it is a normal line: our rate, no freebie mark', async () => {
    const v = await validate(); // BB-FREE-1 not mapped at all -> SKU issue; the paid line is unchanged
    expect(v.lines[0]).toMatchObject({ pepCode: m.pepCode, punchCode: m.pepCode, ourRate: 349.3 });
    expect(v.lines[0].freebie).toBeUndefined();
  });

  it('the review panel marks the freebie and its punch code', async () => {
    await addSku(freeCode, 0);
    await addFreebieRow(freeCode);
    const reviewer = await loginAs('operations-executive');
    const u = await runPo(po({ po_number: 'IRA90000003', delivery_facility_code: 'WMS-UNKNOWN', delivery_pincode: '999999' }));
    expect(u.status).toBe('needs_review');
    const detail = await api().get(`${V}/po-review/${u.id}`).set('Cookie', reviewer.cookie).expect(200);
    const lines = (detail.body as { data: { lines: { pepCode: string; punchCode: string; freebie: boolean }[] } }).data.lines;
    expect(lines.map((l) => [l.pepCode, l.punchCode, l.freebie])).toEqual([[m.pepCode, m.pepCode, false], [freeCode, m.pepCode, true]]);
  });
});
