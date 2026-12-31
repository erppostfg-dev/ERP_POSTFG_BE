import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { partialPicklist } from '../../src/modules/partial-picklists/partial-picklists.rules';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, db, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';

/*
 * Partial picklists upload (2026-12-31): PO number + pick list no fill "Pick List No" ending in " / PP"; the sheet's PEPIMS
 * UIDs never pick a PO by themselves; good rows are saved, wrong ones listed.
 */
covers(['POST /partial-picklists/check', 'POST /partial-picklists']);

const V = '/api/v1/partial-picklists';
let m: Masters;
let admin: TestLogin;
let facilityId: number;

const po = (over: Record<string, unknown>) => insert('master_purchase_orders', {
  channel: 'BigBasket', facility: m.facilityCode, facilityId, statusActive: 'Active', poGroup: 'Channel', ...over,
});
const send = (path: string, list: object[], who = admin, more: object = {}) =>
  api().post(V + path).set('Cookie', who.cookie).send({ fileName: 'pp.xlsx', rows: list, ...more });
const check = async (list: object[], who = admin) => (await send('/check', list, who).expect(200)).body.data;
const picklist = async (poNumber: string) => (await rows('SELECT pickListNo FROM master_purchase_orders WHERE poNumber = ? ORDER BY uid', [poNumber])).map((r) => r.pickListNo);
const teamMember = async (team: string, facilities: number[] = []) => {
  const who = await loginAs('operations-executive');
  await (await db()).query('UPDATE users SET po_team = ? WHERE id = ?', [team, who.userId]);
  for (const f of facilities) await insert('user_facilities', { user_id: who.userId, facility_id: f });
  return who;
};

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  admin = await loginAs('admin');
  facilityId = Number((await rows('SELECT id FROM master_facilities WHERE code = ?', [m.facilityCode]))[0].id);
  await po({ uid: 501, poNumber: 'NKN22345' });
  await po({ uid: 502, poNumber: '52599110028183', pickListNo: 'PKV1' });
});
afterAll(closeDb);

it('every way the team writes the mark becomes " / PP"', () => {
  for (const v of ['PKV2339', 'PKV2339/PP', 'PKV2339 / PP', 'PKV2339 - (PP)', 'PKV2339 (pp)']) expect(partialPicklist(v)).toBe('PKV2339 / PP');
  expect(partialPicklist('/ PP')).toBe('');
});

describe('who may use it', () => {
  it('signed in, edit on PO Overview, and a team that edits Pick List No', async () => {
    await api().post(`${V}/check`).send({}).expect(401);
    await send('/check', [{ poNumber: 'NKN22345', pickListNo: 'PKV2' }], await loginAs('viewer')).expect(403);
    const planning = await teamMember('planning');
    expect((await send('', [{ poNumber: 'NKN22345', pickListNo: 'PKV2' }], planning).expect(403)).body.error.code).toBe('FIELDS_NOT_EDITABLE');
    expect(await picklist('NKN22345')).toEqual([null]);
  });

  it('warehouse people reach only their own warehouses', async () => {
    const list = [{ poNumber: 'NKN22345', pickListNo: 'PKV2' }];
    const other = await insert('master_facilities', { code: 'OTHER_WH', name: 'Other', is_active: 1 });
    await po({ uid: 503, poNumber: 'OTHER1', facility: 'OTHER_WH', facilityId: other });
    const mine = await teamMember('warehouse', [facilityId]);
    const r = (await send('', [...list, { poNumber: 'OTHER1', pickListNo: 'PKV3' }], mine).expect(200)).body.data;
    expect(r).toMatchObject({ saved: 1, counts: { errors: 1 } });
    expect(r.rows[1].error).toContain('Not one of your warehouses');
    expect([await picklist('NKN22345'), await picklist('OTHER1')]).toEqual([['PKV2 / PP'], [null]]);
  });
});

