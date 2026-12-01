/*
 * Every async route / middleware error reaches the error handler (2026-12-01, backlog A17 step 2). Express 4 only
 * catches errors THROWN synchronously by a handler; a handler that returns a rejected promise (an async handler without
 * its own try / catch) left the request hanging and, before PROCESS_SAFETY, restarted the whole server. This patches
 * Express's Layer once, at the start (imported FIRST in app.ts, before any router is built): when a handler returns a
 * promise, its rejection goes to next(err) -> errorHandler (the usual JSON error + requestId + log line). Handlers
 * that already catch and call next(err) are unchanged (their promise resolves). Same idea as the express-async-errors
 * package, in our own code (no new package).
 */
// Express 4 has no types for its internal Layer; the shape used here is stable across 4.x.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Layer = require('express/lib/router/layer') as { prototype: LayerProto };

type Next = (err?: unknown) => void;
interface LayerProto {
  handle: (req: unknown, res: unknown, next: Next) => unknown;
  handle_request: (this: LayerProto, req: unknown, res: unknown, next: Next) => void;
  __asyncSafe?: boolean;
}

const isPromise = (v: unknown): v is Promise<unknown> => !!v && typeof (v as { then?: unknown }).then === 'function';

if (!Layer.prototype.__asyncSafe) {
  Layer.prototype.__asyncSafe = true;
  Layer.prototype.handle_request = function handleRequest(this: LayerProto, req, res, next) {
    const fn = this.handle;
    // an error-handling middleware (4 arguments) is not a request handler: Express skips it here, as before
    if (fn.length > 3) {
      next();
      return;
    }
    try {
      const out = fn(req, res, next);
      if (isPromise(out)) out.then(undefined, (err: unknown) => next(err ?? new Error('a route handler failed without a reason')));
    } catch (err) {
      next(err);
    }
  };
}

export {};
