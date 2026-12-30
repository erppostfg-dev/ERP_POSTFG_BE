import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, insert, resetDb, rows } from '../helpers/db';
import { seedMasters, type Masters } from '../helpers/fixtures';
import { covers } from '../helpers/routes';
import { istToday } from '../../src/modules/intransit/input-store';
import { runEngine, transferDaysOf, type EngineIn, type EnginePoIn } from '../../src/modules/po-working/opw-engine';
import { addDays } from '../../src/modules/po-working/opw-open-pos';

/*
 * Open PO Working step 4 (2026-12-07): the engine MINIMISES LOSS (value not sent; below the channel's minimum fill the
 * whole PO). Pure rules first (runEngine), then the API: POST /engine/run stores a run from the newest stock load,
 * GET /engine/status, GET /engine/pos/:uid, and GET /open-pos carries each PO's answer. Rules only from the masters:
 * nothing set = flagged as missing, the engine works on without it. Dates relative to today (no time bomb).
 */
covers(['GET /po-working/engine/status', 'POST /po-working/engine/run', 'GET /po-working/engine/pos/:uid']);

const today = istToday();
const at = (n: number) => addDays(today, n);

// ---- pure engine -------------------------------------------------------------------------------------------------------
const po = (uid: number, lines: [string, number, number][], extra: Partial<EnginePoIn> = {}): EnginePoIn => ({
  uid, poNumber: `PO${uid}`, warehouse: 'GGN', isMother: true, poType: 'B2B', priority: 1, minFillPct: null, partialAllowed: true,
  deadline: at(10), deadlineSource: 'expiry', lanes: [{ mode: 'PTL', days: 3 }, { mode: 'Air', days: 1 }],
  orderedValue: lines.reduce((s, [, q, p]) => s + q * p, 0), partialPick: false, closedInUniware: false,
  lines: lines.map(([sku, q, p]) => ({ sku, ordered: q, done: 0, cancelled: 0, remaining: q, unitPrice: p })), ...extra,
});
const input = (pos: EnginePoIn[], extra: Partial<EngineIn> = {}): EngineIn => ({
  today, pos, mothers: ['GGN', 'MUM'],
  pools: new Map([['GGN\u0001A', { fresh: 500, aged: 0 }], ['MUM\u0001A', { fresh: 100, aged: 0 }]]),
  incoming: new Map(), warehouses: new Map([['GGN', { bufferDays: 1, putawayDays: 1, capacity: null }], ['MUM', { bufferDays: 1, putawayDays: 1, capacity: null }]]),
  settings: { transferDays: 2, recallCostPerUnit: 6 }, ...extra,
});
const byUid = (out: ReturnType<typeof runEngine>) => Object.fromEntries(out.pos.map((p) => [p.uid, p]));

