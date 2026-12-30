import { cancelMfgRequest, createMfgRequest, listMfgRequests } from '../modules/po-working/opw-mfg-requests';
import { listTransfersWithState, requestTransferDrafts, transfersDirect } from '../modules/po-working/opw-transfer-requests';
import { createPicklist, picklistOverview, previewPicklist, savePicklistSettings } from '../modules/po-working/opw-picklist';
import { planningSettings, replyMfgRequest, savePlanningSettings, sendPlanningNow } from '../modules/po-working/opw-planning';
import { NextFunction, Request, Response, Router } from 'express';
import { ACCESS_LEVEL, CAPABILITY, ERROR_CODES, OPW_ENGINE, OPW_MASTER, OPW_NO_RERUN_SETTINGS, OPW_PLANNER_MASTERS, OPW_ROUTES, OPW_TRANSFERS, PAGE } from '../constants';
import { USER_ADMIN_ROLES } from '../constants/users';
import { accessFrom, allows, hasCapability, loadAccess } from '../modules/auth/access.service';
import { requireAuth, requireAnyPage, requirePage } from '../modules/auth/auth.middleware';
import {
  addRow, bulkApply, bulkCheck, editRow, formOptions, listMaster, rowHistory, setRowActive,
} from '../modules/po-working/opw-masters.service';
import { getOpwSettings, saveOpwSettings, settingsHistory } from '../modules/po-working/opw-settings.service';
import { listCompletePos } from '../modules/po-working/opw-complete-pos';
import { enginePo, engineStatus, listOpenPosWithEngine, requestEngineRun, runEngineNow } from '../modules/po-working/opw-engine.service';
import { capacityGrid, capacityPos } from '../modules/po-working/opw-capacity';
import { packagesOfPo } from '../modules/po-working/opw-packages';
import { acceptRecommended, finalAccuracy, finalActionLog, takeFinalAction } from '../modules/po-working/opw-final-actions';
import { groupAction } from '../modules/po-working/opw-group-actions';
import { saveDateEdit } from '../modules/po-working/opw-date-edits';
import { escalatePo } from '../modules/po-working/opw-escalations';
import { decideOneSku, decideSkus, skuDecisionOf } from '../modules/po-working/opw-sku-decision';
import { listPartialLines } from '../modules/po-working/opw-partial-lines';
import { listSkuShort, skuShortPos } from '../modules/po-working/opw-sku-short';
import { listStock, refreshStock, stockStatus } from '../modules/po-working/opw-stock';
import { appError } from '../utils/AppError';

