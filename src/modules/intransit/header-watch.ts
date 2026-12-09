import fsp from 'fs/promises';
import path from 'path';
import { AppDataSource } from '../../config/data-source';
import { APP_STATE_KEY, HEADER_SCAN_BYTES, INPUT_CATALOG, INTRANSIT_TEMPLATE_NAME, TABLES } from '../../constants';
import { headerOf } from './catalog';
import { headerChange } from './columns';

/*
 * The early warning on input headers (user, 2026-12-09, after Myntra_GRN's "STR Code" became "PO Code"): each D2C
 * build compares every input's header with the last copy a build read, and says when a channel added, dropped or
 * renamed a column - also when the build still passes, so a change is seen before it breaks anything. Never fails
 * the build.
 */

export interface SeenHeader {
  columns: string[];
  day: string;
}

export interface HeaderStore {
  read(file: string): Promise<SeenHeader | null>;
  save(file: string, seen: SeenHeader): Promise<void>;
}

const keyOf = (file: string): string => `${APP_STATE_KEY.INTRANSIT_HEADERS}:${file}`;

/** The last headers, in app_state (one row per input file). */
export const dbHeaderStore: HeaderStore = {
  async read(file) {
    const [row] = (await AppDataSource.query(`SELECT value FROM ${TABLES.APP_STATE} WHERE state_key = ?`, [keyOf(file)])) as { value: unknown }[];
    if (!row?.value) return null;
    return (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) as SeenHeader;
  },
  async save(file, seen) {
    await AppDataSource.query(
      `INSERT INTO ${TABLES.APP_STATE} (state_key, value, updated_at) VALUES (?, CAST(? AS JSON), ?)
       ON DUPLICATE KEY UPDATE value = CAST(? AS JSON), updated_at = ?`,
      [keyOf(file), JSON.stringify(seen), new Date(), JSON.stringify(seen), new Date()],
    );
  },
};

const shortList = (cols: string[]): string => (cols.length > 8 ? `${cols.slice(0, 8).join(', ')} and ${cols.length - 8} more` : cols.join(', '));

/**
 * One line per input whose header changed since the last copy ("Myntra_GRN.csv: columns changed since 2026-12-08 -
 * new: PO Code; gone: STR Code"). The headers read now become the last ones. A file the folder does not have, the
 * template and an unreadable file are skipped; a store that fails is one line in the log, never a warning.
 */
export const watchHeaders = async (inputDir: string, day: string, store: HeaderStore, log: (line: string) => void): Promise<string[]> => {
  const out: string[] = [];
  for (const spec of INPUT_CATALOG) {
    if (spec.name === INTRANSIT_TEMPLATE_NAME || !/\.csv$/i.test(spec.name)) continue;
    let columns: string[];
    try {
      const fh = await fsp.open(path.join(inputDir, spec.name), 'r');
      try {
        const buf = Buffer.alloc(HEADER_SCAN_BYTES);
        const { bytesRead } = await fh.read(buf, 0, HEADER_SCAN_BYTES, 0);
        columns = headerOf(new Uint8Array(buf.subarray(0, bytesRead))).filter(Boolean);
      } finally {
        await fh.close();
      }
    } catch {
      continue; // no copy of this file in the build
    }
    if (!columns.length) continue;
    try {
      const before = await store.read(spec.name);
      const change = before ? headerChange(before.columns, columns) : null;
      if (change && before) {
        const parts = [change.added.length ? `new: ${shortList(change.added)}` : '', change.gone.length ? `gone: ${shortList(change.gone)}` : ''].filter(Boolean);
        out.push(`${spec.name}: columns changed since ${before.day} - ${parts.join('; ')}`);
      }
      if (!before || change || before.day !== day) await store.save(spec.name, { columns, day });
    } catch (err) {
      log(`headers: ${spec.name} not compared (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return out;
};
