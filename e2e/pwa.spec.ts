import { test, expect } from '@playwright/test';

// PWA install plumbing must be reachable without auth (the browser fetches the manifest,
// service worker and icons from any page, including logged-out ones) and must advertise the
// manifest link so the browser can offer "Install" / "Add to Home Screen".

test.describe('pwa install assets', () => {
  test('serves the web app manifest with the install-critical fields', async ({ page }) => {
    const res = await page.request.get('/manifest.webmanifest');
    expect(res.status()).toBe(200);

    const manifest = await res.json();
    expect(manifest.name).toBe('Trener osobisty');
    expect(manifest.start_url).toBe('/today');
    expect(manifest.display).toBe('standalone');

    const sizes = (manifest.icons ?? []).map((i: { sizes: string }) => i.sizes);
    expect(sizes).toContain('192x192');
    expect(sizes).toContain('512x512');
    const purposes = (manifest.icons ?? []).map((i: { purpose?: string }) => i.purpose);
    expect(purposes).toContain('maskable');
  });

  test('serves the service worker as JavaScript', async ({ page }) => {
    const res = await page.request.get('/sw.js');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type'] ?? '').toMatch(/javascript/);
  });

  test('serves the manifest icons', async ({ page }) => {
    for (const src of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-512-maskable.png']) {
      const res = await page.request.get(src);
      expect(res.status(), src).toBe(200);
      expect(res.headers()['content-type'] ?? '', src).toMatch(/image\/png/);
    }
  });

  test('advertises the manifest link on a public page', async ({ context, page }) => {
    await context.clearCookies();
    await page.goto('/');
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
      'href',
      /manifest\.webmanifest/,
    );
  });
});
