import { describe, expect, it } from 'vitest';
import { DETAIL_COLS, detailRow, planDetailUpdates, uniwareValue, DETAIL_FIELDS } from '../details';

describe('item details: Uniware owns dimensions / weight / shelf life / expiry rule (2026-12-09)', () => {
  const d = { skuCode: 'A1', length: 50, width: '60', height: 0, weight: null, shelfLife: 730, determineExpiryFrom: ' EXPIRY_DATE ' };

  it('a Uniware value counts only when given and above 0 (text: not blank)', () => {
    const v = Object.fromEntries(DETAIL_FIELDS.map((f) => [f.col, uniwareValue(d, f)]));
    expect(v).toEqual({ length_mm: 50, width_mm: 60, height_mm: null, weight_g: null, shelf_life: 730, determine_expiry_from: 'EXPIRY_DATE' });
  });

  it('ours changes where Uniware differs; same value or a Uniware blank leaves it', () => {
    const items = new Map([['a1', d], ['B2', null]]);
    const up = planDetailUpdates(items, [
      { id: '1', code: 'A1', values: { length_mm: '50.00', width_mm: '1.00', height_mm: '12.00', weight_g: '5.00', shelf_life: null, determine_expiry_from: 'EXPIRY_DATE' } },
      { id: '2', code: 'B2', values: { length_mm: null } },
    ]);
    expect(up).toEqual([{ id: '1', code: 'A1', set: { width_mm: 60, shelf_life: 730 }, changes: [
      { code: 'A1', field: 'widthMm', old: '1.00', new: 60 }, { code: 'A1', field: 'shelfLife', old: null, new: 730 },
    ] }]);
  });

  it('a details row has one value per column, the raw item last but one', () => {
    const r = detailRow(7, 'A1', d, new Date('2026-12-09T00:00:00Z'));
    expect(r).toHaveLength(DETAIL_COLS.length);
    expect(r[0]).toBe(7);
    expect(JSON.parse(r[DETAIL_COLS.indexOf('item_json')] as string)).toEqual(d);
  });
});
