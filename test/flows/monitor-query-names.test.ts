import { describe, expect, it } from 'vitest';
import { latestAs, rowOf } from '../../src/modules/monitor/query-names';

/*
 * Admin > Monitor queries (2026-12-02): CloudWatch refuses a result named like a log field ("Cycle found in operation
 * dependency graph"), which emptied the Errors and People & Errors cards. Results are named r_<name>; rows read back
 * without the prefix.
 */
describe('Monitor query result names', () => {
  it('latestAs never names the result like the field', () => {
    expect(latestAs('error')).toBe('latest(error) as r_error');
    expect(latestAs('errorCode', 'code')).toBe('latest(errorCode) as r_code');
  });

  it('rowOf drops the prefix and @ptr, keeps other names', () => {
    expect(rowOf([{ field: 'r_error', value: 'boom' }, { field: 'n', value: '3' }, { field: '@ptr', value: 'x' }, { field: 'r_status' }]))
      .toEqual({ error: 'boom', n: '3', status: '' });
  });
});
