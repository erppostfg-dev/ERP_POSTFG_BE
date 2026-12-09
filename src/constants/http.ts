/** gzip of API answers (2026-12-09, middlewares/compress.ts). */
export const HTTP_COMPRESSION = {
  /** Answers smaller than this go as they are. */
  THRESHOLD_BYTES: 1024,
  /** zlib level: 6 = the usual balance of size and CPU. */
  LEVEL: 6,
  STREAM_TYPE: 'text/event-stream',
  /** A request with this header gets no compression (checks / debugging). */
  OFF_HEADER: 'x-no-compression',
} as const;
