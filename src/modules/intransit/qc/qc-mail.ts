import { env } from '../../../config/env';
import { ERROR_CODES, INTRANSIT_RUN_STATUS, QC_FLOW } from '../../../constants';
import { appError } from '../../../utils/AppError';
import { getRun } from '../runs.service';
import { CELL, esc, HEADER_BG, inr, P_STYLE, type WhSummaryMail } from '../wh-summary-mail';
import type { QcInputUsed } from './pipeline';
import { flowUnits, totalIntransit, type QcChannelRow } from './summary';

/*
 * The B2B report's mail (user, 2026-12-10): the channel table of a B2B build (stock on hand, in transit per status,
 * open PO, total, GMV, COGS) and a link to the B2B page; no attachments. Sent from the B2B page's Send mail button to
 * the "B2B daily report" list (POST /intransit/runs/:id/mail/send on a B2B build), never on its own.
 */

/** The flow's order (2026-12-11), as the workbook's Summary. */
const FLOW = QC_FLOW.filter((s) => s !== 'Manual Check');
const HEAD = ['Channel', ...FLOW, 'Total In-transit', 'Manual Check', 'SOH', 'Total Units', 'GMV', 'COGS (With Tax)'];

const values = (r: QcChannelRow): number[] => {
  const f = flowUnits(r);
  return [...FLOW.map((s) => f[s]), totalIntransit(f), f['Manual Check'], r.sohUnits, r.units, r.gmv, r.cogs];
};

/** The B2B page (the report opens on its newest build). */
export const qcPageLink = (): string => `${env.auth.redirectUrl.replace(/\/+$/, '')}/planning/intransit-stock?report=b2b`;

/** The files of a build that were not that day's own fresh copy (an earlier copy, or none): a line in the mail. */
export const notFreshFiles = (used: readonly QcInputUsed[] | undefined): string[] =>
  (used ?? []).filter((u) => u.from === 'earlier' || u.from === 'missing').map((u) => (u.from === 'missing' ? `${u.name} (none)` : `${u.name} (copy of ${u.day ?? 'an earlier day'})`));

export const qcSummaryMail = (rows: QcChannelRow[], asOf: string, runId: string, link: string, oldFiles: string[] = []): WhSummaryMail => {
  const total = rows.reduce((t, r) => values(r).map((v, i) => t[i] + v), new Array<number>(HEAD.length - 1).fill(0));
  const th = HEAD.map((h) => `<th style="${CELL}background:${HEADER_BG};text-align:left;font-weight:normal;">${esc(h)}</th>`).join('');
  const tr = (label: string, v: number[], extra = '') => `<tr><td style="${CELL}${extra}text-align:left;">${esc(label)}</td>${
    v.map((n) => `<td style="${CELL}${extra}text-align:right;">${inr(n)}</td>`).join('')}</tr>`;
  const body = rows.map((r) => tr(r.channel, values(r))).join('') + tr('Total', total, `background:${HEADER_BG};font-weight:bold;`);
  const html = `<!doctype html><html><body style="margin:0;padding:16px;">`
    + `<p style="${P_STYLE}">B2B / quick-commerce stock as of ${esc(asOf)} (unallocated + in transit + stock on hand; report #${esc(runId)}):</p>`
    + `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;"><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`
    + `<p style="${P_STYLE}">Unallocated (Uniware): what Uniware still has to allocate or cannot fulfil on POs in Working or Working Hold; Manual Check counts every unit of its POs. Total In-transit = Working + RTS + Dispatched. Total Units, GMV and COGS count every column.</p>`
    + (oldFiles.length ? `<p style="${P_STYLE}color:#9c5700;">Not the day's fresh copy: ${esc(oldFiles.join(', '))}.</p>` : '')
    + `<p style="${P_STYLE}">See the details on the B2B page: <a href="${esc(link)}">open the B2B report</a> (sign in to POST FG).</p>`
    + `</body></html>`;
  const w = Math.max(...rows.map((r) => r.channel.length), 5);
  const line = (label: string, v: number[]) => `${label.padEnd(w)}  ${v.map((n, i) => inr(n).padStart(Math.max(HEAD[i + 1].length, 10))).join('  ')}`;
  const text = [
    `B2B / quick-commerce stock as of ${asOf} (unallocated + in transit + stock on hand; report #${runId})`,
    '',
    `${'Channel'.padEnd(w)}  ${HEAD.slice(1).map((h) => h.padStart(Math.max(h.length, 10))).join('  ')}`,
    ...rows.map((r) => line(r.channel, values(r))),
    line('Total', total),
    '',
    'Unallocated (Uniware): what Uniware still has to allocate or cannot fulfil on POs in Working or Working Hold; Manual Check counts every unit of its POs. Total In-transit = Working + RTS + Dispatched. Total Units, GMV and COGS count every column.',
    ...(oldFiles.length ? [`Not the day's fresh copy: ${oldFiles.join(', ')}.`] : []),
    `See the details on the B2B page: ${link} (sign in to POST FG).`,
  ].join('\n');
  return { subject: `B2B stock - ${asOf}`, html, text };
};

/** The mail of B2B build `id` (409 when it has not succeeded; 404 when it was built before the per-status table). */
export const qcRunMail = async (id: string): Promise<WhSummaryMail> => {
  const run = await getRun(id);
  if (run.status !== INTRANSIT_RUN_STATUS.SUCCEEDED) throw appError(ERROR_CODES.INTRANSIT_RUN_NOT_DONE, id, run.status);
  const { channels: rows, inputsUsed } = (run.result ?? {}) as { channels?: QcChannelRow[]; inputsUsed?: QcInputUsed[] };
  if (!rows?.length || !rows.every((r) => r.statusUnits)) throw appError(ERROR_CODES.INTRANSIT_FILE_NOT_FOUND, `B2B table of run ${id} (built before the Open PO change: build again)`);
  return qcSummaryMail(rows, run.asOf ?? '', id, qcPageLink(), notFreshFiles(inputsUsed));
};
