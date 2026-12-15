// FIRST (2026-12-01, A17): async route errors reach the error handler; must patch Express before any router is built.
import './utils/async-routes';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { errorHandler, notFoundHandler } from './middlewares/errorHandler';
import { compress } from './middlewares/compress';
import { requestLog } from './middlewares/request-log';
import { requestTimeout } from './middlewares/request-timeout';
import { activityLog } from './modules/auth/auth.middleware';
import routes from './routes';

const app = express();

// First: request id + log context + one log line per request (CloudWatch, 2026-10-19).
app.use(requestLog);
// A request that never answers gets a 503 after REQUEST_TIMEOUT_MS (2026-12-01, A17 step 3).
app.use(requestTimeout);

app.use(helmet());
// Only the frontend may call the API from a browser, with its session cookie.
// ETag / X-File-Size: the in-transit table viewer keeps files in the browser by ETag (readable cross-origin too)
// Bulk Orders portal (2026-11-11): its origin too (the same as the frontend's when both are on one domain).
const corsOrigins = [...new Set([env.auth.frontendOrigin, new URL(env.auth.bulkPortalUrl).origin])];
app.use(cors({ origin: corsOrigins, credentials: true, exposedHeaders: ['ETag', 'X-File-Size', 'Content-Disposition'] }));
// gzip answers (2026-12-09; never live streams): COMPRESSION_ENABLED=false turns it off
if (env.http.compression) app.use(compress);
app.use(cookieParser());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(activityLog);

app.use(env.apiPrefix, routes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