describe('engine (pure)', () => {
  it('stock now in date order: the earlier PO is ready, the later one gets the rest', () => {
    const r = byUid(runEngine(input([po(2, [['A', 300, 100]], { deadline: at(12) }), po(1, [['A', 400, 100]], { deadline: at(8) })])));
    expect(r[1]).toMatchObject({ tag: 'ready', recommended: 'allocate', sendUnits: 400, lossValue: 0 });
    expect(r[2].lines[0]).toMatchObject({ now: 100 }); // 500 - 400
  });

  it('hold: stock coming before the last pack day is waited for when it lowers the loss', () => {
    const r = byUid(runEngine(input([po(1, [['A', 600, 100]])], {
      incoming: new Map([['GGN\u0001A', [{ day: at(3), qty: 150, what: 'purchase' as const, ref: 'PO-X' }]]]),
    })));
    expect(r[1]).toMatchObject({ tag: 'hold', recommended: 'hold', sendUnits: 600, lossValue: 0 });
    expect(r[1].options.find((o) => o.option === 'cancel_short')).toMatchObject({ units: 500, loss: 10000, whyNot: 'Loses Rs 10,000 more than Hold 3 days' });
  });

  it('PM design: a hold must save enough and land within the delivery target; otherwise send now', () => {
    const run = (extra: Partial<EnginePoIn>, settings: Partial<EngineIn['settings']>) => byUid(runEngine(input([po(1, [['A', 600, 100]], extra)], {
      incoming: new Map([['GGN\u0001A', [{ day: at(3), qty: 150, what: 'purchase' as const, ref: null }]]]), settings: { transferDays: 2, recallCostPerUnit: 6, ...settings },
    })))[1];
    const hold = (r: ReturnType<typeof run>) => r.options.find((o) => o.option === 'hold');
    // waiting saves Rs 10,000: over 5% of Rs 60,000, under Rs 20,000 (the larger counts)
    expect(run({}, { holdMinSavePct: 5 }).recommended).toBe('hold');
    const small = run({}, { holdMinSavePct: 5, holdMinSaveValue: 20_000 });
    expect([small.recommended, hold(small)?.worth]).toEqual(['cancel_short', false]);
    // PTL 3 days: sent today = day 3, after the hold = day 6
    const late = run({ poDate: at(-5) }, { deliveryTargetDays: 10 });
    expect([late.recommended, hold(late)?.worth, hold(late)?.whyNot]).toEqual(['cancel_short', false, `Waiting lands on ${at(6)}, after the delivery target ${at(5)}`]);
    expect(run({ poDate: at(-4) }, { deliveryTargetDays: 10 }).recommended).toBe('hold'); // lands on the target day
    expect(run({ poDate: at(-20) }, { deliveryTargetDays: 10 }).recommended).toBe('hold'); // past its target either way
    expect(run({ poDate: at(-5) }, { deliveryTargetDays: 0 }).recommended).toBe('hold'); // no target
    // the channel's own days (Blinkit 9) win over the setting; the wait is packed in parts, dispatched together
    expect(run({ poDate: at(-4), targetDays: 9 }, { deliveryTargetDays: 10 }).recommended).toBe('cancel_short');
    expect(run({ poDate: at(-5), targetDays: 12 }, { deliveryTargetDays: 10 }).recommended).toBe('hold');
    expect(hold(run({}, {}))?.note).toContain('Pack the 500 on the shelf now, dispatch all together');
  });

  it('an SKU the planner cancelled takes no stock (now, coming, transfer): the next PO gets it', () => {
    const extra: Partial<EngineIn> = { incoming: new Map([['GGN\u0001A', [{ day: at(3), qty: 50, what: 'purchase' as const, ref: null }]]]), pools: new Map([['GGN\u0001A', { fresh: 100, aged: 0 }], ['GGN\u0001B', { fresh: 20, aged: 0 }], ['MUM\u0001A', { fresh: 60, aged: 0 }]]) };
    const first = po(1, [['A', 300, 100], ['B', 20, 100]], { deadline: at(8) }), second = po(2, [['A', 90, 100]], { deadline: at(12) });
    expect(byUid(runEngine(input([first, second], extra)))[2].sendUnits).toBe(0);
    const cancelled = { ...first, lines: first.lines.map((l) => (l.sku === 'A' ? { ...l, cancelChosen: true } : l)) };
    const r = byUid(runEngine(input([cancelled, second], extra)));
    expect(r[1].lines[0]).toMatchObject({ now: 0, coming: [], transfers: [], short: 0, cancelChosen: true });
    expect(r[1]).toMatchObject({ recommended: 'cancel_short', sendUnits: 20, lossValue: 30000 }); // the cancelled units are still a loss
    expect(r[1].reasons.join(' ')).toContain('Cancelled by the planner: A');
    expect(r[2]).toMatchObject({ recommended: 'allocate', sendUnits: 90, lossValue: 0 });
  });

  it('a channel about to run out = Critical and gets the stock before an earlier PO', () => {
    const early = po(1, [['A', 400, 100]], { deadline: at(8) }), later = (channelOut: EnginePoIn['channelOut']) => po(2, [['A', 300, 100]], { deadline: at(12), channelOut });
    expect(byUid(runEngine(input([early, later(null)])))[2].lines[0].now).toBe(100);
    const r = byUid(runEngine(input([early, later({ sku: 'A', days: 5, more: 1 })])));
    expect(r[2]).toMatchObject({ poClass: 'critical', classReason: 'Channel runs out of A in 5 d (+1 SKUs)', dates: { critical: ['channel_out'] } });
    expect([r[2].lines[0].now, r[1].lines[0].now]).toEqual([300, 200]);
  });

  it('a PO that cannot go in part (partial not allowed) gives its stock away; rescued only when the total loss drops (transfer)', () => {
    // GGN 500 now + 150 coming; PO1 400 (first), PO2 300 must go in full, PO3 200 later. MUM 100 can come in 2 + 1 days.
    const out = runEngine(input([
      po(1, [['A', 400, 100]], { deadline: at(5) }),
      po(2, [['A', 300, 100]], { deadline: at(6), partialAllowed: false }),
      po(3, [['A', 200, 100]], { deadline: at(13) }),
    ], { incoming: new Map([['GGN\u0001A', [{ day: at(2), qty: 150, what: 'purchase' as const, ref: null }]]]) }));
    const r = byUid(out);
    expect(r[1]).toMatchObject({ tag: 'ready', lossValue: 0 });
    expect(r[2]).toMatchObject({ tag: 'transfer', recommended: 'transfer', sendUnits: 300 });
    expect(r[2].lines[0].transfers).toEqual([{ from: 'MUM', qty: 50 }]);
    expect(r[2].lossValue).toBe(300); // 50 units x recall cost 6
    // PO3 takes the other 50 MUM units too (loss 15,000 + 50 x 6 = 15,300 beats 20,000 with nothing sent)
    expect(r[3]).toMatchObject({ tag: 'transfer', sendUnits: 50, lossValue: 15300 });
    expect(out.pos.reduce((s, p) => s + p.lossValue, 0)).toBe(15600); // was 30,000 with PO2 dropped
  });

  it('transfer days per pair: a pair set too long = no transfer from there; not set = the setting', () => {
    const pos = [po(1, [['A', 600, 100]], { deadline: at(5) })];
    expect(byUid(runEngine(input(pos)))[1].lines[0].transfers).toEqual([{ from: 'MUM', qty: 100 }]); // 2 days (setting)
    const far = byUid(runEngine(input(pos, { transferPairs: new Map([['MUMGGN', 20]]) })));
    expect(far[1].lines[0].transfers).toEqual([]);
    expect(transferDaysOf({ settings: { transferDays: 2, recallCostPerUnit: 6 }, transferPairs: new Map([['MUMGGN', 3]]) }, 'MUM', 'GGN')).toBe(3);
    expect(transferDaysOf({ settings: { transferDays: 2, recallCostPerUnit: 6 } }, 'GGN', 'MUM')).toBe(2);
  });

  it('step 6: Allocate / Cancel short qty, why each option lost, how the loss is worked out, the decision', () => {
    // GGN 500 now; PO1 needs 600: Allocate impossible, Cancel short sends 500 (loss 10,000); Recall 100 from MUM costs 600
    const r = byUid(runEngine(input([po(1, [['A', 600, 100]])])));
    const o = Object.fromEntries(r[1].options.map((x) => [x.option, x]));
    expect(o.allocate).toMatchObject({ feasible: false, whyNot: 'Only 500 of 600 units are on the shelf' });
    expect(o.cancel_short).toMatchObject({ feasible: true, units: 500, loss: 10000, basis: 'Value not sent: Rs 60,000 still to send - Rs 50,000 sent = Rs 10,000' });
    expect(o.transfer).toMatchObject({ feasible: true, units: 600, loss: 600, from: ['MUM'] });
    expect(o.transfer.basis).toContain('+ 100 units x Rs 6 recall = Rs 600');
    expect(r[1]).toMatchObject({ recommended: 'transfer', tag: 'transfer' });
    expect(o.transfer.whyNot).toBeNull();
    expect(o.cancel_short.whyNot).toBe('Loses Rs 9,400 more than Recall from MUM');
    expect(r[1].decision).toBe('Recall from MUM: loss Rs 600, the lowest of 2 possible options');
    // everything on the shelf = Allocate, nothing lost
    const full = byUid(runEngine(input([po(2, [['A', 100, 100]])])));
    expect(full[2]).toMatchObject({ recommended: 'allocate', decision: 'Allocate: everything is on the shelf, nothing is lost' });
  });

  it('step 6: same loss = the PO type\'s tie order from the settings (B2B hold first, B2C cancel short first)', () => {
    // a free line (Rs 0) comes on day 3: Hold sends 10 more units for the same loss as Cancel short -> the tie order decides
    const same = (poType: string, settings: Partial<EngineIn['settings']> = {}) => byUid(runEngine(input([po(1, [['A', 600, 100], ['B', 10, 0]], { poType })], {
      mothers: ['GGN'],
      incoming: new Map([['GGN\u0001B', [{ day: at(3), qty: 10, what: 'purchase' as const, ref: 'PO-0' }]]]),
      settings: { transferDays: 2, recallCostPerUnit: 6, ...settings },
    })))[1];
    expect(same('B2B')).toMatchObject({ recommended: 'hold' });
    expect(same('B2B').decision).toContain('(same loss as Cancel short qty: the B2B order picks it)');
    expect(same('B2C')).toMatchObject({ recommended: 'cancel_short' });
    expect(same('B2C').options.find((x) => x.option === 'hold')!.whyNot).toBe('Same loss as Cancel short qty; the B2C / D2C order in Masters & settings puts Cancel short qty first');
    expect(same('B2B', { tieB2b: ['cancel_short', 'hold', 'transfer', 'appointment_change'] })).toMatchObject({ recommended: 'cancel_short' });
  });

  it('no partial dispatch + not enough in time = at risk, its stock goes to the next PO', () => {
    const r = byUid(runEngine(input([
      po(1, [['A', 900, 100]], { deadline: at(5), partialAllowed: false }),
      po(2, [['A', 300, 100]], { deadline: at(8) }),
    ], { mothers: ['GGN'] })));
    expect(r[1]).toMatchObject({ tag: 'at_risk', sendUnits: 0, lossValue: 90000 });
    expect(r[2]).toMatchObject({ tag: 'ready', sendUnits: 300 });
  });

  it('B2B takes only fresh stock; B2C takes aged first', () => {
    const pools = new Map([['GGN\u0001A', { fresh: 10, aged: 50 }]]);
    const r = byUid(runEngine(input([po(1, [['A', 40, 10]], { deadline: at(4) }), po(2, [['A', 40, 10]], { poType: 'B2C', deadline: at(5) })], { pools, mothers: ['GGN'] })));
    expect(r[1].lines[0].now).toBe(10);
    expect(r[2].lines[0].now).toBe(40);
  });

  it('late, not a mother warehouse, done in Uniware, missing rules', () => {
    const r = byUid(runEngine(input([
      po(1, [['A', 10, 10]], { deadline: today, priority: null, minFillPct: null, partialAllowed: null }),
      po(2, [['A', 10, 10]], { warehouse: 'DS', isMother: false }),
      po(3, [['A', 10, 10]], { lines: [{ sku: 'A', ordered: 10, done: 10, cancelled: 0, remaining: 0, unitPrice: 10 }] }),
    ], { warehouses: new Map() })));
    expect(r[1].tag).toBe('late');
    expect(r[1].defaulted).toEqual(expect.arrayContaining(['Priority', 'Partial dispatch allowed', 'Packing capacity', 'Putaway days']));
    expect(r[1].missing).not.toContain('Priority');
    expect(r[2].tag).toBe('not_mother');
    expect(r[3].tag).toBe('done');
  });

  it('packing capacity full: the pack day moves later while it still meets the last dispatch day', () => {
    const warehouses = new Map([['GGN', { bufferDays: 0, putawayDays: 0, capacity: 300 }]]);
    const out = runEngine(input([po(1, [['A', 250, 10]], { deadline: at(4) }), po(2, [['A', 200, 10]], { deadline: at(6) })], { warehouses, mothers: ['GGN'] }));
    const r = byUid(out);
    expect(r[1].packDay).toBe(today);
    expect(r[2].packDay).toBe(at(1));
    expect(out.capacity.GGN).toEqual([{ day: today, units: 250, capacity: 300 }, { day: at(1), units: 200, capacity: 300 }]);
  });
});

