import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, db, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';

/*
 * PO Overview bulk update (2026-12-31): the person's own columns for many POs from a file; empty = no change; the same
 * checks as saving one PO; good rows saved, wrong ones listed.
 */
covers(['POST /po-bulk-update/check', 'POST /po-bulk-update']);

const V = '/api/v1/po-bulk-update';
const REMARK = 'Test: rescheduled by channel';
let m: Masters;
let admin: TestLogin;

const po = (over: Record<string, unknown>) => insert('master_purchase_orders', { channel: 'BigBasket', facility: m.facilityCode, statusActive: 'Active', poGroup: 'Channel', ...over });
const send = (path: string, list: object[], who = admin, more: object = {}) => api().post(V + path).set('Cookie', who.cookie).send({ fileName: 'dates.xlsx', rows: list, ...more });
const check = async (list: object[], who = admin) => (await send('/check', list, who).expect(200)).body.data;
const one = async (uid: number) => (await rows<Record<string, unknown>>("SELECT DATE_FORMAT(firstAppointmentDateCOPT, '%Y-%m-%d') first, DATE_FORMAT(currentAppointmentDate, '%Y-%m-%d') cur, allAppointmentDate al, appointmentRemarks rm, noOfBoxes boxes, specialRemarksCOPT remark FROM master_purchase_orders WHERE uid = ?", [uid]))[0];
const inTeam = async (team: string) => {
  const who = await loginAs('operations-executive');
  await (await db()).query('UPDATE users SET po_team = ? WHERE id = ?', [team, who.userId]);
  return who;
};

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  admin = await loginAs('admin');
  await (await db()).query('DELETE FROM master_appointment_remarks WHERE remark = ?', [REMARK]);
  await insert('master_appointment_remarks', { list: 'appointment_change', remark: REMARK, sort_order: 1, is_active: 1, source: 'manual' });
  await po({ uid: 601, poNumber: 'NKN1', specialRemarksCOPT: 'keep me' });
  await po({ uid: 602, poNumber: 'NKN2', firstAppointmentDateCOPT: '2026-12-20' });
});
afterAll(closeDb);

describe('who may use it', () => {
  it('signed in + edit on PO Overview; other teams\' columns are not touched', async () => {
    await api().post(`${V}/check`).send({}).expect(401);
    await send('/check', [{ poNumber: 'NKN1' }], await loginAs('viewer')).expect(403);
    const copt = await inTeam('copt');
    const res = (await send('', [{ poNumber: 'NKN1', firstAppointmentDateCOPT: '2027-01-05', noOfBoxes: 9 }], copt).expect(200)).body.data;
    expect(res).toMatchObject({ saved: 1, rows: [{ changes: [{ field: 'firstAppointmentDateCOPT', to: '2027-01-05' }] }] });
    expect(await one(601)).toMatchObject({ first: '2027-01-05', boxes: null });
  });

  it('no rows / too many rows = 400', async () => {
    expect((await send('/check', [{}]).expect(400)).body.error.code).toBe('PO_BULK_EMPTY');
    expect((await send('/check', Array.from({ length: 501 }, (_, i) => ({ poNumber: `P${i}` }))).expect(400)).body.error.code).toBe('PO_BULK_TOO_MANY');
  });
});

