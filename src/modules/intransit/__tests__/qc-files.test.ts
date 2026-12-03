import { describe, expect, it } from 'vitest';
import { QC_GRN_RECEIVED_COLUMN } from '../../../constants';
import { mergeGrn, readQcFile, rowsReceivedBy } from '../qc/files';
import { textXlsx } from '../sources/files';

/*
 * QC files on the server (2026-12-02): an upload / mail attachment checked and read as one table (header anywhere in the
 * first rows, every sheet), and GRN files merged into their history (newest wins per group, 95 days kept).
 */

const csv = (rows: string[][]): Uint8Array => new TextEncoder().encode(rows.map((r) => r.join(',')).join('\n'));
const R = QC_GRN_RECEIVED_COLUMN;

describe('readQcFile', () => {
  it('reads a CSV with the required columns (headers trimmed)', () => {
    const t = readQcFile('Zepto_GRN.csv', csv([[' PO Code ', 'GRN Code', 'GRN Quantity'], ['P1', 'G1', '5'], ['', '', '']]));
    expect(t.problems).toEqual([]);
    expect(t.rows).toEqual([['PO Code', 'GRN Code', 'GRN Quantity'], ['P1', 'G1', '5']]);
  });
  it('names the missing columns', () => {
    const t = readQcFile('Zepto_GRN.csv', csv([['PO Code', 'Qty'], ['P1', '5']]));
    expect(t.problems[0]).toMatch(/PO Code, GRN Quantity/);
  });
  it('xlsx: header below a title, every sheet with that header joined (columns by name)', () => {
    const raw = textXlsx([
      { name: 'A', rows: [['Purplle GRN'], [], ['PO NUMBER', 'GRN QUANTITY (SUM)'], ['PU1', '3']] },
      { name: 'B', rows: [['GRN QUANTITY (SUM)', 'PO NUMBER'], ['4', 'PU2']] },
      { name: 'Notes', rows: [['nothing here']] },
    ]);
    const t = readQcFile('Purplle_GRN.csv', raw);
    expect(t.problems).toEqual([]);
    expect(t.rows).toEqual([['PO NUMBER', 'GRN QUANTITY (SUM)'], ['PU1', '3'], ['PU2', '4']]);
  });
  it('an unknown name is refused', () => {
    expect(readQcFile('FK_GRN.csv', csv([['a'], ['1']])).problems[0]).toMatch(/not a QC input/);
  });
});

describe('mergeGrn', () => {
  it('first file: rows get the day they came in; rows with no PO left out', () => {
    const m = mergeGrn('BigBasket_GRN.csv', null, [['PO No', 'GRN No', 'Accepted Quantity'], ['B1', 'G1', '2'], ['', '', '9']], '2026-12-02');
    expect(m).toEqual([['PO No', 'GRN No', 'Accepted Quantity', R], ['B1', 'G1', '2', '2026-12-02']]);
  });
  it('a group in the new file replaces its history rows; other groups stay (BigBasket PO + GRN No)', () => {
    const h = [['PO No', 'GRN No', 'Accepted Quantity', R], ['B1', 'G1', '2', '2026-11-01'], ['B1', 'G2', '3', '2026-11-02']];
    const m = mergeGrn('BigBasket_GRN.csv', h, [['PO No', 'GRN No', 'Accepted Quantity'], ['b1 ', 'g2', '4']], '2026-12-02');
    expect(m.slice(1)).toEqual([['B1', 'G1', '2', '2026-11-01'], ['b1 ', 'g2', '4', '2026-12-02']]);
  });
  it('Blinkit: the newest mail of a PO replaces all of its rows', () => {
    const h = [['po_number', 'Item Code', 'Quantity - GRN', R], ['P1', 'I1', '5', '2026-11-20'], ['P1', 'I2', '5', '2026-11-20'], ['P2', 'I1', '1', '2026-11-20']];
    const m = mergeGrn('Blinkit_GRN.csv', h, [['po_number', 'Item Code', 'Quantity - GRN'], ['P1', 'I1', '7']], '2026-12-01');
    expect(m.slice(1)).toEqual([['P2', 'I1', '1', '2026-11-20'], ['P1', 'I1', '7', '2026-12-01']]);
  });
  it('Purplle: a PO with two invoices keeps the invoice the new file leaves out (PO + DID INV, 2026-12-03)', () => {
    const h = [['PO NUMBER', 'DID INV', 'GRN QUANTITY (SUM)', R], ['P1', 'M1', '5', '2026-11-05'], ['P1', 'M2', '3', '2026-11-20']];
    const m = mergeGrn('Purplle_GRN.csv', h, [['PO NUMBER', 'DID INV', 'GRN QUANTITY (SUM)'], ['P1', 'M2', '4']], '2026-12-03');
    expect(m.slice(1)).toEqual([['P1', 'M1', '5', '2026-11-05'], ['P1', 'M2', '4', '2026-12-03']]);
  });
  it('new columns are added; rows that came in more than 95 days ago go', () => {
    const h = [['PO Number', 'GRN Number', 'GRN Qty', R], ['N1', 'G1', '1', '2026-08-20'], ['N2', 'G1', '2', '2026-09-10']];
    const m = mergeGrn('Nykaa_GRN.csv', h, [['PO Number', 'GRN Number', 'GRN Qty', 'GRN Status'], ['N3', 'G9', '3', 'Confirmed']], '2026-12-02');
    expect(m).toEqual([
      ['PO Number', 'GRN Number', 'GRN Qty', 'GRN Status', R],
      ['N2', 'G1', '2', '', '2026-09-10'],
      ['N3', 'G9', '3', 'Confirmed', '2026-12-02'],
    ]);
  });
});

describe('rowsReceivedBy (a past day when the GRN history began later, 2026-12-02)', () => {
  it('keeps the header and only the rows received on or before the day', () => {
    const rows = [['po_number', QC_GRN_RECEIVED_COLUMN], ['A', '2026-11-28'], ['B', '2026-12-01'], ['C', '2026-12-02'], ['D', '']];
    expect(rowsReceivedBy(rows, '2026-12-01')).toEqual([['po_number', QC_GRN_RECEIVED_COLUMN], ['A', '2026-11-28'], ['B', '2026-12-01']]);
  });

  it('a file without the received column is used as it is', () => {
    const rows = [['po_number'], ['A']];
    expect(rowsReceivedBy(rows, '2026-12-01')).toBe(rows);
  });
});
