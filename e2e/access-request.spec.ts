import { test, expect } from '@playwright/test';

test('public access-request form submits and shows confirmation', async ({ page }) => {
  await page.context().clearCookies();
  await page.goto('/');

  // The closing section is the access-request form.
  const section = page.locator('#dostep');
  await expect(section.getByRole('heading', { name: 'Poproś o dostęp' })).toBeVisible();

  const email = `pw-access-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;
  await section.getByLabel('E-mail (konto Google)').fill(email);
  await section.getByLabel('Imię (opcjonalnie)').fill('Tester');
  await section.getByLabel('Skąd o nas wiesz?').fill('Z e2e testu');

  await section.getByRole('button', { name: 'Wyślij prośbę' }).click();

  // The form is replaced by the inline confirmation copy.
  await expect(page.getByText('Sprawdzę Twoją prośbę i odezwę się.')).toBeVisible();
});
