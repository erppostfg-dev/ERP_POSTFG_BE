import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setRepunchClient, type RepunchUc } from '../../src/modules/d2c-repunch/uc-client';
import { api, loginAs } from '../helpers/auth';
import { closeDb, insert, resetDb } from '../helpers/db';
import { covers } from '../helpers/routes';

covers(['POST /d2c-repunch/lookup']);

/*
 * Bulk order lookup (2026-12-17, his /api/details): night copy first (no Uniware call), Uniware search only for codes
 * the copy lacks, search + get for everything when live (phone / names / street), caps, viewer of Explorer & Lookup.
 */

type Obj = Record<string, unknown>;
const NOV = Date.UTC(2026, 10, 5, 10, 0);

const fake = (): RepunchUc & { searched: string[]; got: string[] } => {
  const els: Obj[] = [
    { code: '3001', displayOrderCode: '3001', channel: 'SHOPIFY', statusCode: 'COMPLETE', created: NOV },
    { code: '3001_1', displayOrderCode: '3001', channel: 'MCAFFEINE_D2C', statusCode: 'PROCESSING', created: NOV + 86_400_000 },
    { code: '3009', displayOrderCode: '3009', channel: 'SHOPIFY', statusCode: 'CREATED', created: NOV },
  ];
  const searched: string[] = [];
  const got: string[] = [];
  return {
    searched, got,
    search: async (d) => { searched.push(d); return els.filter((e) => e.displayOrderCode === d); },
    get: async (c) => {
      got.push(c);
      const e = els.find((x) => x.code === c);
      return e ? { ...e, addresses: [
        { id: 'b', addressType: 'BILLING', name: 'Asha Rao', phone: '9000000001' },
        { id: 's', addressType: 'SHIPPING', name: 'Asha (home)', addressLine1: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001', phone: '9000000002' },
      ] } : null;
    },
    create: async () => ({ ok: false, fail: 'no', parsed: null }),
    wafWaitSeconds: () => 0,
    calls: () => searched.length + got.length,
  };
};

let uc: ReturnType<typeof fake>;
beforeEach(async () => {
  await resetDb();
  uc = fake();
  setRepunchClient(uc);
  await insert('d2c_repunch_orders', { sale_order_code: '3001', display_order_code: '3001', channel: 'SHOPIFY', created_at: '2026-11-05 10:00:00', so_status: 'COMPLETE', city: 'Pune', state: 'Maharashtra', origin: 'sale_orders', source: 'pipeline' });
  await insert('d2c_repunch_orders', { sale_order_code: '3001_1', display_order_code: '3001', channel: 'MCAFFEINE_D2C', created_at: '2026-11-06 10:00:00', so_status: 'PROCESSING', city: 'Pune', state: 'Maharashtra', origin: 'sale_orders', source: 'pipeline' });
});
afterEach(() => setRepunchClient(null));
afterAll(closeDb);

const look = (cookie: string, body: Obj) => api().post('/api/v1/d2c-repunch/lookup').set('Cookie', cookie).send(body);

describe('bulk lookup', () => {
  it('needs Explorer & Lookup; empty / too many codes refused', async () => {
    expect((await api().post('/api/v1/d2c-repunch/lookup').send({ codes: '3001' })).status).toBe(401);
    const none = await loginAs('viewer');
    expect((await look(none.cookie, { codes: '3001' })).status).toBe(403);
    const me = await loginAs('d2c-logistics');
    expect((await look(me.cookie, { codes: ' \n ' })).status).toBe(400);
    const many = Array.from({ length: 2001 }, (_, i) => `X${i}`).join('\n');
    expect((await look(me.cookie, { codes: many })).body.error.details[0].field).toBe('codes');
  });

  it('copy answers known codes with no Uniware call; only the missing code is searched', async () => {
    const me = await loginAs('d2c-logistics');
    const r = await look(me.cookie, { codes: '3001, 3009\n3001\nNOPE' });
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.records.map((x: Obj) => x.order_code)).toEqual(['3001', '3009', 'NOPE']);
    expect(d.records[0]).toMatchObject({ is_repunched: 'YES', latest_so_code: '3001_1', channel: 'MCAFFEINE_D2C', status: 'PROCESSING', shipping_address: 'Pune, Maharashtra', phone_number: '' });
    expect(d.notInCopy).toEqual(['3009', 'NOPE']);
    expect(uc.searched).toEqual(['3009', 'NOPE']);
    expect(uc.got).toEqual([]);
    expect(d.records[1]).toMatchObject({ latest_so_code: '3009', channel: 'SHOPIFY', is_repunched: 'NO' });
    expect(d.notFound).toEqual([{ code: 'NOPE', why: 'not in Uniware' }]);
    // fillMissing off = copy only.
    uc.searched.length = 0;
    expect((await look(me.cookie, { codes: '3009', fillMissing: false })).body.data.source).toBe('copy');
    expect(uc.searched).toEqual([]);
  });

  it('live = phone, names and street from the shipping address of the newest version', async () => {
    const me = await loginAs('d2c-logistics');
    const d = (await look(me.cookie, { codes: '3001', live: true })).body.data;
    expect(uc.got).toEqual(['3001_1']);
    expect(d.records[0]).toMatchObject({
      latest_so_code: '3001_1', is_repunched: 'YES', phone_number: '9000000002', customer_name: 'Asha Rao',
      shipping_address_name: 'Asha (home)', shipping_address: '12 MG Road, Pune, Maharashtra, 411001',
    });
    expect(d.source).toBe('copy + uniware');
  });

  it('over the live cap or with no login = copy only with a note', async () => {
    const me = await loginAs('d2c-logistics');
    const list = ['3001', ...Array.from({ length: 50 }, (_, i) => `Y${i}`)].join('\n');
    const d = (await look(me.cookie, { codes: list, live: true })).body.data;
    expect(d.liveError).toMatch(/at most 50/);
    expect(uc.searched).toEqual([]);
    expect(d.records[0].latest_so_code).toBe('3001_1');
    setRepunchClient(null);
  });
});
