import { describe, it, expect, afterEach } from 'vitest';
import { isAdmin } from '@/server/admin';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../helpers/config';

afterEach(() => {
  __setConfigForTests(null);
});

function withAdmins(adminEmails: string[]): void {
  __setConfigForTests(testConfig({ auth: { adminEmails } }));
}

describe('isAdmin', () => {
  it('returns false when the admin list is empty', () => {
    withAdmins([]);
    expect(isAdmin('a@x.com')).toBe(false);
  });

  it('matches a single configured email', () => {
    withAdmins(['admin@x.com']);
    expect(isAdmin('admin@x.com')).toBe(true);
    expect(isAdmin('other@x.com')).toBe(false);
  });

  it('matches case-insensitively and trims whitespace on both sides', () => {
    withAdmins(['  Admin@X.com ', ' second@x.com ']);
    expect(isAdmin('ADMIN@x.COM')).toBe(true);
    expect(isAdmin('  second@x.com  ')).toBe(true);
  });

  it('denies null/undefined/empty input', () => {
    withAdmins(['admin@x.com']);
    expect(isAdmin(null)).toBe(false);
    expect(isAdmin(undefined)).toBe(false);
    expect(isAdmin('')).toBe(false);
  });
});
