import { MONITOR } from '../../constants';

/*
 * Result names in our Logs Insights queries (2026-12-02): CloudWatch refuses a result named like a log field
 * ("Cycle found in operation dependency graph", e.g. `latest(error) as error`); that emptied Admin > Monitor's Errors and
 * People & Errors cards on dev and prod. Queries name such results r_<name> (latestAs) and rowOf drops the prefix again,
 * so the code still reads row.error / row.status.
 */

/** `latest(field) as r_<name>` (name = field by default). */
export const latestAs = (field: string, name = field): string => `latest(${field}) as ${MONITOR.RESULT_PREFIX}${name}`;

/** One result row as field -> value: no "@ptr", RESULT_PREFIX dropped (r_error -> error). */
export const rowOf = (row: { field?: string; value?: string }[]): Record<string, string> =>
  Object.fromEntries(
    row
      .filter((f) => f.field && f.field !== '@ptr')
      .map((f) => [f.field!.startsWith(MONITOR.RESULT_PREFIX) ? f.field!.slice(MONITOR.RESULT_PREFIX.length) : f.field!, f.value ?? '']),
  );
