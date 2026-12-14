import { describe, expect, it } from 'vitest';
import { maskText } from '../qc/portals/login-diag';

describe('Nykaa login diag (temporary)', () => {
  it('never logs an e-mail address or a code', () => {
    expect(maskText('{"email":"someone@example.com","otp":"123456","msg":"Too many  requests"}')).toBe('{"email":"<email>","otp":"<n>","msg":"Too many requests"}');
  });
});
