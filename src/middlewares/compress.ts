import compression from 'compression';
import type { Request, Response } from 'express';
import { HTTP_COMPRESSION } from '../constants/http';

/*
 * gzip of API answers (2026-12-09, user: "don't overwhelm the server / network"). Prod 24 h: 508 MB sent, ~400 MB of it
 * the PO review lists as plain JSON. JSON compresses ~80-90%, for a few ms of CPU. Never compressed:
 *   - live streams (text/event-stream: SSE must reach the screen at once, gzip would hold it in a buffer);
 *   - answers under HTTP_COMPRESSION.THRESHOLD_BYTES (not worth it), or already compressed types (PDF, xlsx, images:
 *     compression's own default filter skips types that do not compress);
 *   - a request asking for none (x-no-compression header, for checks).
 */
const isStream = (req: Request, res: Response): boolean =>
  String(res.getHeader('Content-Type') ?? '').startsWith(HTTP_COMPRESSION.STREAM_TYPE)
  || String(req.headers.accept ?? '').includes(HTTP_COMPRESSION.STREAM_TYPE);

export const compress = compression({
  threshold: HTTP_COMPRESSION.THRESHOLD_BYTES,
  level: HTTP_COMPRESSION.LEVEL,
  filter: (req: Request, res: Response) => {
    if (req.headers[HTTP_COMPRESSION.OFF_HEADER] || isStream(req, res)) return false;
    return compression.filter(req, res);
  },
});
