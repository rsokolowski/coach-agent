import { test, expect } from '@playwright/test';
import { devLogin } from './helpers';

test('landing renders for logged-out visitors at /', async ({ page }) => {
  await page.context().clearCookies();
  await page.goto('/');
  await expect(page).toHaveURL(/\/$/); // no redirect to /login
  await expect(page.getByRole('heading', { name: /Trener, który/ })).toBeVisible();
  // Nav still offers sign-in for returning allowlisted users.
  await expect(page.getByRole('button', { name: /Zaloguj się/ }).first()).toBeVisible();
  // Hero primary CTA points strangers at the access-request form, not the OAuth dead-end.
  const heroCta = page.getByRole('link', { name: /Poproś o dostęp/ });
  await expect(heroCta).toHaveAttribute('href', '#dostep');

  // Real app components render with seed data (not the old hand-drawn HTML).
  await expect(page.getByText('Maks. powtórzenia — podciągnięcia')).toBeVisible(); // real chart card title
  await expect(page.getByText('Podciągnięcia nachwytem').first()).toBeVisible(); // real plan/today content

  // The OG image serves cookieless (link-preview scrapers get the PNG, not a 307 to
  // /login) — this exercises Next's actually-compiled matcher, which the unit test's
  // bare-regex approximation cannot.
  const og = await page.request.get('/opengraph-image.png');
  expect(og.status()).toBe(200);
  expect(og.headers()['content-type']).toContain('image/png');

  // The landing photos actually load (the auth middleware must not gate /landing/* assets).
  for (const src of ['/landing/equipment.jpg', '/landing/form-check.jpg', '/landing/form-check-frame.jpg']) {
    const photo = page.locator(`img[src="${src}"]`);
    await expect(photo).toBeVisible();
    await expect
      .poll(() => photo.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0);
  }

  // The technique-video block ships one player already expanded — a real embed iframe.
  await expect(page.locator('iframe[src*="youtube-nocookie.com/embed/"]')).toBeVisible();

  // The extras section (reminders, rest timer, PWA) renders.
  await expect(page.getByRole('heading', { name: 'Poza samym planem' })).toBeVisible();
});

test('logged-in visitor to / is redirected into the app', async ({ page }) => {
  await devLogin(page, 'landing-redirect');
  await page.goto('/');
  // Fresh user has no active goal → /chat.
  await expect(page).toHaveURL(/\/chat/);
});
