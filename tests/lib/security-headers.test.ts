import { describe, it, expect } from 'vitest';
import { securityHeaders } from '@/lib/security-headers';

describe('securityHeaders', () => {
  const byKey = Object.fromEntries(securityHeaders.map((h) => [h.key, h.value]));

  it('denies framing to block clickjacking of authenticated actions', () => {
    expect(byKey['X-Frame-Options']).toBe('DENY');
    expect(byKey['Content-Security-Policy']).toContain("frame-ancestors 'none'");
  });

  it('sets nosniff and a referrer policy', () => {
    expect(byKey['X-Content-Type-Options']).toBe('nosniff');
    expect(byKey['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
  });

  it('locks base-uri and object-src in the CSP', () => {
    expect(byKey['Content-Security-Policy']).toContain("object-src 'none'");
    expect(byKey['Content-Security-Policy']).toContain("base-uri 'self'");
  });
});