/*
 * Open PO Working (2026-12-02, step 1 = masters + settings; modules/po-working). Under /po-working:
 *   GET   /settings                       viewer of /operations/po-working -> { settings, labels, ranges }
 *   PUT   /settings                       editor: { changes: { key: value }, remark? } -> { settings, changed }
 *   GET   /settings/history               viewer -> OpwHistoryItem[]
 *   GET   /options                        viewer -> dropdowns (PO types, rate cities, channels, facilities, groups) + location coverage + cities with no rate city
 *   GET   /masters/:type                  viewer -> rows; :type = channel-rules | warehouses | rate-cities | lanes | pincodes | cities | sku-packs
 *   POST  /masters/:type                  editor: { <keys>, <fields>, remark? } -> 201 { id }
 *   PATCH /masters/:type/:id              editor: { changes, original?, remark? } -> { changed } (409 MASTER_EDIT_CONFLICT)
 *   POST  /masters/:type/:id/active       editor: { active, remark? } -> { changed }
 *   GET   /masters/:type/:id/history      viewer -> OpwHistoryItem[]
 *   POST  /masters/:type/bulk/check       editor: { rows: [{ <file keys>, <fields> }], remark? } -> { rows, counts } (nothing saved)
 *   POST  /masters/:type/bulk/apply       editor: same -> { rows, counts }; any row problem -> 422 MASTER_BULK_HAS_ERRORS, nothing saved
 *   GET   /stock/status                   viewer -> { current load (data day, files, counts), lastAttempt (when newer and not loaded), freshMonths, shortMonths, checkMinutes }
 *   GET   /stock                          viewer: ?warehouse=&q=&only=leftOut|short&page=&size= -> { load, warehouses, rows (per warehouse x SKU: fresh / aged / short / expired / no expiry, left out by reason, snapshot), total }
 *   POST  /stock/refresh                  editor -> { loadId, dataDay, counts } (404 OPW_STOCK_NO_FILES, 409 OPW_STOCK_BUSY, 422 OPW_STOCK_BAD_FILE)
 *   GET   /open-pos                       viewer -> { today, maxAgeDays, stock, truncated, warehouses, rows, engine } open POs from PO Overview + deadline / critical dispatch (step 3, read only) + each row's engine answer (step 4)
 *   GET   /engine/status                  viewer -> { current run (summary), lastAttempt, recent, stock, stale, keepDays } (step 4)
 *   POST  /engine/run                     editor -> { runId, summary } (409 OPW_ENGINE_BUSY / OPW_ENGINE_NO_STOCK)
 *   GET   /engine/pos/:uid                viewer -> one PO's answer: tag, recommended, lines, timeline, options, missing rules (404 OPW_ENGINE_PO_NOT_FOUND)
 *   GET   /sku-short                      viewer: ?window=all|week|next&warehouse= -> { counts, warehouses, rows per mother warehouse x SKU } (step 5, from the newest engine run)
 *   GET   /sku-short/pos                  viewer: ?warehouse=&sku=&window= -> the POs needing that SKU there, in the engine's order
 *   GET   /partial-lines                  viewer -> the short lines of the newest engine run + inward not used yet + spare stock (Partial POs board, SKU view)
 *   GET   /capacity                       viewer: ?warehouse=all|<mother> -> units to pack per channel group per day vs packing capacity (step 8, newest engine run, read only)
 *   GET   /capacity/pos                   viewer: ?warehouse=&col=<day>|later|no_clarity|allocated&group= -> the POs behind a cell
 *   GET   /packages/pos/:uid              viewer -> { uid, syncAt, state } what the PO Uniware sync stored (sale order, packages, courier, AWB, invoice); step 9, read only
 *   masters virtual-stock / sku-remarks (step 5) use the /masters/:type routes; a virtual stock write runs the engine again
 *   GET   /mfg-requests                   viewer: ?warehouse=&sku=&status=requested|cancelled -> { requests (+ planning answer), putawayDays }
 *   POST  /mfg-requests                   editor: { warehouse, sku, qty, neededBy, poUids, note? } -> 201 { request }; then the planning email / bell
 *   POST  /mfg-requests/:id/cancel        editor -> { request }
 *   POST  /mfg-requests/:id/reply         editor (the planning team): { status: planned, plannedDate, plannedQty, note? } | { status: cannot, note? }
 *   GET   /planning/settings              admin / developer -> { settings, defaults, placeholders, waiting }
 *   PUT   /planning/settings              admin / developer: any of { emails, to, cc, subject, body, mode, times, planningRoles, replyRoles }
 *   POST  /planning/send                  editor -> { sent, units } the requests not emailed yet, in one email now (409 OPW_PLANNING_EMAILS_OFF / _NO_TO)
 *   GET   /picklists                      viewer -> { enabled, settings, destinations, runs } (item 9: picklists in Uniware)
 *   POST  /picklists/preview              viewer: { poUids } -> per PO ready / needs a package / skipped + why (reads Uniware only)
 *   POST  /picklists                      'Open PO Working: picklists in Uniware' + switch OPW_PICKLIST_ENABLED: { poUids } -> { run }
 *   PUT   /picklists/settings             admin / developer: { destination?, maxPos? }
 *   POST  /group-actions                 editor: { action: planning | transfer | copt | partial | hold, runId, uids, date?, remark?, preview? } (POSTFG-64)
 * GET /options, /engine/status, /masters/:type and its history: also a viewer of Masters > PO Working Masters.
 * Editor = admin / developer always (user 2026-12-02), anyone else needs EDITOR on /operations/po-working.
 * Step 10 (2026-12-07): rules = the special permission "Open PO Working: rules & masters" (po-working:rules; admin /
 * developer always): PUT /settings and every /masters/:type write except virtual-stock / sku-remarks (= editor).
 * 400 VALIDATION_FAILED [{ field, code, message }] for any bad value / unknown :type.
 */

