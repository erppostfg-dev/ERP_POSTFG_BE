import { describe, expect, it } from 'vitest';
import { entityOfFacility } from '../stages/entity';

describe('entityOfFacility', () => {
  it('is Kreative for the HYP_B2B warehouses, in any case', () => {
    expect(entityOfFacility('HYP_B2B_MUM2')).toBe('Kreative');
    expect(entityOfFacility('hyp_b2b_ggn')).toBe('Kreative');
    expect(entityOfFacility(' HYP_B2B_KOL ')).toBe('Kreative');
  });

  it('is Pep everywhere else, HYP SKUs and other HYP facilities included', () => {
    expect(entityOfFacility('MUM_WAREHOUSE2')).toBe('Pep');
    expect(entityOfFacility('HYP_SRGGN')).toBe('Pep');
    expect(entityOfFacility('BLR8')).toBe('Pep');
    expect(entityOfFacility('')).toBe('Pep');
  });
});
