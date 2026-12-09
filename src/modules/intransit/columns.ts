import { INPUT_BY_NAME, type InputFile } from '../../constants';
import type { Frame } from './frame';

/*
 * Column names of the input files, made robust to a channel renaming or restyling a header (user, 2026-12-09, after
 * Myntra_GRN's "STR Code" became "PO Code"). One place decides which header of a file is which of our columns:
 *   - the exact name;
 *   - else the same name written differently: case, spaces, '_' / '-' / '.' and other punctuation ignored
 *     ("Inward Qty" = "inward_qty" = " INWARD QTY ");
 *   - else one of the column's other names (InputFile.aliases), matched the same loose way.
 * The upload / robot check (catalog.ts) and the build (Context.readInput) both use it, so a rename is one line in
 * the catalog's aliases. Only the columns the catalog names are touched; a file that already has the exact name is
 * read as before.
 */

/** A header written loosely: lower case, letters and digits only. */
export const looseName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Our columns of a file: the required ones and every option of its "one of" lists. */
const columnsOf = (spec: InputFile): string[] => [...new Set([...spec.required, ...(spec.oneOf ?? []).flat()])];

export interface ColumnMatch {
  /** File header -> our column name, for the headers not written exactly as ours. */
  renames: Record<string, string>;
  /** Our columns that the file has, exactly or matched. */
  found: Set<string>;
}

/** Which of the file's headers are our columns (see the top of this file). Unknown file names match nothing. */
export const matchColumns = (name: string, header: readonly string[]): ColumnMatch => {
  const spec = INPUT_BY_NAME.get(name);
  const renames: Record<string, string> = {};
  const found = new Set<string>();
  if (!spec) return { renames, found };
  const used = new Set(header.filter((h) => columnsOf(spec).includes(h)));
  for (const col of columnsOf(spec)) {
    if (header.includes(col)) {
      found.add(col);
      continue;
    }
    const wanted = [col, ...(spec.aliases?.[col] ?? [])].map(looseName);
    // the column's own name first, then its other names in the catalog's order
    for (const w of wanted) {
      const h = header.find((x) => !used.has(x) && looseName(x) === w);
      if (h === undefined) continue;
      renames[h] = col;
      used.add(h);
      found.add(col);
      break;
    }
  }
  return { renames, found };
};

/** The input with its headers renamed to our column names; `renamed` lists "header -> column" for the log. */
export const withOurColumns = (name: string, df: Frame): { frame: Frame; renamed: string[] } => {
  const { renames } = matchColumns(name, df.columns);
  const renamed = Object.entries(renames).map(([from, to]) => `'${from}' as '${to}'`);
  return { frame: renamed.length ? df.rename(renames) : df, renamed };
};

/**
 * What changed in a file's header since the last copy (the early warning, 2026-12-09): columns added and gone, a
 * header only written differently (case, spaces, punctuation) counted as the same. Null when nothing changed.
 */
export const headerChange = (before: readonly string[], now: readonly string[]): { added: string[]; gone: string[] } | null => {
  const b = new Set(before.map(looseName));
  const n = new Set(now.map(looseName));
  const added = now.filter((c) => c.trim() && !b.has(looseName(c)));
  const gone = before.filter((c) => c.trim() && !n.has(looseName(c)));
  return added.length || gone.length ? { added, gone } : null;
};