const router = Router();

const isAdmin = (req: Request) => !!req.auth?.roles.some((r) => (USER_ADMIN_ROLES as readonly string[]).includes(r));
const requireEditor = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth) return next(appError(ERROR_CODES.UNAUTHENTICATED));
  if (isAdmin(req)) return next();
  loadAccess(req.auth.user.id, req.auth.roles)
    .then((rows) => (allows(accessFrom(rows, PAGE.PO_WORKING), ACCESS_LEVEL.EDITOR)
      ? next()
      : next(appError(ERROR_CODES.MASTER_ADD_NOT_ALLOWED, `admin / developer or an editor of ${PAGE.PO_WORKING}`))))
    .catch(next);
};
const requireRules = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth) return next(appError(ERROR_CODES.UNAUTHENTICATED));
  hasCapability(req.auth.user.id, req.auth.roles, CAPABILITY.OPW_RULES)
    .then((ok) => next(ok ? undefined : appError(ERROR_CODES.OPW_RULES_NOT_ALLOWED)))
    .catch(next);
};
/** A master write: the planners' masters (virtual stock, SKU remarks) = editor; the rest (and an unknown type) = rules. */
const requireMasterEdit = (req: Request, res: Response, next: NextFunction) =>
  (OPW_PLANNER_MASTERS.includes(req.params.type) ? requireEditor : requireRules)(req, res, next);
const viewer = [requireAuth, requirePage(PAGE.PO_WORKING, ACCESS_LEVEL.VIEWER)];
/** Reading the masters: Masters > PO Working Masters (2026-12-28) or Open PO Working itself (its tabs use them). */
const masterViewer = [requireAuth, requireAnyPage([PAGE.PO_WORKING_MASTERS, PAGE.PO_WORKING], ACCESS_LEVEL.VIEWER)];
const editor = [requireAuth, requireEditor];
const rules = [requireAuth, requireRules];
const requireUserAdmin = (req: Request, _res: Response, next: NextFunction) =>
  next(isAdmin(req) ? undefined : appError(ERROR_CODES.NOT_A_USER_ADMIN, USER_ADMIN_ROLES.join(' / ')));
const userAdmin = [requireAuth, requireUserAdmin];
const requirePicklist = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth) return next(appError(ERROR_CODES.UNAUTHENTICATED));
  hasCapability(req.auth.user.id, req.auth.roles, CAPABILITY.OPW_PICKLIST)
    .then((ok) => next(ok ? undefined : appError(ERROR_CODES.OPW_PICKLIST_NOT_ALLOWED)))
    .catch(next);
};
const picklist = [requireAuth, requirePicklist];
const masterEdit = [requireAuth, requireMasterEdit];
const actor = (req: Request) => ({ id: req.auth!.user.id, email: req.auth!.user.email });
const transferActor = (req: Request) => ({ ...actor(req), roles: req.auth!.roles });
/** The warehouse team asks for transfers with only View on the page (PM 2026-12-30). */
const asksTransfers = (req: Request) => req.auth!.roles.some((r) => OPW_TRANSFERS.REQUESTER_ROLES.includes(r));
const transferAsker = [...viewer, (req: Request, res: Response, next: NextFunction) => (asksTransfers(req) ? next() : requireEditor(req, res, next))];
const answer = (fn: (req: Request) => Promise<unknown>, status = 200) => (req: Request, res: Response, next: NextFunction) => {
  fn(req).then((data) => res.status(status).json({ data })).catch(next);
};

