import { test, expect } from '@playwright/test';

// The legal disclosures (/privacy, /sub-processors) must be reachable LOGGED OUT — a
// visitor mid-consent on /terms needs to read them, so they sit outside the auth/terms
// gate (middleware isPublicPath). These tests deliberately do NOT log in.
// Task 4 appends the /sub-processors render test to this same file.

test.describe('legal disclosures', () => {
  test('/privacy renders logged-out and links to /sub-processors', async ({ page, context }) => {
    await context.clearCookies();

    await page.goto('/privacy');

    // Not bounced to /login — the page itself renders.
    await expect(page).toHaveURL(/\/privacy$/);
    await expect(page.getByRole('heading', { name: 'Polityka prywatności' })).toBeVisible();

    // Discloses the detailed sub-processor list via a link.
    await expect(page.locator('a[href="/sub-processors"]').first()).toBeVisible();
  });

  test('/sub-processors renders logged-out and links back to /privacy', async ({ page, context }) => {
    await context.clearCookies();

    await page.goto('/sub-processors');

    // Not bounced to /login — the page itself renders.
    await expect(page).toHaveURL(/\/sub-processors$/);
    await expect(page.getByRole('heading', { name: 'Podmioty przetwarzające', level: 1 })).toBeVisible();

    // Back-link to the privacy policy.
    await expect(page.locator('a[href="/privacy"]').first()).toBeVisible();
  });
});
