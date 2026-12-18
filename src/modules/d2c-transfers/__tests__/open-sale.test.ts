import { describe, expect, it } from 'vitest';
import { PROD_DATABASE } from '../../../config/env';
import { D2C_DEFAULT_SETTINGS } from '../../../constants';
import { OPEN_SALE_KEPT, OPEN_SALE_MODE, OPEN_SALE_STATUS } from '../../../constants/d2c-open-sale';
import { liveModeOf } from '../auto-mode';
import { EarlierDraft, pickReplacements, splitLines, withoutOpen } from '../open-sale/apply.service';
import { EMPTY_RECORD, entryOf, withEntry } from '../open-sale/ledger';
import { OpenSaleLine, parseRows, pickSheet } from '../open-sale/parse';
import { groupKeyOfName, groupNameOf, groupsOf, remarksOf, rowsOf } from '../open-sale/rows';
import { authRefusal, fromAddress, gmailAuth, isTrusted, upToOf } from '../open-sale/trust';
import { D2cMasters, validateRows } from '../validate';

/*
 * The Open Sale SKU Transfer mail -> drafts (2026-12-09, plans open-sale-mail-plan-v2 + open-sale-r2-plan-v2): the
 * live guard, which mails are trusted, the sheet, one draft per From + To + Remark, and what replaces what.
 */

const HEADER = ['Priority', 'SKU', 'Name', 'From (Mother WH)', 'To facility', 'Transfer qty', 'Remark', 'MWH to close first'];
const facts = { upTo: '2026-12-08', receivedAt: Date.parse('2026-12-09T07:26:00Z') };

const line = (over: Partial<OpenSaleLine> = {}, row = 2): OpenSaleLine => ({
  row, rank: row - 1, sku: 'MCAFF_A', name: 'A', sender: 'MUM_WAREHOUSE2', location: 'Mumbai2', qty: '10', remark: 'OpenSaleSuperUrgent', note: '', ...over,
});

const masters = (over: Partial<D2cMasters> = {}): D2cMasters => ({
  settings: { ...D2C_DEFAULT_SETTINGS },
  today: '2026-12-09',
  facilities: [
    { id: 1, code: 'MUM_WAREHOUSE2', name: 'Mumbai WH', isActive: true, allowTransfer: true, aliases: [] },
    { id: 2, code: 'mCaff_Mumbai2', name: 'Mumbai 2', isActive: true, allowTransfer: true, aliases: [] },
    { id: 3, code: 'GGN_WAREHOUSE', name: 'Gurgaon WH', isActive: true, allowTransfer: true, aliases: [] },
    { id: 4, code: 'mCaff_Gurgaon3', name: 'Gurgaon 3', isActive: true, allowTransfer: true, aliases: [] },
  ],
  locations: [
    { id: '10', channel: 'McaffeineB2C', code: 'Mumbai2', facilityId: 2, prefix: 'mCaff_Mumbai2', isActive: true, channelCategory: 'D2C' },
    { id: '11', channel: 'McaffeineB2C', code: 'Gurgaon3', facilityId: 4, prefix: 'mCaff_Gurgaon3', isActive: true, channelCategory: 'D2C' },
  ],
  routes: [
    { id: 1, senderId: 1, locationId: '10', isActive: true, uniwareChannelCode: 'D2C_TRANSFER', customerCode: 'C_MUM2', vendorCode: 'V_MUM' },
  ],
  skus: new Map([
    ['mcaff_a', { code: 'MCAFF_A', name: 'A', mrp: 499, isActive: true, productType: null, brand: 'mCaffeine' }],
    ['mcaff_b', { code: 'MCAFF_B', name: 'B', mrp: 349, isActive: true, productType: null, brand: 'mCaffeine' }],
  ]),
  open: new Map(),
  testOnly: false,
  ...over,
});

