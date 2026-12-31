import { Router } from 'express';
import { ANALYTICS_ROUTES, D2C_REPUNCH_ROUTES, BULK_ORDERS, BULK_ORDERS_TEAM, CHANNEL_PULLS, CLIENT_ERRORS, FEEDBACK, INBOUND_ROUTES, MAIL_LISTS_ROUTES, MANUAL_PO, MANUAL_UPLOAD, NOTICES, OPW_ROUTES, PARTIAL_PICKLISTS, PO_BULK_UPDATE, PO_INTAKE, PO_ISSUES, PO_VERIFY, PRICE_DIFFS } from '../constants';
import poVerifyGate from '../modules/po-verify/po-verify.gate';
import adminRoutes from './admin.routes';
import amazonInboundRoutes from './amazon-inbound.routes';
import channelPullsRoutes from './channel-pulls.routes';
import { D2C_ROUTES } from '../constants/d2c-transfers';
import d2cTransfersRoutes from './d2c-transfers.routes';
import approvalsRoutes from './approvals.routes';
import authRoutes from './auth.routes';
import bulkOrdersRoutes from './bulk-orders.routes';
import poReviewBulkRoutes from './po-review-bulk.routes';
import feedbackRoutes from './feedback.routes';
import noticesRoutes from './notices.routes';
import healthRoutes from './health.routes';
import intransitRoutes from './intransit.routes';
import mailListsRoutes from './mail-lists.routes';
import manualPoRoutes from './manual-po.routes';
import partialPicklistsRoutes from './partial-picklists.routes';
import poBulkUpdateRoutes from './po-bulk-update.routes';
import manualUploadRoutes from './manual-upload.routes';
import mastersRoutes from './masters.routes';
import poIntakeRoutes from './po-intake.routes';
import poIntakeControlRoutes from './po-intake-control.routes';
import poIssuesRoutes from './po-issues.routes';
import priceDifferencesRoutes from './price-differences.routes';
import poOverviewRoutes from './po-overview.routes';
import poReviewRoutes from './po-review.routes';
import poVerifyRoutes from './po-verify.routes';
import clientErrorsRoutes from './client-errors.routes';
import poWorkingRoutes from './po-working.routes';
import analyticsRoutes from './analytics.routes';
import d2cRepunchRoutes from './d2c-repunch.routes';

const router = Router();

router.use('/health', healthRoutes);
router.use('/auth', authRoutes);
router.use('/approvals', approvalsRoutes);
router.use(PO_INTAKE.BASE, poIntakeControlRoutes);
router.use(MAIL_LISTS_ROUTES.BASE, mailListsRoutes);
router.use('/admin', adminRoutes);
router.use(INBOUND_ROUTES.BASE, amazonInboundRoutes);
router.use(CHANNEL_PULLS.BASE, channelPullsRoutes);
router.use('/intransit', intransitRoutes);
router.use('/masters', mastersRoutes);
router.use('/po-intake', poIntakeRoutes);
router.use('/po-overview', poOverviewRoutes);
// D2C internal transfers (2026-11-03): their own page; never on PO Overview.
router.use(D2C_ROUTES.BASE, d2cTransfersRoutes);
// PO issues (a PO review tab, 2026-10-29): before the review routes, so /po-review/issues is not an upload id.
router.use(PO_ISSUES.BASE, poIssuesRoutes);
router.use(PRICE_DIFFS.BASE, priceDifferencesRoutes);
// Bulk Orders for our team (2026-11-11, step 3a): before the review routes, so "bulk-orders" is not an upload id.
router.use(BULK_ORDERS_TEAM.BASE, poReviewBulkRoutes);
// The verification gate runs first and only for the Uniware hand-off calls; the review routes are unchanged.
router.use('/po-review', poVerifyGate);
router.use('/po-review', poReviewRoutes);
router.use(PO_VERIFY.BASE, poVerifyRoutes);
router.use(MANUAL_UPLOAD.BASE, manualUploadRoutes);
router.use(MANUAL_PO.BASE, manualPoRoutes);
router.use(PARTIAL_PICKLISTS.BASE, partialPicklistsRoutes);
router.use(PO_BULK_UPDATE.BASE, poBulkUpdateRoutes);
router.use(FEEDBACK.BASE, feedbackRoutes);
router.use(CLIENT_ERRORS.BASE, clientErrorsRoutes);
router.use(NOTICES.BASE, noticesRoutes);
router.use(OPW_ROUTES.BASE, poWorkingRoutes);
router.use(ANALYTICS_ROUTES.BASE, analyticsRoutes);
router.use(D2C_REPUNCH_ROUTES.BASE, d2cRepunchRoutes);
// Bulk Orders portal (2026-11-11): its own frontend; access = the /bulk-orders pages.
router.use(BULK_ORDERS.BASE, bulkOrdersRoutes);

export default router;
