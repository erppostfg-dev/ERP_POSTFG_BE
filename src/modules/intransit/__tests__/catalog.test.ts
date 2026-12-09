import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { validateInput } from '../catalog';
import { headerChange, looseName, matchColumns, withOurColumns } from '../columns';
import { Frame } from '../frame';
import { HeaderStore, SeenHeader, watchHeaders } from '../header-watch';

/*
 * Input column names that survive a channel's renames (user, 2026-12-09, after Myntra_GRN's "STR Code" became
 * "PO Code"): loose header matching, the catalog's other names, and the early warning on a changed header.
 */

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const csv = (header: string): Uint8Array => bytes(`${header}\nLPEEH010326008,STNPECNBW180226-00,36,400,400,CLOSED\n`);

describe('Myntra_GRN column check', () => {
  it('takes the old STR Code header', () => {
    expect(validateInput('Myntra_GRN.csv', csv('Lot Code,STR Code,Warehouse,Lot Qty,Inward Qty,Lot Status'))).toEqual([]);
  });

  it('takes the new PO Code header (another name of STR Code)', () => {
    expect(validateInput('Myntra_GRN.csv', csv('Lot Code,PO Code,Warehouse,Lot Qty,Inward Qty,Lot Status'))).toEqual([]);
  });

  it('takes headers written differently', () => {
    expect(validateInput('Myntra_GRN.csv', csv('lot code,str_code,warehouse,lot qty, INWARD QTY ,lot-status'))).toEqual([]);
  });

  it('refuses a file with neither, and says what the file has', () => {
    expect(validateInput('Myntra_GRN.csv', csv('Lot Code,Code,Warehouse,Lot Qty,Inward Qty,Lot Status'))).toEqual([
      'missing columns: STR Code',
      "the file's columns: Lot Code, Code, Warehouse, Lot Qty, Inward Qty, Lot Status",
    ]);
  });
});

describe('matchColumns', () => {
  it('leaves exact names alone', () => {
    expect(matchColumns('Myntra_GRN.csv', ['STR Code', 'Lot Status', 'Inward Qty']).renames).toEqual({});
  });

  it('prefers the exact name over another name when both are there', () => {
    const m = matchColumns('Myntra_GRN.csv', ['PO Code', 'STR Code', 'Lot Status', 'Inward Qty']);
    expect(m.renames).toEqual({});
    expect([...m.found].sort()).toEqual(['Inward Qty', 'Lot Status', 'STR Code']);
  });

  it('prefers the same name written differently over another name', () => {
    expect(matchColumns('Myntra_GRN.csv', ['PO Code', 'str code', 'Lot Status', 'Inward Qty']).renames).toEqual({ 'str code': 'STR Code' });
  });

  it('matches the "one of" columns too (Amazon_GRN)', () => {
    expect(matchColumns('Amazon_GRN.csv', ['shipment id', 'status', 'units located']).renames).toEqual({
      'shipment id': 'Shipment ID', status: 'Status', 'units located': 'Units located',
    });
  });

  it('matches nothing for a file the catalog does not have', () => {
    expect(matchColumns('Nope.csv', ['a']).renames).toEqual({});
  });

  it('looseName drops case, spaces and punctuation', () => {
    expect(looseName(' Inward_Qty. ')).toBe('inwardqty');
  });
});

describe('withOurColumns (the build reads our names)', () => {
  it('renames the file headers and says which', () => {
    const df = Frame.of(['Lot Code', 'PO Code', 'Inward Qty', 'Lot Status'], [['L1'], ['STN1'], ['5'], ['CLOSED']], 1);
    const { frame, renamed } = withOurColumns('Myntra_GRN.csv', df);
    expect(frame.columns).toEqual(['Lot Code', 'STR Code', 'Inward Qty', 'Lot Status']);
    expect(frame.get('STR Code')).toEqual(['STN1']);
    expect(renamed).toEqual(["'PO Code' as 'STR Code'"]);
  });

  it('gives the same frame back when nothing needs renaming', () => {
    const df = Frame.of(['STR Code', 'Inward Qty', 'Lot Status'], [['STN1'], ['5'], ['CLOSED']], 1);
    expect(withOurColumns('Myntra_GRN.csv', df).frame).toBe(df);
  });
});

describe('headerChange', () => {
  it('lists new and gone columns', () => {
    expect(headerChange(['Lot Code', 'STR Code', 'Inward Qty'], ['Lot Code', 'PO Code', 'Inward Qty'])).toEqual({ added: ['PO Code'], gone: ['STR Code'] });
  });

  it('ignores a header only written differently', () => {
    expect(headerChange(['Lot Code', 'Inward Qty'], ['lot code', 'INWARD_QTY'])).toBeNull();
  });
});

describe('watchHeaders (the early warning)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memStore = (): HeaderStore & { rows: Map<string, SeenHeader> } => {
    const rows = new Map<string, SeenHeader>();
    return { rows, read: async (f) => rows.get(f) ?? null, save: async (f, s) => void rows.set(f, s) };
  };

  it('says nothing the first time, then names the change on a later day', async () => {
    const store = memStore();
    fs.writeFileSync(path.join(dir, 'Myntra_GRN.csv'), 'Lot Code,STR Code,Inward Qty,Lot Status\nL1,S1,1,CLOSED\n');
    expect(await watchHeaders(dir, '2026-12-08', store, () => undefined)).toEqual([]);
    expect(store.rows.get('Myntra_GRN.csv')).toEqual({ columns: ['Lot Code', 'STR Code', 'Inward Qty', 'Lot Status'], day: '2026-12-08' });

    fs.writeFileSync(path.join(dir, 'Myntra_GRN.csv'), 'Lot Code,PO Code,Inward Qty,Lot Status\nL1,S1,1,CLOSED\n');
    expect(await watchHeaders(dir, '2026-12-09', store, () => undefined)).toEqual(['Myntra_GRN.csv: columns changed since 2026-12-08 - new: PO Code; gone: STR Code']);
    expect(store.rows.get('Myntra_GRN.csv')?.day).toBe('2026-12-09');
    expect(await watchHeaders(dir, '2026-12-09', store, () => undefined)).toEqual([]);
  });

  it('logs a store that fails and goes on', async () => {
    const lines: string[] = [];
    const broken: HeaderStore = { read: async () => { throw new Error('db down'); }, save: async () => undefined };
    expect(await watchHeaders(dir, '2026-12-09', broken, (l) => lines.push(l))).toEqual([]);
    expect(lines).toEqual(['headers: Myntra_GRN.csv not compared (db down)']);
  });
});
