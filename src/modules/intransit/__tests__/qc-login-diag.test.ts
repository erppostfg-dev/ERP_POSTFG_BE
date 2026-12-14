import { describe, expect, it } from 'vitest';
import { maskText } from '../qc/portals/login-diag';

describe('Nykaa login diag (temporary)', () => {
  it('never logs an e-mail address or a code', () => {
    expect(maskText('{"email":"someone@example.com","otp":"123456","msg":"Too many  requests"}')).toBe('{"email":"<email>","otp":"<n>","msg":"Too many requests"}');
  });
});

describe('Nykaa login test page (temporary)', () => {
  it('escapes what it shows and refreshes while running', async () => {
    const { probePage } = await import('../qc/portals/nykaa-probe');
    const html = probePage({ startedAt: 't0', finishedAt: null, outcome: 'running', lines: ['<b>x</b>'], shot: null }, null);
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).toContain('http-equiv="refresh"');
    expect(probePage(null, 'Not started: why')).toContain('No test yet');
  });
});