describe('live guard (shared)', () => {
  const ok = { flagName: 'X_LIVE', liveFlag: true, dbName: ` ${PROD_DATABASE} `, laptopMode: false, allFacilities: false, testOnly: false, dryRunAsked: false };
  it('live only on prod with the flag, and nothing else in the way', () => {
    expect(liveModeOf(ok)).toEqual({ live: true, reason: null });
    expect(liveModeOf({ ...ok, liveFlag: false }).reason).toBe('X_LIVE is not true');
    expect(liveModeOf({ ...ok, dbName: 'mcaff_postfg_dev' }).reason).toBe('not the prod database (mcaff_postfg_dev)');
    expect(liveModeOf({ ...ok, laptopMode: true }).live).toBe(false);
    // the dev EC2 (D2C_ALL_FACILITIES) never writes by itself
    expect(liveModeOf({ ...ok, allFacilities: true }).reason).toBe('D2C_ALL_FACILITIES=true');
    expect(liveModeOf({ ...ok, testOnly: true }).live).toBe(false);
    expect(liveModeOf({ ...ok, dryRunAsked: true }).reason).toBe('dry run asked');
  });
});

describe('trust', () => {
  it('From address, trusted list', () => {
    expect(fromAddress('Sadaquat Hussain <Sadaquat.Hussain@mcaffeine.com>')).toBe('sadaquat.hussain@mcaffeine.com');
    expect(fromAddress('sadaquat.hussain@mcaffeine.com')).toBe('sadaquat.hussain@mcaffeine.com');
    expect(isTrusted('sadaquat.hussain@mcaffeine.com')).toBe(true);
    expect(isTrusted('someone@else.com')).toBe(false);
  });

  it("only Gmail's first Authentication-Results counts", () => {
    const headers = [
      { name: 'Authentication-Results', value: 'mx.google.com; spf=pass smtp.mailfrom=x; dmarc=pass' },
      { name: 'Authentication-Results', value: 'mx.google.com; dmarc=fail (written further down by someone else)' },
    ];
    expect(authRefusal(gmailAuth(headers))).toBeNull();
    expect(authRefusal(gmailAuth([{ name: 'Authentication-Results', value: 'other.host; dmarc=fail' }]))).toBeNull();
    expect(authRefusal('mx.google.com; dkim=fail; spf=fail')).toBe('Gmail says spf=fail');
    expect(authRefusal('mx.google.com; dmarc=fail')).toBe('Gmail says dmarc=fail');
    expect(authRefusal('mx.google.com; dkim=fail; spf=pass; dmarc=pass')).toBeNull();
  });

  it('the up-to date of the subject (Fwd: ok)', () => {
    expect(upToOf('Open Sale SKU Transfer | Mother WH to Gurgaon3 / Mumbai2 / Kolkata3 | up to 8 Dec 2026')).toBe('2026-12-08');
    expect(upToOf('Fwd: Open Sale SKU Transfer | Mother WH to Mumbai2 | up to 30 November 2026')).toBe('2026-11-30');
    expect(upToOf('Open Sale SKU Transfer | Mother WH to Mumbai2 | up to 31 Nov 2026')).toBeNull();
    expect(upToOf('POST_FG: Open Sale drafts - up to 08 Dec 2026')).toBeNull();
  });
});

