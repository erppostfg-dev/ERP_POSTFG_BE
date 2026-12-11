import { D2C_INVOICE_DOCS } from '../../../constants';
import { UniwarePoster } from '../uniware-transfers';

/*
 * The invoice PDF of a package (plan R2 v2 s.5): read with the Uniware REST call set in D2C_INVOICE_DOCS.PDF_CALL once
 * the read-only probe (scripts/uniware-invoice-pdf-probe.ts) has shown which call answers it. The answer's PDF is
 * either a base64 field ("JVBERi" = "%PDF") or a link to the file; findPdf looks for both.
 */

const PDF_MAGIC = '%PDF';
const B64_MAGIC = 'JVBERi';

export type PdfFound = { kind: 'bytes'; bytes: Buffer } | { kind: 'link'; url: string } | null;

/** The PDF inside a JSON answer: the first base64 PDF string, else the first https link named like a PDF / url. Pure. */
export const findPdf = (answer: unknown): PdfFound => {
  const links: string[] = [];
  const walk = (v: unknown, key: string, depth: number): Buffer | null => {
    if (depth > 6 || v === null || v === undefined) return null;
    if (typeof v === 'string') {
      const t = v.trim();
      const b64 = t.startsWith('data:application/pdf;base64,') ? t.slice(28) : t;
      if (b64.startsWith(B64_MAGIC)) {
        const bytes = Buffer.from(b64, 'base64');
        if (bytes.subarray(0, 4).toString('latin1') === PDF_MAGIC) return bytes;
      }
      if (/^https:\/\//i.test(t) && (/\.pdf(\?|$)/i.test(t) || /pdf|url|link|download/i.test(key))) links.push(t);
      return null;
    }
    if (Array.isArray(v)) {
      for (const x of v) {
        const r = walk(x, key, depth + 1);
        if (r) return r;
      }
      return null;
    }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        const r = walk(x, k, depth + 1);
        if (r) return r;
      }
    }
    return null;
  };
  const bytes = walk(answer, '', 0);
  if (bytes) return { kind: 'bytes', bytes };
  return links.length ? { kind: 'link', url: links[0] } : null;
};

/** Is the PDF source confirmed (PDF_CALL set after the probe)? */
export const pdfSourceReady = (): boolean => D2C_INVOICE_DOCS.PDF_CALL !== null;

/** The invoice PDF of a package at the sender facility; throws with the reason when there is none. */
export const fetchInvoicePdf = async (
  api: UniwarePoster, f: { shippingPackageCode: string; invoiceCode: string | null; facility: string },
): Promise<Buffer> => {
  const call = D2C_INVOICE_DOCS.PDF_CALL;
  if (!call) throw new Error('the invoice PDF call is not confirmed yet (run the probe)');
  const answer = await api.post<Record<string, unknown>>(call.path, call.body(f), f.facility);
  const found = findPdf(answer);
  if (!found) throw new Error(`no PDF in Uniware's answer for package ${f.shippingPackageCode}`);
  let bytes: Buffer;
  if (found.kind === 'bytes') bytes = found.bytes;
  else {
    const res = await fetch(found.url, { signal: AbortSignal.timeout(D2C_INVOICE_DOCS.TIMEOUT_MS) });
    if (!res.ok) throw new Error(`invoice PDF link of ${f.shippingPackageCode}: HTTP ${res.status}`);
    bytes = Buffer.from(await res.arrayBuffer());
  }
  if (bytes.subarray(0, 4).toString('latin1') !== PDF_MAGIC) throw new Error(`the invoice file of ${f.shippingPackageCode} is not a PDF`);
  if (bytes.length > D2C_INVOICE_DOCS.MAX_BYTES) throw new Error(`the invoice PDF of ${f.shippingPackageCode} is ${bytes.length} bytes, more than Uniware takes (${D2C_INVOICE_DOCS.MAX_BYTES})`);
  return bytes;
};
