/*
 * Invoice PDF onto the inward PO (2026-12-09, plan R2 v2 s.5 "D0"): READ-ONLY probe of where Uniware gives a package's
 * invoice PDF, and of the PO document capability. Nothing is created, changed, uploaded or cancelled.
 *
 *   npx ts-node --transpile-only src/scripts/uniware-invoice-pdf-probe.ts --out <dir outside the repo> \
 *       --package <shipping package code> --facility <sender facility> [--invoice <invoice code>] [--po <inward PO code>]
 *
 *   (a) REST candidates by package / invoice code (the REST login of .env): each answer's status, top-level keys and
 *       whether it holds a PDF (base64 or link) - the PDF bytes, when found, are saved to --out as <name>.pdf.
 *   (b) with --po and UNIWARE_WEB_COOKIE in the environment (a Cookie header copied from a signed-in browser; NEVER on
 *       the command line, never printed): mint PO-<code> and list its documents (read).
 * Prints status, content type, size and key names only: never a token, checksum, cookie or file content.
 * Afterwards: tell the developer which candidate gave the PDF; it goes into D2C_INVOICE_DOCS.PDF_CALL.
 */
import fs from 'fs';
import path from 'path';
import { env } from '../config/env';
import { uniwareCatalog } from '../modules/intransit/sources/uniware';
import { D2C_INVOICE_DOCS } from '../constants';
import { listDocuments, mintWithCookie, tenantUrl } from '../modules/d2c-transfers/uniware-docs/document';
import { findPdf } from '../modules/d2c-transfers/uniware-docs/invoice-pdf';

const arg = (k: string): string | undefined => {
  const i = process.argv.indexOf(k);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

type Candidate = { name: string; path: string; body: Record<string, unknown> };

const candidates = (pkg: string, invoice: string | undefined): Candidate[] => [
  { name: 'invoice-details-pkg', path: '/services/rest/v1/invoice/details/get', body: { shippingPackageCode: pkg } },
  ...(invoice ? [{ name: 'invoice-details-code', path: '/services/rest/v1/invoice/details/get', body: { invoiceCode: invoice } }] : []),
  { name: 'pkg-invoice-label', path: '/services/rest/v1/oms/shippingPackage/getInvoiceLabel', body: { shippingPackageCode: pkg } },
  { name: 'pkg-invoice-label-list', path: '/services/rest/v1/oms/shippingPackage/getInvoiceLabel', body: { shippingPackageCodes: [pkg] } },
  { name: 'invoice-show', path: '/services/rest/v1/oms/invoice/show', body: { shippingPackageCodes: [pkg] } },
  { name: 'pkg-details', path: '/services/rest/v1/oms/shippingPackage/getShippingPackageDetails', body: { shippingPackageCode: pkg } },
];

const keysOf = (v: unknown): string[] => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).slice(0, 30) : []);

const main = async (): Promise<void> => {
  const out = arg('--out');
  const pkg = arg('--package');
  const facility = arg('--facility');
  if (!out || !pkg || !facility) throw new Error('--out <dir>, --package <code> and --facility <sender facility> are required');
  if (path.resolve(out).startsWith(path.resolve(__dirname, '..', '..'))) throw new Error('--out must be outside the repo');
  fs.mkdirSync(out, { recursive: true });
  const api = uniwareCatalog(env.intransit.uniware);
  console.log('(a) REST candidates');
  for (const c of candidates(pkg, arg('--invoice'))) {
    try {
      const body = await api.post<Record<string, unknown>>(c.path, c.body, facility);
      const found = findPdf(body);
      let pdf = 'no PDF';
      if (found?.kind === 'bytes') {
        fs.writeFileSync(path.join(out, `${c.name}.pdf`), found.bytes);
        pdf = `PDF ${found.bytes.length} bytes (saved)`;
      } else if (found?.kind === 'link') {
        const res = await fetch(found.url, { signal: AbortSignal.timeout(30_000) });
        const bytes = Buffer.from(await res.arrayBuffer());
        const isPdf = bytes.subarray(0, 4).toString('latin1') === '%PDF';
        if (isPdf) fs.writeFileSync(path.join(out, `${c.name}.pdf`), bytes);
        pdf = `link -> HTTP ${res.status} ${res.headers.get('content-type') ?? '-'} ${bytes.length} bytes${isPdf ? ' PDF (saved)' : ' not a PDF'}`;
      }
      console.log(`OK    ${c.name.padEnd(24)} keys ${JSON.stringify(keysOf(body))} | ${pdf}`);
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).replace(/bearer \S+/gi, 'bearer ***').slice(0, 200);
      console.log(`FAIL  ${c.name.padEnd(24)} ${msg}`);
    }
  }
  const po = arg('--po');
  const cookie = (process.env.UNIWARE_WEB_COOKIE ?? '').trim();
  if (!po) return;
  console.log('(b) PO documents (read only)');
  if (!cookie) {
    console.log('skipped: set UNIWARE_WEB_COOKIE in the environment (not on the command line)');
    return;
  }
  // what came in: length + cookie NAMES only (never a value)
  // a part without "name=" is a bare value: never printed; a name is printed only when it looks like a cookie name
  const parts = cookie.split(';').map((p) => p.trim()).filter(Boolean);
  const names = parts.map((p) => (p.includes('=') ? p.slice(0, p.indexOf('=')).trim() : '')).map((n) => (/^[A-Za-z0-9_.-]{1,40}$/.test(n) ? n : '<unnamed value>'));
  console.log(`INFO  cookie: ${cookie.length} characters, ${names.length} part(s): ${names.join(', ')}${names.includes('JSESSIONID') ? '' : ' (no JSESSIONID: not the whole Cookie header)'}`);
  if (!names.includes('JSESSIONID')) {
    console.log('FAIL  documents: copy the whole Cookie request header (it looks like "JSESSIONID=...; other=...")');
    return;
  }
  // the raw mint answer: status, type, redirect target (host + path only), error messages - no token / checksum
  try {
    const res = await fetch(`${tenantUrl()}${D2C_INVOICE_DOCS.PATH.AUTH}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie },
      body: JSON.stringify({ identifier: `PO-${po}` }), redirect: 'manual', signal: AbortSignal.timeout(30_000),
    });
    const loc = res.headers.get('location');
    const text = await res.text();
    let detail = `${text.length} chars, starts ${JSON.stringify(text.slice(0, 15))}`;
    try {
      const j = JSON.parse(text) as { successful?: boolean; errors?: { message?: string }[] };
      detail = `successful=${String(j.successful)} errors=${JSON.stringify((j.errors ?? []).map((e) => e.message))}`;
    } catch { /* not JSON: the start is shown */ }
    console.log(`INFO  mint answer: HTTP ${res.status} ${res.headers.get('content-type') ?? '-'}${loc ? ` -> ${(() => { try { const u = new URL(loc, tenantUrl()); return u.host + u.pathname; } catch { return 'redirect'; } })()}` : ''} | ${detail}`);
  } catch (e) {
    console.log(`INFO  mint answer: no answer (${e instanceof Error ? e.message : String(e)})`);
  }
  try {
    const cap = await mintWithCookie(cookie, `PO-${po}`);
    console.log(`OK    mint PO-${po}: document host ${new URL(cap.docsHost).host}`);
    const docs = await listDocuments(cap);
    console.log(`OK    list: ${docs.length} document(s) ${JSON.stringify(docs.map((d) => d.fileName))}`);
  } catch (e) {
    console.log(`FAIL  documents: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
  }
};

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