router.get(OPW_ROUTES.SETTINGS, ...viewer, answer(() => getOpwSettings()));
// a changed setting runs the engine again (step 6: tie order, transfer days, recall cost ... are its rules)
router.put(OPW_ROUTES.SETTINGS, ...rules, answer((req) => saveOpwSettings(req.body, actor(req)).then((r) => {
  if (r.changed.some((k) => !OPW_NO_RERUN_SETTINGS.includes(k))) requestEngineRun(OPW_ENGINE.TRIGGER.SETTINGS);
  return r;
})));
router.get(OPW_ROUTES.SETTINGS_HISTORY, ...viewer, answer(() => settingsHistory()));
router.get(OPW_ROUTES.OPTIONS, ...masterViewer, answer(() => formOptions()));
router.get(OPW_ROUTES.STOCK_STATUS, ...viewer, answer(() => stockStatus()));
router.get(OPW_ROUTES.STOCK, ...viewer, answer((req) => listStock(req.query as Record<string, unknown>)));
router.get(OPW_ROUTES.OPEN_POS, ...viewer, answer(() => listOpenPosWithEngine()));
router.get(OPW_ROUTES.COMPLETE_POS, ...viewer, answer((req) => listCompletePos(req.query.days)));
router.get(OPW_ROUTES.ENGINE_STATUS, ...masterViewer, answer(() => engineStatus()));
router.post(OPW_ROUTES.ENGINE_RUN, ...editor, answer((req) => runEngineNow({ trigger: OPW_ENGINE.TRIGGER.BUTTON, by: { id: req.auth!.user.id } })));
router.get(OPW_ROUTES.ENGINE_PO, ...viewer, answer((req) => enginePo(req.params.uid)));
router.post(OPW_ROUTES.STOCK_REFRESH, ...editor, answer((req) => refreshStock({ id: req.auth!.user.id })));
router.get(OPW_ROUTES.SKU_SHORT, ...viewer, answer((req) => listSkuShort(req.query as Record<string, unknown>)));
router.get(OPW_ROUTES.SKU_SHORT_POS, ...viewer, answer((req) => skuShortPos(req.query as Record<string, unknown>)));
router.get(OPW_ROUTES.PARTIAL_LINES, ...viewer, answer(() => listPartialLines()));
router.get(OPW_ROUTES.TRANSFERS, ...viewer, answer(async (req) => ({ ...(await listTransfersWithState()), mayAsk: asksTransfers(req), direct: transfersDirect(req.auth!.roles) })));
router.post(OPW_ROUTES.TRANSFER_DRAFTS, ...transferAsker, answer((req) => requestTransferDrafts(req.body, transferActor(req)), 201));
router.get(OPW_ROUTES.MFG_REQUESTS, ...viewer, answer((req) => listMfgRequests(req.query as Record<string, unknown>)));
router.post(OPW_ROUTES.MFG_REQUESTS, ...editor, answer((req) => createMfgRequest(req.body, actor(req)), 201));
router.post(OPW_ROUTES.MFG_REQUEST_CANCEL, ...editor, answer((req) => cancelMfgRequest(String(req.params.id), actor(req))));
// 2026-12-17: the planning team's answer + the planning email (settings live in Users & Roles > Settings > Open PO Working)
router.post(OPW_ROUTES.MFG_REQUEST_REPLY, ...editor, answer((req) => replyMfgRequest(String(req.params.id), req.body, actor(req))));
router.get(OPW_ROUTES.PLANNING_SETTINGS, ...userAdmin, answer(() => planningSettings()));
router.put(OPW_ROUTES.PLANNING_SETTINGS, ...userAdmin, answer((req) => savePlanningSettings(req.body, actor(req))));
router.post(OPW_ROUTES.PLANNING_SEND, ...editor, answer((req) => sendPlanningNow(actor(req))));
router.get(OPW_ROUTES.PICKLISTS, ...viewer, answer(() => picklistOverview()));
router.post(OPW_ROUTES.PICKLIST_PREVIEW, ...viewer, answer((req) => previewPicklist(req.body)));
router.post(OPW_ROUTES.PICKLISTS, ...picklist, answer((req) => createPicklist(req.body, actor(req)), 201));
router.put(OPW_ROUTES.PICKLIST_SETTINGS, ...userAdmin, answer((req) => savePicklistSettings(req.body, actor(req))));
// step 7: final actions (a decision record only: never Uniware / PO tables)
router.post(OPW_ROUTES.FINAL_ACTIONS, ...editor, answer((req) => takeFinalAction(req.body, actor(req)), 201));
router.post(OPW_ROUTES.FINAL_ACCEPT, ...editor, answer((req) => acceptRecommended(req.body, actor(req))));
router.post(OPW_ROUTES.GROUP_ACTIONS, ...editor, answer((req) => groupAction(req.body, transferActor(req))));
// 2026-12-30: decide per SKU (one dispatch per PO, never a split; a record only)
router.get(OPW_ROUTES.SKU_DECISION_PO, ...viewer, answer((req) => skuDecisionOf(req.params.uid)));
router.post(OPW_ROUTES.SKU_DECISIONS, ...editor, answer((req) => decideSkus(req.body, actor(req)), 201));
router.post(OPW_ROUTES.SKU_DECISION_SKU, ...editor, answer((req) => decideOneSku(req.body, actor(req))));
router.get(OPW_ROUTES.FINAL_PO, ...viewer, answer((req) => finalActionLog(req.params.uid)));
// board 2026-12-15: escalate a PO (= Priority) / take it back (editors of the page)
router.post(OPW_ROUTES.ESCALATIONS, ...editor, answer((req) => escalatePo(req.body, actor(req))));
// rollout step A: a planner's working / dispatch date (editor; a record only, the engine runs again)
router.post(OPW_ROUTES.DATES, ...editor, answer((req) => saveDateEdit(req.body, actor(req))));
router.get(OPW_ROUTES.FINAL_ACCURACY, ...viewer, answer((req) => finalAccuracy(req.query as Record<string, unknown>)));
// step 8: table capacity (read only)
router.get(OPW_ROUTES.CAPACITY, ...viewer, answer((req) => capacityGrid(req.query as Record<string, unknown>)));
router.get(OPW_ROUTES.CAPACITY_POS, ...viewer, answer((req) => capacityPos(req.query as Record<string, unknown>)));
// step 9: packages from Uniware (read only; made in Uniware by the warehouse)
router.get(OPW_ROUTES.PACKAGES_PO, ...viewer, answer((req) => packagesOfPo(req.params.uid)));

