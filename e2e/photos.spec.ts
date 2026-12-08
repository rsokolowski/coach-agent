import { test, expect, type Page } from '@playwright/test';

// Photo attachment walkthrough. Requires AUTH_DEV_LOGIN=true and LLM_MOCK=true.
// On send the photo is described synchronously; the trainer turn then carries the Polish
// description and the mock replies "[MOCK] Widzę zdjęcie...". The "porownaj zdjecia"
// keyword fakes an ask_about_photo call (the recall round-trip).

import { devLogin, chatSendButton, chatInput } from './helpers';

// Minimal valid 1x1 JPEG (decodable by the browser's createImageBitmap).
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==',
  'base64',
);

async function attachTinyJpeg(page: Page) {
  // [multiple] picks the gallery input; the composer also has a camera input (capture).
  await page.locator('input[type="file"][multiple]').setInputFiles({
    name: 'test.jpg',
    mimeType: 'image/jpeg',
    buffer: TINY_JPEG,
  });
  // Wait for upload to finish: send button becomes enabled (photo-only message is valid).
  await expect(chatSendButton(page)).toBeEnabled({ timeout: 15_000 });
}

test.describe('chat photos', () => {
  test('upload, send, bubble renders the photo, mock acknowledges it', async ({ page }) => {
    await devLogin(page, 'photo-send');
    await attachTinyJpeg(page);

    // Thumbnail strip preview is visible before sending.
    await expect(page.getByAltText('Zdjęcie przesłane przez użytkownika').first()).toBeVisible();

    await chatInput(page).fill('oto mój sprzęt');
    await chatSendButton(page).click();

    await expect(page.getByText('[MOCK] Widzę zdjęcie. Wygląda dobrze!')).toBeVisible({ timeout: 15_000 });
    // The bubble thumbnail is served from the photos API.
    await expect(page.locator('img[src^="/api/photos/"]').first()).toBeVisible();
  });

  test('draft can be removed before sending', async ({ page }) => {
    await devLogin(page, 'photo-remove');
    await attachTinyJpeg(page);
    await page.getByLabel('Usuń zdjęcie').click();
    await expect(page.getByAltText('Zdjęcie przesłane przez użytkownika')).toHaveCount(0);
    await expect(chatSendButton(page)).toBeDisabled();
  });

  test('lightbox opens from a sent photo and closes', async ({ page }) => {
    await devLogin(page, 'photo-lightbox');
    await attachTinyJpeg(page);
    await chatSendButton(page).click();
    await expect(page.getByText('[MOCK] Widzę zdjęcie. Wygląda dobrze!')).toBeVisible({ timeout: 15_000 });

    await page.locator('img[src^="/api/photos/"]').first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('button', { name: 'Zamknij' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('recall keyword triggers the ask_about_photo tool chip', async ({ page }) => {
    await devLogin(page, 'photo-recall');
    await chatInput(page).fill('porownaj zdjecia z zeszłego miesiąca');
    await chatSendButton(page).click();

    await expect(page.getByText('Oglądam zdjęcia')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });
  });
});