describe('check', () => {
  it('shows old and new, saves nothing; empty and too big files are refused', async () => {
    const c = await check([{ poNumber: 52599110028183, pickListNo: 'PKV9/PP', _row: 7 }, { poNumber: 'nkn22345', pickListNo: 'PKV2' }]);
    expect(c.counts).toEqual({ rows: 2, change: 2, same: 0, errors: 0, unmarked: 1 });
    expect(c.rows[0]).toMatchObject({ row: 7, uid: '502', from: 'PKV1', to: 'PKV9 / PP', status: 'change' });
    expect(await picklist('52599110028183')).toEqual(['PKV1']);
    expect((await send('/check', [{}]).expect(400)).body.error.code).toBe('PARTIAL_PICKLISTS_EMPTY');
    expect((await send('/check', Array.from({ length: 501 }, () => ({ poNumber: 'A', pickListNo: 'B' }))).expect(400)).body.error.code).toBe('PARTIAL_PICKLISTS_TOO_MANY');
  });

  it("another PO's UID never moves the picklist: the PO number decides, with a note", async () => {
    const c = await check([{ poNumber: 'NKN22345', uid: '502', pickListNo: 'PKV2' }]);
    expect(c.rows[0]).toMatchObject({ uid: '501', status: 'change' });
    expect(c.rows[0].note).toContain('matched by PO Number');
  });

  it('a PO number saved twice needs its UID, ours or the PEPIMS one', async () => {
    await insert('master_channels', { id: 77, display_name: 'Nykaa' });
    await po({ uid: 504, poNumber: 'NKN22345', channel: 'Nykaa' });
    await insert('pepims_sync_links', { po_uid: 504, pepims_uid: 36662 });
    const c = await check([{ poNumber: 'NKN22345', pickListNo: 'P1' }, { poNumber: 'NKN22345', uid: '999', pickListNo: 'P1' }, { poNumber: 'NKN22345', uid: '501', pickListNo: 'P1' }, { poNumber: 'NKN22345', uid: 36662, pickListNo: 'P2' }]);
    expect(c.rows.map((r: { status: string; uid: string | null }) => [r.status, r.uid])).toEqual([['error', null], ['error', null], ['change', '501'], ['change', '504']]);
    expect(c.rows[0].error).toContain('Add the UID');
  });

  it('wrong rows say why', async () => {
    const c = await check([
      { poNumber: 'NOPE', pickListNo: 'P1' }, { poNumber: '5.25991E+13', pickListNo: 'P1' }, { poNumber: 'NKN22345' }, { pickListNo: 'P1' },
      { poNumber: '52599110028183', pickListNo: 'P1' }, { poNumber: '52599110028183', pickListNo: 'P2' },
    ]);
    expect(c.counts).toMatchObject({ change: 0, errors: 6 });
    expect(c.rows[1].error).toContain('Excel shortened');
    expect(c.rows[4].error).toContain('another Pick List No');
  });
});

describe('save', () => {
  it('good rows saved with one History entry each, wrong ones listed; the same file again changes nothing', async () => {
    const list = [{ poNumber: 'NKN22345', pickListNo: 'PKV2339' }, { poNumber: '52599110028183', pickListNo: 'PKV2 / PP' }, { poNumber: 'NOPE', pickListNo: 'P1' }];
    expect((await send('', list).expect(200)).body.data).toMatchObject({ saved: 2, counts: { errors: 1 } });
    expect([await picklist('NKN22345'), await picklist('52599110028183')]).toEqual([['PKV2339 / PP'], ['PKV2 / PP']]);
    const logs = await rows("SELECT * FROM shipment_logs WHERE field_name = 'pickListNo' ORDER BY id");
    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatchObject({ old_value: 'PKV1', new_value: 'PKV2 / PP', source: 'bulk_csv', remark: 'Partial picklists upload: pp.xlsx' });
    expect((await send('', list).expect(200)).body.data).toMatchObject({ saved: 0, counts: { same: 2 } });
    expect(await rows("SELECT id FROM shipment_logs WHERE field_name = 'pickListNo'")).toHaveLength(2);
  });

  it('a number someone changed after the check is not overwritten', async () => {
    const r = (await send('', [{ poNumber: '52599110028183', pickListNo: 'PKV2' }], admin, { seen: { 502: 'PKV0' } }).expect(200)).body.data;
    expect(r).toMatchObject({ saved: 0, counts: { errors: 1 } });
    expect(await picklist('52599110028183')).toEqual(['PKV1']);
  });
});
