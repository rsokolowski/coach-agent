import { test, expect } from '@playwright/test';
import { devLogin, devLoginAs } from './helpers';

// The admin gate (src/app/admin/layout.tsx) calls notFound() unless isAdmin(email).
// isAdmin matches config auth.adminEmails (exact). The e2e config (config/app.e2e.yaml)
// lists this exact address; keep them in sync. Intentionally a FIXED email (not the suite's
// unique-per-test devLogin scheme): it must literally equal an adminEmails entry to pass
// isAdmin(). Keep it single-use — a second test reusing it (or Playwright retries) would
// reuse this user's accumulated state.
const ADMIN_EMAIL = 'pw-admin@example.test';

test('non-admin user gets a 404 from the usage panel', async ({ page }) => {
  await devLogin(page, 'usage-noadmin');
  const res = await page.goto('/admin/usage');
  expect(res?.status()).toBe(404);
});

test('admin user sees the usage panel', async ({ page }) => {
  // Exact admin email so isAdmin() passes; dev-login accepts terms on first login.
  await devLoginAs(page, ADMIN_EMAIL);
  await page.goto('/admin/usage');

  // The title heading proves the page rendered the table (not the notFound() gate and
  // not the empty state — both omit it). It's independent of getAdminUsage's LIMIT-50 /
  // NULLS-LAST ordering, so it can't flake if the shared DB ever grows past 50 users
  // (a fresh admin has NULL last_active and would otherwise sort/truncate last).
  await expect(page.getByRole('heading', { name: 'Zużycie i koszty' })).toBeVisible();
});
