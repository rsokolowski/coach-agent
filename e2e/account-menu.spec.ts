import { test, expect } from '@playwright/test';
import { devLogin } from './helpers';

const openMenu = (page: import('@playwright/test').Page) =>
  page.getByRole('button', { name: 'Menu konta' }).click();

test('account menu: send feedback submits text with a screenshot', async ({ page }) => {
  await devLogin(page, 'menu-feedback');
  await page.goto('/today');

  await openMenu(page);
  await page.getByRole('menuitem', { name: 'Wyślij opinię' }).click();

  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('Opisz problem lub pomysł...').fill('Testowa uwaga z e2e');

  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/feedback') && r.request().method() === 'POST'),
    dialog.getByRole('button', { name: 'Wyślij' }).click(),
  ]);
  expect(resp.status()).toBe(201);

  // Real-browser capture ran; the dialog is gone and the thanks toast shows.
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByText('Dziękujemy za opinię!')).toBeVisible();
});

test('account menu: "O mnie" shows the coach-notes panel', async ({ page }) => {
  await devLogin(page, 'menu-about');
  await page.goto('/today');

  await openMenu(page);
  await page.getByRole('menuitem', { name: 'O mnie' }).click();

  const dialog = page.getByRole('dialog', { name: 'O mnie' });
  await expect(dialog).toBeVisible();
  // A fresh user has no profile notes yet — the empty state renders.
  await expect(dialog.getByText('Trener nie zapisał jeszcze notatek o Tobie.', { exact: false })).toBeVisible();
});

test('account menu: logout returns to the landing page', async ({ page }) => {
  await devLogin(page, 'menu-logout');
  await page.goto('/today');

  await openMenu(page);
  await page.getByRole('menuitem', { name: 'Wyloguj się' }).click();

  await expect(page).toHaveURL(new URL('/', page.url()).href);
  await expect(page.getByText('Trener osobisty · prowadzi Cię do celu')).toBeVisible();
});