/** A write to a master the engine plans with (virtual stock step 5, rules step 6): the engine runs again, so every tab
 * shows the new plan without a Refresh (one at a time; a save during a run = one more run after it). */
const thenRerun = <T>(req: Request, p: Promise<T>): Promise<T> => p.then((r) => {
  const type = req.params.type;
  if (OPW_ENGINE.RERUN_MASTERS.includes(type)) requestEngineRun(type === OPW_MASTER.VIRTUAL_STOCK ? OPW_ENGINE.TRIGGER.VIRTUAL_STOCK : OPW_ENGINE.TRIGGER.MASTERS);
  return r;
});

router.post(OPW_ROUTES.BULK_CHECK, ...masterEdit, answer((req) => bulkCheck(req.params.type, req.body, actor(req))));
router.post(OPW_ROUTES.BULK_APPLY, ...masterEdit, answer((req) => thenRerun(req, bulkApply(req.params.type, req.body, actor(req)))));
router.get(OPW_ROUTES.LIST, ...masterViewer, answer((req) => listMaster(req.params.type)));
router.post(OPW_ROUTES.ADD, ...masterEdit, answer((req) => thenRerun(req, addRow(req.params.type, req.body, actor(req))), 201));
router.patch(OPW_ROUTES.EDIT, ...masterEdit, answer((req) => thenRerun(req, editRow(req.params.type, req.params.id, req.body, actor(req)))));
router.post(OPW_ROUTES.ACTIVE, ...masterEdit, answer((req) => thenRerun(req, setRowActive(req.params.type, req.params.id, req.body, actor(req)))));
router.get(OPW_ROUTES.HISTORY, ...masterViewer, answer((req) => rowHistory(req.params.type, req.params.id)));

export default router;
