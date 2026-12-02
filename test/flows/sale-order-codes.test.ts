import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { SALE_ORDER_TYPE, saleOrderCode, saleTypeOfChannel } from '../../src/constants';
import { saleTypeFor } from '../../src/modules/po-pipeline/po-save.service';
import { closeDb, db, insert, resetDb } from '../helpers/db';

/*
 * Sale order code erp_<type>_<yyyymmdd><serial>, small letters (PM / user 2026-12-02): b2b / b2c by the channel's type in
 * the Channel master (anything but B2C, also empty = b2b), ins / mkt / oth for bulk orders, int for D2C transfers.
 */
beforeEach(resetDb);
afterAll(closeDb);

describe('sale order codes', () => {
  it('format: erp_<type>_<yyyymmdd><serial, 3+ digits>', () => {
    expect(saleOrderCode(SALE_ORDER_TYPE.B2B, '2026-12-02', 1)).toBe('erp_b2b_20261202001');
    expect(saleOrderCode(SALE_ORDER_TYPE.MARKETING, '2026-12-02', 1234)).toBe('erp_mkt_202612021234');
    expect(Object.values(SALE_ORDER_TYPE)).toEqual(['b2b', 'b2c', 'ins', 'mkt', 'oth', 'int']);
  });

  it('channel type: B2C (any case / spaces) = b2c, anything else or empty = b2b', () => {
    expect([saleTypeOfChannel('B2C'), saleTypeOfChannel(' b2c '), saleTypeOfChannel('B2B'), saleTypeOfChannel(null), saleTypeOfChannel('')]).toEqual(['b2c', 'b2c', 'b2b', 'b2b', 'b2b']);
  });

  it('a channel PO takes its type from the Channel master (unknown channel / no type = b2b)', async () => {
    await insert('master_channels', { id: 801, slug: 'amz_t', display_name: 'Amazon T', has_processor: 1, is_active: 1, channel_type: 'B2C' });
    await insert('master_channels', { id: 802, slug: 'scale_t', display_name: 'Scale T', has_processor: 0, is_active: 1, channel_type: null });
    const d = await db();
    expect([await saleTypeFor(d, 'Amazon T'), await saleTypeFor(d, 'amazon t'), await saleTypeFor(d, 'Scale T'), await saleTypeFor(d, 'Nobody'), await saleTypeFor(d, null)])
      .toEqual(['b2c', 'b2c', 'b2b', 'b2b', 'b2b']);
  });
});