describe('check', () => {
  it('old and new per column; empty cells change nothing; Excel and day-first dates are read; nothing is saved', async () => {
    const c = await check([{ poNumber: 'nkn1', firstAppointmentDateCOPT: 46388, specialRemarksCOPT: '' }, { poNumber: 'NKN2', firstAppointmentDateCOPT: '20-12-2026' }]);
    expect(c.counts).toEqual({ rows: 2, change: 1, same: 1, errors: 0 });
    expect(c.rows[0]).toMatchObject({ poNumber: 'NKN1', uid: '601', changes: [{ field: 'firstAppointmentDateCOPT', label: 'First Appointment Date (COPT)', from: null, to: '2027-01-01' }] });
    expect((await one(601)).first).toBeNull();
  });

  it('wrong rows say why', async () => {
    const c = await check([
      { poNumber: 'NOPE', noOfBoxes: 1 }, { poNumber: 'NKN1', firstAppointmentDateCOPT: '5/12/2026', statusWarehouse: 'No such status', noOfBoxes: 'two' },
      { poNumber: 'NKN2', noOfBoxes: 2 }, { poNumber: 'NKN2', noOfBoxes: 3 },
    ]);
    expect(c.rows.map((r: { status: string }) => r.status)).toEqual(['error', 'error', 'change', 'error']);
    expect(c.rows[0].error).toContain('not in PO Overview');
    expect(c.rows[1].error).toContain('First Appointment Date (COPT) "5/12/2026" is not a clear date');
    expect(c.rows[1].error).toContain('Status (Warehouse)');
    expect(c.rows[1].error).toContain('No of Boxes');
    expect(c.rows[3].error).toContain('also on row 4');
  });

  it('a sale order code: filled when empty or from outside; one made by POST FG or used by another PO is refused', async () => {
    await po({ uid: 603, poNumber: 'NKN3', orderNo1: 'erp_b2b_20261230001' });
    await po({ uid: 604, poNumber: 'NKN4', orderNo1: 'sf_100' });
    const c = await check([{ poNumber: 'NKN1', orderNo1: 'SO-1' }, { poNumber: 'NKN2', orderNo1: 'so-1' }, { poNumber: 'NKN3', orderNo1: 'SO-3' }, { poNumber: 'NKN4', orderNo1: 'SO-4' }]);
    expect(c.rows.map((r: { status: string }) => r.status)).toEqual(['change', 'error', 'error', 'change']);
    expect(c.rows[1].error).toContain('also on row 2');
    expect(c.rows[2].error).toContain('made by POST FG');
    expect((await check([{ poNumber: 'NKN1', orderNo1: 'SF_100' }])).rows[0].error).toContain('already on PO NKN4');
  });

  it('a new Current Appointment Date needs a remark from the list', async () => {
    const c = await check([{ poNumber: 'NKN1', currentAppointmentDate: '2027-01-05' }, { poNumber: 'NKN2', currentAppointmentDate: '2027-01-05', appointmentRemark: 'made up' }]);
    expect(c.rows[0].error).toContain('Fill Appointment Change Remark');
    expect(c.rows[1].error).toContain('"made up" is not in the list');
  });
});

describe('save', () => {
  it('good rows saved with one History entry per change, wrong ones listed; the same file again changes nothing', async () => {
    const list = [{ poNumber: 'NKN1', currentAppointmentDate: '2027-01-05', appointmentRemark: REMARK.toUpperCase(), noOfBoxes: 4 }, { poNumber: 'NOPE', noOfBoxes: 1 }];
    expect((await send('', list).expect(200)).body.data).toMatchObject({ saved: 1, counts: { errors: 1 } });
    const after = await one(601);
    expect(after).toMatchObject({ cur: '2027-01-05', boxes: 4, remark: 'keep me' });
    expect(JSON.stringify([after.al, after.rm])).toContain(REMARK);
    const logs = await rows('SELECT field_name, source, remark FROM shipment_logs WHERE shipment_uid = 601 ORDER BY field_name');
    expect(logs).toEqual([
      { field_name: 'currentAppointmentDate', source: 'bulk_csv', remark: REMARK }, { field_name: 'noOfBoxes', source: 'bulk_csv', remark: 'Bulk update: dates.xlsx' },
    ]);
    expect((await send('', list).expect(200)).body.data).toMatchObject({ saved: 0, counts: { same: 1 } });
  });

  it('a value changed by someone since the check is not written over', async () => {
    const list = [{ poNumber: 'NKN2', firstAppointmentDateCOPT: '2027-01-09' }];
    await (await db()).query("UPDATE master_purchase_orders SET firstAppointmentDateCOPT = '2026-12-25' WHERE uid = 602");
    const res = (await send('', list, admin, { seen: { 602: { firstAppointmentDateCOPT: '2026-12-20' } } }).expect(200)).body.data;
    expect(res).toMatchObject({ saved: 0, rows: [{ status: 'error' }] });
    expect(res.rows[0].error).toContain('Someone changed First Appointment Date (COPT)');
    expect((await one(602)).first).toBe('2026-12-25');
  });
});
