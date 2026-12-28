import { FAILURE_ALERTS, FAILURE_JOBS, GENERIC_PROBLEM, IST_OFFSET_MS, MONTHS, NOTICES, type FailureJobDef, type FailureJobKey } from '../../constants';

/* The words of a failure alert (2026-12-28): the bell's short text and the email, both from the same facts. Pure. */

export type FailureEvent = 'failing' | 'still' | 'recovered';

export interface FailureFacts {
  failures: number;
  /** The first failure of this row of failures. */
  since: string | null;
  lastOkAt: string | null;
  error: string | null;
}

export interface FailureMessage { subject: string; bell: string; text: string; html: string }

export const jobOf = (key: FailureJobKey): FailureJobDef => FAILURE_JOBS.find((j) => j.key === key) as FailureJobDef;

/** "23 Dec, 3:56 AM" (IST). */
export const istTime = (iso: string): string => {
  const d = new Date(Date.parse(iso) + IST_OFFSET_MS);
  const h = d.getUTCHours();
  const month = MONTHS[d.getUTCMonth()].slice(0, 3);
  return `${d.getUTCDate()} ${month.charAt(0).toUpperCase()}${month.slice(1).toLowerCase()}, ${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const problemOf = (job: FailureJobDef, error: string | null): string =>
  job.problems.find((p) => p.match.test(error ?? ''))?.text ?? GENERIC_PROBLEM;

export const failureMessage = (job: FailureJobDef, event: FailureEvent, f: FailureFacts, opts: { url: string | null; prefix: string }): FailureMessage => {
  const since = f.since ? istTime(f.since) : 'not known';
  const lines: [string, string][] = event === 'recovered'
    ? [['Status', `${job.name} is working again.`], ['Was failing since', since], ['Now', 'Nothing to do. Check anything you uploaded by hand meanwhile, so it is not made twice.']]
    : [
      ['Problem', problemOf(job, f.error)],
      ['Since', `${since} (${f.failures} failure${f.failures === 1 ? '' : 's'} in a row). Last worked: ${f.lastOkAt ? istTime(f.lastOkAt) : 'not known'}.`],
      ['Impact', job.impact],
      ['Do now', job.action],
      ['Technical error', f.error ?? 'none given'],
    ];
  const title = `${job.name} is ${event === 'recovered' ? 'working again' : event === 'still' ? 'still failing' : 'failing'}`;
  const bell = event === 'recovered'
    ? `${title} (was failing since ${since}).`
    : `${title} since ${since}. ${problemOf(job, f.error).replace(GENERIC_PROBLEM, 'It stopped with an error.')} ${job.impact} ${job.action}`;
  return {
    subject: `${opts.prefix}POST FG alert: ${title}`,
    bell: `${opts.prefix}${bell}`.slice(0, NOTICES.TEXT_MAX),
    text: [...lines.map(([k, v]) => `${k}: ${v}`), ...(opts.url ? ['', opts.url] : [])].join('\n'),
    html: `${lines.map(([k, v]) => `<p><b>${k}:</b> ${esc(v)}</p>`).join('')}${opts.url ? `<p><a href="${opts.url}">${opts.url}</a></p>` : ''}`,
  };
};

/** The email's test content (Users & Roles > Email > Send test). */
export const failureExample = (): FailureMessage => failureMessage(jobOf('flipkart-robot'), 'failing', {
  failures: 2, since: '2026-12-22T22:26:00.000Z', lastOkAt: '2026-12-22T20:25:00.000Z',
  error: "locator.fill: Timeout 60000ms exceeded, waiting for getByRole('textbox', { name: /Username or phone number/ })",
}, { url: null, prefix: '' });

export const alertPrefix = (isProd: boolean): string => (isProd ? '' : FAILURE_ALERTS.TEST_PREFIX);
