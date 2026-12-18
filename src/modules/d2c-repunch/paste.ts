import { REPUNCH_TEXT } from '../../constants/d2c-repunch';
import { parseCutoff } from './rules';

/*
 * The operator's paste (2026-12-17, port of Abhiraj's app.parse_pairs): one order per line, "CODE  DATE" separated by a
 * tab, comma, semicolon or spaces (straight out of a sheet). A line with only a code is KEPT with no date of its own: a
 * shared "date for lines without one" may fill it (the run is refused if nothing does). An unreadable date is an error,
 * never "no date": a misread date silently turns the newer-order guard off for that row.
 */

export interface ParsedPaste {
  /** code -> start-of-day ms of its list date; null = no date on the line, or unreadable (see errors). */
  cutoffs: Map<string, number | null>;
  /** Codes in paste order, each once (the first line wins). */
  codes: string[];
  /** Codes whose line had a date that could not be read: SKIPPED_BAD_DATE, never filled by the shared date. */
  badDates: Set<string>;
  errors: string[];
}

export const parsePairs = (input: string | null | undefined): ParsedPaste => {
  const cutoffs = new Map<string, number | null>();
  const codes: string[] = [];
  const errors: string[] = [];
  const badDates = new Set<string>();
  let undated = 0;
  for (const raw of (input ?? '').split(/[\r\n]+/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/[\t,;]+|\s+/).filter(Boolean);
    const code = (parts[0] ?? '').trim();
    if (!code || cutoffs.has(code)) continue;
    codes.push(code);
    if (parts.length < 2) { cutoffs.set(code, null); undated++; continue; }
    const rest = parts.slice(1).join(' ').trim();
    const ms = parseCutoff(rest);
    cutoffs.set(code, ms);
    if (ms === null) { badDates.add(code); errors.push(REPUNCH_TEXT.BAD_DATE(code, rest)); }
  }
  if (undated) errors.push(REPUNCH_TEXT.NO_DATE(undated));
  return { cutoffs, codes, badDates, errors };
};

/**
 * The shared list date fills only the lines with NO date (a line's own date always wins; an unreadable one stays an
 * error: the person typed something, and it was not this).
 */
export const fillSharedDate = (paste: ParsedPaste, shared: number | null): void => {
  if (shared === null) return;
  for (const [code, ms] of paste.cutoffs) if (ms === null && !paste.badDates.has(code)) paste.cutoffs.set(code, shared);
};
