import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, resetDb } from '../helpers/db';
import { covers } from '../helpers/routes';

/*
 * D2C jobs that act by themselves (2026-12-09): the Open Sale mail record, the saved Uniware web login (Connect
 * Uniware) and the invoice PDF attach status. The test database is never the prod one, so every mode is a dry run;
 * no Gmail or Uniware call is made here (the Check mail happy path and the attach run are unit-tested).
 */
covers([
  'GET /d2c-transfers/open-sale-mail', 'POST /d2c-transfers/open-sale-mail/run',
  'GET /d2c-transfers/uniware-session', 'POST /d2c-transfers/uniware-session', 'GET /d2c-transfers/invoice-docs',
  'GET /d2c-transfers/auto-report', 'POST /d2c-transfers/invoice-pdfs',
]);

const P = '/api/v1/d2c-transfers';
let admin: TestLogin;
let viewer: TestLogin;

beforeEach(async () => {
  await resetDb();
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('Open Sale mail', () => {
  it('viewer reads the (empty) record; the mode is a dry run off prod', async () => {
    const r = (await api().get(`${P}/open-sale-mail`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r).toMatchObject({ lastCheckAt: null, mails: [], mode: { mode: 'dry_run' } });
  });
  it('Check mail now needs an editor', async () => {
    await api().post(`${P}/open-sale-mail/run`).set('Cookie', viewer.cookie).send({ dryRun: true }).expect(403);
  });
});

describe('Connect Uniware', () => {
  it('viewer reads the login info: not connected, never the cookie', async () => {
    const r = (await api().get(`${P}/uniware-session`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r).toMatchObject({ connected: false, stale: false, obtainedAt: null });
    expect(JSON.stringify(r)).not.toMatch(/enc|cookie|JSESSIONID/i);
  });
  it('viewer 403; an editor without a usable login gets 400 and nothing is saved', async () => {
    await api().post(`${P}/uniware-session`).set('Cookie', viewer.cookie).send({ cookies: [] }).expect(403);
    const res = await api().post(`${P}/uniware-session`).set('Cookie', admin.cookie).send({ cookies: [{ name: 'other', value: 'x', domain: 'example.com' }] });
    expect(res.status).toBe(400);
    const r = (await api().get(`${P}/uniware-session`).set('Cookie', admin.cookie).expect(200)).body.data;
    expect(r.connected).toBe(false);
  });
});

describe('automation report', () => {
  it('viewer: empty lists and dry-run modes; a bad days value is 400', async () => {
    const r = (await api().get(`${P}/auto-report?days=7`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r).toMatchObject({ days: 7, pdfs: [], auto: [], pdfMode: { live: false }, autoMode: { live: false } });
    await api().get(`${P}/auto-report?days=500`).set('Cookie', viewer.cookie).expect(400);
  });
});

describe('Put PDF now', () => {
  it('viewer 403; a bad list is 400; off prod the attach is not live: 409 and nothing runs', async () => {
    await api().post(`${P}/invoice-pdfs`).set('Cookie', viewer.cookie).send({ invoiceIds: ['1'] }).expect(403);
    await api().post(`${P}/invoice-pdfs`).set('Cookie', admin.cookie).send({}).expect(400);
    const res = await api().post(`${P}/invoice-pdfs`).set('Cookie', admin.cookie).send({ invoiceIds: ['1'] }).expect(409);
    expect(res.body.error.code).toBe('D2C_PDF_OFF');
  });
});

describe('invoice PDF attach status', () => {
  it('viewer: dry run, no run yet, nothing failing', async () => {
    const r = (await api().get(`${P}/invoice-docs`).set('Cookie', viewer.cookie).expect(200)).body.data;
    expect(r).toMatchObject({ mode: 'dry_run', lastRun: null, failing: [] });
  });
});