describe('sheet', () => {
  it('"Transfer detail" tab, else the first', () => {
    expect(pickSheet(['Summary', 'transfer  DETAIL'])).toBe('transfer  DETAIL');
    expect(pickSheet(['Sheet1', 'Other'])).toBe('Sheet1');
    expect(pickSheet([])).toBeNull();
  });

  it('header found in the top rows, any order; sorted by Priority; 548.0 read as 548', () => {
    const rows = [['Open sale report'], [], ['SKU', 'Transfer qty', 'To facility', 'From (Mother WH)', 'Priority', 'Remark'],
      ['B', '548.0', 'Mumbai2', 'MUM_WAREHOUSE2', '2', 'lowAgeSKU'], ['', '', '', '', '', ''], ['A', '5', 'Mumbai2', 'MUM_WAREHOUSE2', '1', '']];
    const r = parseRows(rows, 100);
    expect(r.error).toBeNull();
    expect(r.lines.map((l) => [l.sku, l.qty, l.row])).toEqual([['A', '5', 6], ['B', '548', 4]]);
  });

  it('refuses a missing column, no lines, too many lines', () => {
    expect(parseRows([['SKU', 'Transfer qty', 'To facility']], 10).error).toContain('From (Mother WH)');
    expect(parseRows([HEADER], 10).error).toBe('The sheet has no lines');
    expect(parseRows([HEADER, ['1', 'A', '', 'X', 'Y', '1', '', ''], ['2', 'B', '', 'X', 'Y', '1', '', '']], 1).error).toContain('more than 1');
  });
});

describe('one draft per From + To + Remark', () => {
  it('two remarks on one lane are two drafts; Priority = the Remark, reference tag P0 (2026-12-18)', () => {
    const g = groupsOf([line(), line({ sku: 'MCAFF_B', remark: 'lowAgeSKU' }, 3), line({ remark: 'opensalesuperurgent ' }, 4)], facts);
    expect(g.map((x) => [x.group, x.priority, x.tag, x.lines.length])).toEqual([
      ['OpenSale 08Dec2026 MUM_WAREHOUSE2->Mumbai2 #opensalesuperurgent', 'OpenSaleSuperUrgent', 'P0', 2],
      ['OpenSale 08Dec2026 MUM_WAREHOUSE2->Mumbai2 #lowagesku', 'lowAgeSKU', 'P0', 1],
    ]);
  });

  it('a blank remark is its own draft, Priority and tag P0; a long remark stays under the group limit', () => {
    const g = groupsOf([line({ remark: '' }), line({ remark: 'x'.repeat(300) }, 3)], facts);
    expect(g[0].tag).toBe('P0');
    expect(g[0].priority).toBe('P0');
    expect(g[1].priority).toBe('x'.repeat(300));
    expect(g[1].tag).toBe('P0');
    expect(g[0].group.endsWith(' #')).toBe(true);
    expect(g[1].group.length).toBeLessThanOrEqual(100);
    expect(groupKeyOfName(g[1].group)).toBe(g[1].key);
  });

  it('earlier group names read back as draft keys (old names without # have an empty remark part)', () => {
    expect(groupKeyOfName(groupNameOf('2026-12-08', 'MUM_WAREHOUSE2', 'Mumbai2', 'lowAgeSKU'))).toBe('mum_warehouse2>mumbai2>#lowagesku');
    expect(groupKeyOfName('OpenSale 07Dec2026 MUM_WAREHOUSE2->Mumbai2')).toBe('mum_warehouse2>mumbai2>#');
    expect(groupKeyOfName('Some other group')).toBeNull();
  });

  it('rows: Internal, McaffeineB2C, PO date = mail day in India, same remarks in a draft', () => {
    const rows = rowsOf(groupsOf([line(), line({ sku: 'MCAFF_B', note: 'open purchase 10' }, 3)], facts), facts);
    expect(rows.map((r) => [r.channel, r.type, r.poDate, r.priority, r.expiry])).toEqual([
      ['McaffeineB2C', 'Internal', '2026-12-09', 'OpenSaleSuperUrgent', ''], ['McaffeineB2C', 'Internal', '2026-12-09', 'OpenSaleSuperUrgent', ''],
    ]);
    expect(rows[0].remarks).toBe(rows[1].remarks);
    expect(rows[0].remarks).toContain('Open Sale mail up to 08 Dec 2026 (recv 09 Dec 12:56). 2 OpenSaleSuperUrgent lines.');
    expect(rows[0].remarks).toContain('MWH to close first: MCAFF_B open purchase 10');
    const v = validateRows(rows, masters());
    expect(v.canImport).toBe(true);
    expect(v.transfers).toHaveLength(1);
  });

  it('remarks are cut to 1000 characters', () => {
    const many = Array.from({ length: 80 }, (_, i) => line({ sku: `S${i}`, note: 'a long note about the mother warehouse to close first' }, i + 2));
    const text = remarksOf(many, facts, 3);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toMatch(/\+\d+ more \(see Open Sale mail log\)$/);
  });
});

