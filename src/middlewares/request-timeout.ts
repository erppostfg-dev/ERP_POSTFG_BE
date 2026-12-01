import { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { ERROR_CODES, errorMessage, ERRORS } from '../constants';
import { logEvent } from '../utils/logger';
import { currentRequestId } from './request-log';

/*
 * A request that never answers (2026-12-01, backlog A17 step 3): after REQUEST_TIMEOUT_MS (default 3 min; 0 = off) with
 * nothing sent yet, the person gets the usual JSON error (503 REQUEST_TIMEOUT, "took too long, try again") instead of a
 * browser that waits forever, and the log says which path hung (REQUEST_TIMEOUT). The work itself is not stopped (it
 * may still finish and its answer is then dropped: errorHandler / res guard). Left out: live updates (SSE streams stay
 * open on purpose) and file uploads (multipart: big files on slow links). A response that already started (a file
 * download streaming) is never cut.
 */
const STREAM = 'text/event-stream';

const skipped = (req: Request): boolean =>
  (req.headers.accept ?? '').includes(STREAM) || (req.headers['content-type'] ?? '').startsWith('multipart/');

export const requestTimeout = (req: Request, res: Response, next: NextFunction): void => {
  const ms = env.http.requestTimeoutMs;
  if (!ms || skipped(req)) {
    next();
    return;
  }
  const started = Date.now();
  const timer = setTimeout(() => {
    if (res.headersSent || res.writableEnded) return;
    const path = req.originalUrl.split('?')[0];
    logEvent('REQUEST_TIMEOUT', `${req.method} ${path} gave no answer in ${Math.round(ms / 1000)} s: answered 503`, { method: req.method, path, ms: Date.now() - started });
    res.locals.errorCode = ERROR_CODES.REQUEST_TIMEOUT;
    res.status(ERRORS.REQUEST_TIMEOUT.status).json({
      error: { code: ERROR_CODES.REQUEST_TIMEOUT, message: errorMessage(ERROR_CODES.REQUEST_TIMEOUT), requestId: currentRequestId() ?? req.requestId },
    });
  }, ms);
  timer.unref();
  const clear = () => clearTimeout(timer);
  res.once('finish', clear);
  res.once('close', clear);
  next();
};
