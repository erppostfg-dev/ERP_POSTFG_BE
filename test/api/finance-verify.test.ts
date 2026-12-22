import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, loginAs, type TestLogin } from '../helpers/auth';
import { closeDb, count, resetDb, rows } from '../helpers/db';
import { bigBasketPo, seedMasters, type Masters } from '../helpers/fixtures';
import { runPo } from '../helpers/po-flow';
import { covers } from '../helpers/routes';

/*
 * Process change (2026-12-22, PM): Finance verifies processed POs before Uniware (MRP, margin, GST) and gives the final
 * approval of margin changes. Verify / reject = the special permission po-verify:verify (role finance; admin / developer
 * always); an editor of PO Processing & Review without it can no longer verify. Many rejects at once, each with a remark,
 * for the line items file with Is Verified = Rejected.
 */
covers(['POST /po-verify/reject']);

const V = '/api/v1/po-verify';
let m: Masters;
let finance: TestLogin;
let opsExec: TestLogin;

const done = (po: string) => runPo(bigBasketPo(m, { po_number: po }));

beforeEach(async () => {
  await resetDb();
  m = await seedMasters();
  finance = await loginAs('finance');
  opsExec = await loginAs('operations-executive');
});
afterAll(closeDb);

describe('who verifies', () => {
  it('Finance verifies; an Operations Executive (PO review editor) without the permission gets 403 and nothing is written', async () => {
    const a = await done('FIN90000001');
    const refused = await api().post(`${V}/verify`).set('Cookie', opsExec.cookie).send({ uploadIds: [a.id] });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('VERIFY_NOT_ALLOWED');
    expect(await count('po_verifications')).toBe(0);
    await api().post(`${V}/verify`).set('Cookie', finance.cookie).send({ uploadIds: [a.id] }).expect(200);
    expect(await rows('SELECT action, done_by FROM po_verifications')).toEqual([{ action: 'verified', done_by: finance.userId }]);
  });
  it('the Finance role sees PO Processing & Review + Approvals but cannot edit a review', async () => {
    const me = (await api().get('/api/v1/auth/me').set('Cookie', finance.cookie).expect(200)).body.data;
    expect(me.access['/operations/po-review']).toBe('viewer');
    expect(me.access['/approvals']).toBe('viewer');
    expect(me.capabilities['po-verify:verify']).toBe(true);
  });
});

describe('reject many (line items file: Is Verified = Rejected)', () => {
  it('each PO goes back to In Review with "Rejected by Finance: <remark>"; one bad id never stops the rest', async () => {
    const a = await done('FIN90000011');
    const b = await done('FIN90000012');
    const res = await api().post(`${V}/reject`).set('Cookie', finance.cookie)
      .send({ items: [{ uploadId: a.id, remark: 'GST 5% on PO, 18% in master' }, { uploadId: '999999', remark: 'x' }, { uploadId: b.id, remark: 'MRP differs' }] }).expect(200);
    expect(res.body.data.rejected).toBe(2);
    expect(res.body.data.failed.map((f: { uploadId: string }) => f.uploadId)).toEqual(['999999']);
    const sent = await rows<{ upload_id: string; remark: string }>("SELECT upload_id, remark FROM po_verifications WHERE action = 'sent_back' ORDER BY upload_id");
    expect(sent).toEqual([
      { upload_id: a.id, remark: 'Rejected by Finance: GST 5% on PO, 18% in master' },
      { upload_id: b.id, remark: 'Rejected by Finance: MRP differs' },
    ]);
    expect(await rows('SELECT status FROM po_uploads WHERE id IN (?, ?)', [a.id, b.id])).toEqual([{ status: 'needs_review' }, { status: 'needs_review' }]);
  });
  it('400 when a remark is missing (Rejected needs a remark) or the list is empty / too long; 403 without the permission', async () => {
    const a = await done('FIN90000021');
    for (const items of [undefined, [], [{ uploadId: a.id }], [{ uploadId: a.id, remark: '  ' }], Array.from({ length: 51 }, () => ({ uploadId: a.id, remark: 'x' }))]) {
      expect((await api().post(`${V}/reject`).set('Cookie', finance.cookie).send({ items })).status).toBe(400);
    }
    expect((await api().post(`${V}/reject`).set('Cookie', opsExec.cookie).send({ items: [{ uploadId: a.id, remark: 'x' }] })).status).toBe(403);
    expect(await count('po_verifications')).toBe(0);
  });
});

describe('margin changes: the final approval is Finance', () => {
  it('Operations Manager gives step 1, Finance the final approval (applied)', async () => {
    const requester = await loginAs('admin');
    const manager = await loginAs('operations-manager');
    const asked = await api().patch(`/api/v1/masters/edit/channel_sku/${m.channelSkuId}`).set('Cookie', requester.cookie).send({ changes: { marginPercent: 25 }, remark: 'new margin' }).expect(200);
    const id = asked.body.data.marginRequestId as string;
    const refused = await api().post(`/api/v1/approvals/margin-changes/${id}/approve`).set('Cookie', finance.cookie).send({});
    expect(refused.status).toBe(403);
    await api().post(`/api/v1/approvals/margin-changes/${id}/approve`).set('Cookie', manager.cookie).send({}).expect(200);
    const res = await api().post(`/api/v1/approvals/margin-changes/${id}/approve`).set('Cookie', finance.cookie).send({}).expect(200);
    expect(res.body.data.status).toBe('applied');
  });
});