// ---- API -------------------------------------------------------------------------------------------------------------
const V = '/api/v1/po-working';
let m: Masters;
let admin: TestLogin;
let viewer: TestLogin;
let mother: number;

const seedPo = async (poNumber: string, qty: number, value: number, extra: Record<string, unknown> = {}) => {
  const uid = await insert('master_purchase_orders', {
    poNumber, channel: 'BigBasket', facility: 'MUM_WAREHOUSE2', facilityId: mother, locationId: m.locationId, poDate: at(-3), labelsLink: at(10),
    statusActive: 'Active', statusPlanning: 'Confirmed', poGroup: 'Channel', ...extra,
  });
  await insert('details_purchase_orders', { shipmentOrderId: uid, skuCode: 'SKU1', qty, poValue: value, createdAt: new Date(), updatedAt: new Date() });
  return uid;
};
const seedStock = async (qty: number) => {
  const load = await insert('opw_stock_loads', { data_day: today, status: 'loaded', trigger_source: 'script', files: '{}' });
  await insert('opw_stock_batches', { load_id: load, facility_code: 'MUM_WAREHOUSE2', sku_code: 'SKU1', expiry_date: null, kind: 'usable', qty, blocked_qty: 0 });
  return load;
};

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  mother = await insert('master_facilities', { code: 'MUM_WAREHOUSE2', name: 'Bhiwandi', is_active: 1, source: 'manual', uniware_export: 0, intransit_type: 'MWH' });
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('engine API', () => {
  it('access: login + page; running needs an editor', async () => {
    await api().get(`${V}/engine/status`).expect(401);
    await api().get(`${V}/engine/status`).set('Cookie', (await loginAs(null)).cookie).expect(403);
    await api().post(`${V}/engine/run`).set('Cookie', viewer.cookie).expect(403);
    const st = (await api().get(`${V}/engine/status`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(st).toMatchObject({ current: null, lastAttempt: null, recent: [], stale: false, keepDays: 30 });
  });

  it('no stock load yet = 409, nothing stored', async () => {
    const res = await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(409);
    expect(res.body.error.code).toBe('OPW_ENGINE_NO_STOCK');
    expect(await count('opw_engine_runs')).toBe(0);
  });

  it('runs on the newest stock, stores every open PO, the list and one PO read it back', async () => {
    const load = await seedStock(60);
    const a = await seedPo('ENG-A', 50, 5000, { labelsLink: at(6) });
    const b = await seedPo('ENG-B', 40, 4000, { labelsLink: at(9) });
    const res = (await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(res.summary).toMatchObject({ pos: 2, sendUnits: 60 });
    const [run] = await rows('SELECT * FROM opw_engine_runs ORDER BY id');
    expect(run).toMatchObject({ load_id: load, status: 'done', trigger_source: 'button' });
    expect(await count('opw_engine_pos')).toBe(2);

    const st = (await api().get(`${V}/engine/status`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(st.current).toMatchObject({ id: res.runId, status: 'done' });
    expect(st.stale).toBe(false);

    const list = (await api().get(`${V}/open-pos`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(list.engineRunId).toBe(res.runId);
    const by = Object.fromEntries((list.rows as { poNumber: string; engine: Record<string, unknown> }[]).map((r) => [r.poNumber, r.engine]));
    expect(by['ENG-A']).toMatchObject({ tag: 'ready', sendUnits: 50, lossValue: 0 }); // earlier date first
    expect(by['ENG-B']).toMatchObject({ tag: 'short', sendUnits: 10, lossValue: 3000 });

    const one = (await api().get(`${V}/engine/pos/${b}`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(one).toMatchObject({ uid: b, tag: 'short', recommended: 'cancel_short' });
    expect(one.decision).toMatch(/^Cancel short qty: loss Rs 3,000/);
    expect(one.lines[0]).toMatchObject({ sku: 'SKU1', remaining: 40, now: 10, short: 30 });
    expect(Array.isArray(one.options) && Array.isArray(one.timeline)).toBe(true);
    await api().get(`${V}/engine/pos/${a + b + 999}`).set('Cookie', viewer.cookie).expect(404);
    await api().get(`${V}/engine/pos/abc`).set('Cookie', viewer.cookie).expect(404);
  });

  it('an SKU cancelled under the current final action frees its stock; a new final action takes it back', async () => {
    await seedStock(60);
    const a = await seedPo('ENG-X', 50, 5000);
    await seedPo('ENG-Y', 40, 4000);
    const send = async () => {
      await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200);
      return Object.fromEntries((await rows('SELECT po_number p, send_units u FROM opw_engine_pos WHERE run_id = (SELECT MAX(id) FROM opw_engine_runs)')).map((r) => [r.p, Number(r.u)]));
    };
    expect(await send()).toEqual({ 'ENG-X': 50, 'ENG-Y': 10 });
    const final = (current: number) => insert('opw_final_actions', { po_uid: a, po_number: 'ENG-X', action: 'hold', action_text: 'Hold', source: 'single', is_current: current });
    const id = await final(1);
    await insert('opw_final_action_skus', { final_id: id, sku_code: 'SKU1', choice: 'cancel', send_qty: 0, cancel_qty: 50, loss_value: 5000 });
    expect(await send()).toEqual({ 'ENG-X': 0, 'ENG-Y': 40 });
    await rows('UPDATE opw_final_actions SET is_current = 0 WHERE id = ?', [id]);
    await final(1);
    expect(await send()).toEqual({ 'ENG-X': 50, 'ENG-Y': 10 });
  });

  it('a newer stock load marks the run stale; the channel rules from the masters are used', async () => {
    await insert('opw_channel_rules', { channel_id: m.channelId, po_type: 'B2B', priority: 1, closing_tat_days: 7, partial_allowed: 0 });
    await seedStock(60);
    await seedPo('ENG-C', 100, 10000);
    await api().post(`${V}/engine/run`).set('Cookie', admin.cookie).expect(200);
    const [p] = await rows('SELECT * FROM opw_engine_pos ORDER BY id');
    expect(p).toMatchObject({ tag: 'at_risk', send_units: 0 }); // 60 of 100, partial not allowed
    expect(Number(p.loss_value)).toBe(10000);
    await seedStock(200);
    expect((await api().get(`${V}/engine/status`).set('Cookie', viewer.cookie).expect(200)).body.data.stale).toBe(true);
  });
});
