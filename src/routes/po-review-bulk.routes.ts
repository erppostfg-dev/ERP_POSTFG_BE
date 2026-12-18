import { Router } from 'express';
import multer from 'multer';
import { ACCESS_LEVEL, BULK_BODY, BULK_DOCS, BULK_ORDERS_TEAM, ERROR_CODES, PAGE } from '../constants';
import { env } from '../config/env';
import { appError } from '../utils/AppError';
import { queueCreates } from '../modules/uniware-create/create.service';
import { requireAuth, requirePage } from '../modules/auth/auth.middleware';
import { bulkSaleUploads, teamBulkOrder, teamBulkOrders, trimBulkOrder } from '../modules/bulk-orders/bulk-orders.service';
import { bulkOrderStock } from '../modules/bulk-orders/bulk-stock.service';
import { teamOpenBulkDocument, teamSetBulkPayment, teamUploadBulkDocument } from '../modules/bulk-orders/bulk-documents.service';
import { bulkProcessOptions, hideBulkCustomer, processBulkOrder } from '../modules/bulk-orders/bulk-process.service';
import { sendDocument } from './bulk-documents.send';

/*
 * PO Processing & Review > Bulk Orders (2026-11-11, Bulk Orders step 3a): our team sees the portal's Marketing /
 * Institutional orders, READ ONLY, with PO review access (the portal's bulk roles are not needed; portal people, who have
 * no PO review page, are refused). Processing an approved order (warehouse, customer code, Create PO) = step 3b.
 *   GET /po-review/bulk-orders?type=&status=&q=&page=&pageSize=   orders of both types, newest first;
 *                                                                  meta.waiting = approved orders per type (tab count)
 *   GET /po-review/bulk-orders/:id                                 one order with lines + timeline + documents
 *   POST /po-review/bulk-orders/:id/documents                      multipart kind + file (PO review EDITOR; 2026-11-12)
 *   GET /po-review/bulk-orders/:id/documents/:docId                the file (streamed from S3)
 *   GET /po-review/bulk-orders/:id/process-options                 warehouses + matching saved customers (EDITOR; 3b)
 *   POST /po-review/bulk-orders/:id/process                        { facilityCode, uniwareChannel, customerCode } ->
 *                                                                  sale order (EDITOR; 2026-11-12, bulk-process.service)
 *                                                                  + createInUniware: true (2026-12-03) -> the sale order(s)
 *                                                                  also queued for Create in Uniware at once (409
 *                                                                  UNIWARE_CREATE_OFF before anything is made when OFF)
 *   POST /po-review/bulk-orders/:id/payment                        { action: verify | refuse | not_needed, note? } (PO review
 *                                                                  VIEWER + special permission "Bulk Orders: verify payments":
 *                                                                  admin / developer, or a role it is on for; 2026-11-13)
 *   POST /po-review/bulk-orders/customers/:customerId/hide         "Don't suggest again" on a saved address (EDITOR; 2026-11-13)
 *   POST /po-review/bulk-orders/:id/lines                           { lines?: [{ lineNo, qty }], removeLines?: [lineNo], reason,
 *                                                                  note? } lower qty / remove lines BEFORE the sale order
 *                                                                  (EDITOR; 2026-12-18; no stock / kept for another channel)
 * Mounted BEFORE the PO review routes (routes/index.ts), so "bulk-orders" is never read as an upload id.
 */
const router = Router();
const viewer = [requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.VIEWER)];
const editor = [requireAuth, requirePage(PAGE.PO_REVIEW, ACCESS_LEVEL.EDITOR)];
const upload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: BULK_DOCS.MAX_BYTES } }).single(BULK_DOCS.FIELD_FILE);

router.get(BULK_ORDERS_TEAM.ROUTES.LIST, ...viewer, async (req, res, next) => {
  try {
    const { items, meta } = await teamBulkOrders(req.query);
    res.json({ data: items, meta });
  } catch (err) {
    next(err);
  }
});
// 2026-11-24: the order's SKUs' stock at the mother warehouses (before ONE: '/:id/stock')
router.get(BULK_ORDERS_TEAM.ROUTES.STOCK, ...viewer, async (req, res, next) => {
  try {
    res.json({ data: await bulkOrderStock(String(req.params.id)) });
  } catch (err) {
    next(err);
  }
});
router.get(BULK_ORDERS_TEAM.ROUTES.ONE, ...viewer, async (req, res, next) => {
  try {
    res.json({ data: await teamBulkOrder(String(req.params.id)) });
  } catch (err) {
    next(err);
  }
});
router.post(BULK_ORDERS_TEAM.ROUTES.DOCUMENTS, ...editor, upload, async (req, res, next) => {
  try {
    const file = req.file ? { originalname: req.file.originalname, buffer: req.file.buffer } : undefined;
    res.status(201).json({ data: await teamUploadBulkDocument({ id: req.auth!.user.id, roles: req.auth!.roles }, String(req.params.id), (req.body ?? {}) as Record<string, unknown>, file) });
  } catch (err) {
    next(err);
  }
});
router.get(BULK_ORDERS_TEAM.ROUTES.DOCUMENT, ...viewer, sendDocument((req) => teamOpenBulkDocument(String(req.params.id), String(req.params.docId))));
router.post(BULK_ORDERS_TEAM.ROUTES.PAYMENT, ...viewer, async (req, res, next) => {
  try {
    res.json({ data: await teamSetBulkPayment({ id: req.auth!.user.id, roles: req.auth!.roles }, String(req.params.id), (req.body ?? {}) as Record<string, unknown>) });
  } catch (err) {
    next(err);
  }
});
router.get(BULK_ORDERS_TEAM.ROUTES.PROCESS_OPTIONS, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await bulkProcessOptions(String(req.params.id)) });
  } catch (err) {
    next(err);
  }
});
router.post(BULK_ORDERS_TEAM.ROUTES.PROCESS, ...editor, async (req, res, next) => {
  try {
    const u = req.auth!.user;
    const body = (req.body ?? {}) as Record<string, unknown>;
    // 2026-12-03 (user): "create the sale order from Bulk Orders": straight to Uniware too, no Processed-tab step
    const toUniware = body[BULK_BODY.CREATE_IN_UNIWARE] === true;
    if (toUniware && !env.uniwareCreate.enabled) throw appError(ERROR_CODES.UNIWARE_CREATE_OFF);
    const done = await processBulkOrder({ id: u.id, email: u.email }, String(req.params.id), body);
    if (!toUniware) return void res.json({ data: done });
    const sales = await bulkSaleUploads({ id: done.id, uploadId: null });
    const queue = await queueCreates(sales.map((s) => s.uploadId), { id: u.id, email: u.email });
    res.json({ data: { ...(await teamBulkOrder(String(req.params.id))), uniwareQueue: queue } });
  } catch (err) {
    next(err);
  }
});
// 2026-12-18 (user): lower a qty / remove lines before processing (the proforma + invoice follow the sale order)
router.post(BULK_ORDERS_TEAM.ROUTES.TRIM, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await trimBulkOrder({ id: req.auth!.user.id }, String(req.params.id), (req.body ?? {}) as Record<string, unknown>) });
  } catch (err) {
    next(err);
  }
});
router.post(BULK_ORDERS_TEAM.ROUTES.CUSTOMER_HIDE, ...editor, async (req, res, next) => {
  try {
    res.json({ data: await hideBulkCustomer(req.auth!.user.id, String(req.params.customerId)) });
  } catch (err) {
    next(err);
  }
});

export default router;
