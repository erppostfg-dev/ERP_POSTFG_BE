import type { EntityManager } from 'typeorm';
import { describe, expect, it } from 'vitest';
import { D2C_DEFAULT_SETTINGS, D2C_STATE_KEY, d2cOpenSaleRefTag, d2cOpenSaleReferenceId } from '../../../constants';
import { openSaleTagOf, peekReferences, prefixDayLike, prefixOfReference, RefSerials, serialOfReference } from '../reference';

/*
 * Open Sale reference IDs (user, 2026-12-09): <prefix>|DDMonYYYY|<NN>|<first two letters of the remark>, NN counted per
 * location per PO date, never clashing with the tool's other references or PEPIMS's of that location.
 */

/** LIKE with ESCAPE '!' -> RegExp (only what reference.ts sends). */
const likeToRe = (like: string): RegExp => {
  let out = '';
  for (let i = 0; i < like.length; i++) {
    const c = like[i];
    if (c === '!') out += like[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    else if (c === '%') out += '.*';
    else if (c === '_') out += '.';
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
};

/** `channel` = PO numbers of channel POs (not transfers): seen only by the any-channel query (usedNumbersFor). */
const fakeDb = (o: { pepims?: string[]; own?: string[]; channel?: string[] } = {}) => {
  const state = new Map<string, unknown>();
  const queries: string[] = [];
  const m = {
    query: (sql: string, params: unknown[] = []): Promise<unknown> => {
      queries.push(sql);
      if (sql.startsWith('INSERT IGNORE INTO app_state')) {
        if (!state.has(params[0] as string)) state.set(params[0] as string, JSON.parse(params[1] as string));
        return Promise.resolve({});
      }
      if (sql.startsWith('SELECT value FROM app_state')) {
        const v = state.get(params[0] as string);
        return Promise.resolve(v === undefined ? [] : [{ value: JSON.stringify(v) }]);
      }
      if (sql.startsWith('UPDATE app_state')) {
        state.set(params[1] as string, JSON.parse(params[0] as string));
        return Promise.resolve({});
      }
      const src = sql.includes('shipment_orders') ? o.pepims ?? []
        : sql.includes('master_purchase_orders') ? [...(o.own ?? []), ...(sql.includes('transferCode IS NOT NULL') ? [] : o.channel ?? [])] : null;
      if (src === null) return Promise.reject(new Error(`unexpected SQL: ${sql}`));
      if (!sql.includes("ESCAPE '!'")) return Promise.resolve(src.filter((p) => p.includes(String(params[0]).replace(/%/g, ''))).map((poNumber) => ({ poNumber })));
      const re = likeToRe(String(params[0]));
      return Promise.resolve(src.filter((p) => re.test(p)).map((poNumber) => ({ poNumber })));
    },
  };
  return { m: m as unknown as EntityManager, state, queries };
};

const settings = { ...D2C_DEFAULT_SETTINGS };
const DAY = '2026-12-09';

describe('Open Sale reference shape', () => {
  it('prefix|ddMonyyyy|NN|tag, NN two digits', () => {
    expect(d2cOpenSaleReferenceId('mCaff_Mumbai2', DAY, 1, 'Op')).toBe('mCaff_Mumbai2|09Dec2026|01|Op');
    expect(d2cOpenSaleReferenceId('mCaff_Mumbai2', DAY, 12, 'lo')).toBe('mCaff_Mumbai2|09Dec2026|12|lo');
    expect(d2cOpenSaleReferenceId('mCaff_Mumbai2', DAY, 104, 'lo')).toBe('mCaff_Mumbai2|09Dec2026|104|lo');
  });

  it('tag = first two letters as written; blank -> NA', () => {
    expect(d2cOpenSaleRefTag('OpenSaleSuperUrgent')).toBe('Op');
    expect(d2cOpenSaleRefTag('lowAgeSKU')).toBe('lo');
    expect(d2cOpenSaleRefTag(' a b|c')).toBe('ab');
    expect(d2cOpenSaleRefTag('')).toBe('NA');
    expect(d2cOpenSaleRefTag(null)).toBe('NA');
    expect(d2cOpenSaleRefTag('|')).toBe('NA');
  });

  it('the parser reads both shapes', () => {
    expect(serialOfReference('mCaff_Mumbai2|09Dec2026|01|Op', DAY)).toBe(1);
    expect(serialOfReference('mCaff_Mumbai2|09Dec2026|17|NA', DAY)).toBe(17);
    expect(serialOfReference('mCaff_Mumbai2|09Dec2026|Int8', DAY)).toBe(8);
    expect(serialOfReference('mCaff_Mumbai2|10Dec2026|01|Op', DAY)).toBeNull();
    expect(prefixOfReference('mCaff_Mumbai2|09Dec2026|01|Op')).toBe('mCaff_Mumbai2');
    expect(prefixOfReference('IRA90001')).toBeNull();
  });

  it('openSaleTagOf: only the tool-built shape for that prefix and day', () => {
    expect(openSaleTagOf('mCaff_Mumbai2|09Dec2026|01|Op', 'mCaff_Mumbai2', DAY)).toBe('Op');
    expect(openSaleTagOf('mCaff_Mumbai2|09Dec2026|1|Op', 'mCaff_Mumbai2', DAY)).toBeNull();
    expect(openSaleTagOf('mCaff_Mumbai2|09Dec2026|01|Op', 'mCaff_Gurgaon3', DAY)).toBeNull();
    expect(openSaleTagOf('mCaff_Mumbai2|09Dec2026|Int8', 'mCaff_Mumbai2', DAY)).toBeNull();
    expect(openSaleTagOf('mCaff_Mumbai2|08Dec2026|01|Op', 'mCaff_Mumbai2', DAY)).toBeNull();
  });

  it("the LIKE escapes '_' so mCaff_ is not a wildcard", () => {
    expect(prefixDayLike('mCaff_Mumbai2', DAY)).toBe('mCaff!_Mumbai2|09Dec2026|%');
  });
});

describe('Open Sale serial per location and day', () => {
  it('starts at 01 per location; other locations and their PEPIMS numbers do not count', async () => {
    const db = fakeDb({ pepims: ['mCaff_Kolkata3|09Dec2026|Int40', 'mCaffXMumbai2|09Dec2026|Int30'] });
    const refs = await RefSerials.open(db.m, settings, DAY);
    expect(await refs.takeFor('mCaff_Mumbai2', DAY)).toBe(1);
    expect(await refs.takeFor('mCaff_Mumbai2', DAY)).toBe(2);
    expect(await refs.takeFor('mCaff_Gurgaon3', DAY)).toBe(1);
    await refs.save();
    const st = db.state.get(D2C_STATE_KEY.REF_SERIAL) as { byDate: Record<string, number>; byPrefixDate: Record<string, number> };
    expect(st.byPrefixDate).toEqual({ [`mCaff_Mumbai2|${DAY}`]: 2, [`mCaff_Gurgaon3|${DAY}`]: 1 });
    // the daily counter is raised so a later screen reference never repeats the number
    expect(st.byDate[DAY]).toBe(2);
  });

  it("goes above that location's own PEPIMS and saved references of the day (once per prefix)", async () => {
    const db = fakeDb({ pepims: ['mCaff_Mumbai2|09Dec2026|Int4'], own: ['mCaff_Mumbai2|09Dec2026|Int6', 'mCaff_Mumbai2|09Dec2026|03|Op'] });
    const refs = await RefSerials.open(db.m, settings, DAY);
    expect(await refs.takeFor('mCaff_Mumbai2', DAY)).toBe(7);
    expect(await refs.takeFor('mCaff_Mumbai2', DAY)).toBe(8);
    expect(db.queries.filter((q) => q.includes('master_purchase_orders'))).toHaveLength(1);
  });

  it('a screen reference of that location raises its Open Sale serial; note() reads the prefix from the ref', async () => {
    const db = fakeDb();
    const refs = await RefSerials.open(db.m, settings, DAY);
    expect(await refs.take(DAY, 'mCaff_Mumbai2')).toBe(1);
    refs.note(DAY, 'mCaff_Gurgaon3|09Dec2026|05|lo');
    expect(await refs.takeFor('mCaff_Mumbai2', DAY)).toBe(2);
    expect(await refs.takeFor('mCaff_Gurgaon3', DAY)).toBe(6);
    // a plain take after the Open Sale ones is above all of them
    expect(await refs.take(DAY)).toBe(7);
  });

  it('a stored counter is continued across transactions, and no byPrefixDate is written when unused', async () => {
    const db = fakeDb();
    db.state.set(D2C_STATE_KEY.REF_SERIAL, { byDate: { [DAY]: 3 }, byPrefixDate: { [`mCaff_Mumbai2|${DAY}`]: 2 } });
    const refs = await RefSerials.open(db.m, settings, DAY);
    expect(await refs.takeFor('mCaff_Mumbai2', DAY)).toBe(3);
    await refs.save();
    expect(db.state.get(D2C_STATE_KEY.REF_SERIAL)).toEqual({ byDate: { [DAY]: 3 }, byPrefixDate: { [`mCaff_Mumbai2|${DAY}`]: 3 } });
    const plain = fakeDb();
    const r2 = await RefSerials.open(plain.m, settings, DAY);
    await r2.take(DAY);
    await r2.save();
    expect(plain.state.get(D2C_STATE_KEY.REF_SERIAL)).toEqual({ byDate: { [DAY]: 1 } });
  });

  it('the preview shows the Open Sale shape without writing', async () => {
    const db = fakeDb({ own: ['mCaff_Mumbai2|09Dec2026|01|Op'] });
    const out = await peekReferences(
      [{ prefix: 'mCaff_Mumbai2', poDate: DAY, type: 'Internal', tag: 'Op' }, { prefix: 'mCaff_Mumbai2', poDate: DAY, type: 'Internal', tag: 'lo' }, { prefix: 'mCaff_Gurgaon3', poDate: DAY, type: 'Internal', tag: 'Op' }],
      settings, DAY, db.m,
    );
    expect(out).toEqual(['mCaff_Mumbai2|09Dec2026|02|Op', 'mCaff_Mumbai2|09Dec2026|03|lo', 'mCaff_Gurgaon3|09Dec2026|01|Op']);
    expect(db.state.has(D2C_STATE_KEY.REF_SERIAL)).toBe(false);
  });
});

describe('upload references: never an existing or a typed number (2026-12-10)', () => {
  const T = (n: string, tag = 'P1') => `mCaff_Mumbai2|09Dec2026|${n}|${tag}`;

  it('nextTaggedRef skips a number of the batch and a channel PO holding the next one', async () => {
    const db = fakeDb({ channel: [T('01')] });
    const refs = await RefSerials.open(db.m, settings, DAY);
    expect(await refs.nextTaggedRef('mCaff_Mumbai2', DAY, 'P1', new Set([T('02').toLowerCase()]))).toBe(T('03'));
    expect(await refs.nextTaggedRef('mCaff_Mumbai2', DAY, 'P0')).toBe(T('04', 'P0'));
    await refs.save();
    expect((db.state.get(D2C_STATE_KEY.REF_SERIAL) as { byPrefixDate: Record<string, number> }).byPrefixDate).toEqual({ 'mCaff_Mumbai2|2026-12-09': 4 });
  });

  it('a noted sheet number no longer skips reading our saved references (floor fix)', async () => {
    const db = fakeDb({ own: [T('05', 'Op')] });
    const refs = await RefSerials.open(db.m, settings, DAY);
    refs.note(DAY, T('02'));
    expect(await refs.nextTaggedRef('mCaff_Mumbai2', DAY, 'P1')).toBe(T('06'));
  });

  it('the preview skips the same numbers: fixed ones of the file and existing POs', async () => {
    const db = fakeDb({ channel: [T('02', 'P2')] });
    const out = await peekReferences([
      { prefix: 'mCaff_Mumbai2', poDate: DAY, type: 'Regular', tag: 'P1' },
      { prefix: 'mCaff_Mumbai2', poDate: DAY, type: 'Regular', tag: 'P2' },
      { prefix: 'mCaff_Mumbai2', poDate: DAY, type: 'Regular', fixed: 'MY-PO-1' },
    ], settings, DAY, db.m);
    expect(out).toEqual([T('01'), T('03', 'P2'), 'MY-PO-1']);
  });

  it('the Open Sale mail and the upload share the counter of a location and day', async () => {
    const db = fakeDb();
    const refs = await RefSerials.open(db.m, settings, DAY);
    expect(await refs.nextTaggedRef('mCaff_Mumbai2', DAY, d2cOpenSaleRefTag('OpenSale'))).toBe(T('01', 'Op'));
    expect(await refs.nextTaggedRef('mCaff_Mumbai2', DAY, 'P1')).toBe(T('02'));
  });
});