describe('bad lines', () => {
  it('an SKU problem skips the line; a lane problem skips the whole draft', () => {
    const g = groupsOf([line(), line({ sku: 'NOPE' }, 3), line({ location: 'Gurgaon3' }, 4)], facts);
    const s = splitLines(g, facts, masters());
    expect(s.groups.map((x) => [x.location, x.lines.map((l) => l.sku)])).toEqual([['Mumbai2', ['MCAFF_A']]]);
    expect(s.skipped.get(g[0].key)).toBe(1);
    expect(s.failed.has(g[1].key)).toBe(true);
    expect(s.problems.map((p) => p.row)).toEqual([3, 4]);
    expect(s.problems[1].message).toMatch(/^whole draft skipped: /);
  });

  it('drafts about to be replaced do not count as open transfers', () => {
    const m = masters({ open: new Map([['1:2:mcaff_a', ['IT-1', 'IT-2']], ['1:2:mcaff_b', ['IT-1']]]) });
    expect([...withoutOpen(m, ['IT-1']).open]).toEqual([['1:2:mcaff_a', ['IT-2']]]);
  });
});

describe('what replaces what', () => {
  const e = (code: string, key: string | null, soState: string | null = null): EarlierDraft => ({ uid: code, code, key, soState });
  it('untouched + new or absent -> cancel; failed lane, edited or Create SO tried -> kept', () => {
    const earlier = [e('A', 'k1'), e('B', 'k2'), e('C', 'k3'), e('D', 'k1', 'failed'), e('E', 'k1')];
    const r = pickReplacements(earlier, new Set(['E']), new Set(['k1']), new Set(['k3']));
    expect(r.cancel.map((x) => x.code)).toEqual(['A', 'B']);
    expect(r.kept.map((x) => [x.code, x.why])).toEqual([['C', OPEN_SALE_KEPT.LANE_FAILED], ['D', OPEN_SALE_KEPT.SO_TRIED], ['E', OPEN_SALE_KEPT.EDITED]]);
  });
});

describe('record: a newer look at a mail replaces its dry runs and failures (2026-12-11)', () => {
  const e = (id: string, status: (typeof OPEN_SALE_STATUS)[keyof typeof OPEN_SALE_STATUS], at: string) =>
    ({ ...entryOf({ gmailId: id, receivedAt: '2026-12-10T05:00:00Z', from: 'x', upTo: null, mode: OPEN_SALE_MODE.DRY_RUN, modeReason: null }), status, at });
  it('keeps applied entries and other mails, drops the same mail dry run or failure', () => {
    let r = withEntry(EMPTY_RECORD, e('A', OPEN_SALE_STATUS.APPLIED, '1'));
    r = withEntry(r, e('B', OPEN_SALE_STATUS.DRY_RUN, '2'), false);
    r = withEntry(r, e('B', OPEN_SALE_STATUS.FAILED, '3'), false);
    r = withEntry(r, e('B', OPEN_SALE_STATUS.DRY_RUN, '4'), false);
    expect(r.mails.map((m) => [m.gmailId, m.status, m.at])).toEqual([['B', 'dry_run', '4'], ['A', 'applied', '1']]);
    r = withEntry(r, e('A', OPEN_SALE_STATUS.DRY_RUN, '5'), false);
    expect(r.mails.map((m) => [m.gmailId, m.at])).toEqual([['A', '5'], ['B', '4'], ['A', '1']]);
  });
});
