import { test, expect } from '@playwright/test';

// Inline technique videos: collapsed by default, expand in place, a non-linked fetched video
// falls back below, and all survive reload. We seed an assistant chat message directly (dev
// route) rather than driving the agent — the agent → tool → loop → persistence path is covered
// by unit tests; this asserts the browser-specific bits (render, toggle, rehydration).

import { devLogin } from './helpers';

const PULLUP_EMBED = 'iframe[src*="youtube-nocookie.com/embed/dQw4w9WgXcQ"]';
const BRIDGE_EMBED = 'iframe[src*="youtube-nocookie.com/embed/oHg5SJYRHA0"]';

test('chat: inline video toggle is collapsed, expands in place, and a non-linked video falls back', async ({ page }) => {
  await devLogin(page, 'inlinevideo');

  const seed = await page.request.post('/api/dev/seed-chat-video');
  expect(seed.ok()).toBeTruthy();

  await page.goto('/chat');

  // Collapsed by default: the inline toggle is present, no player mounted yet.
  const inlineToggle = page.getByRole('button', { name: 'podciąganie' });
  await expect(inlineToggle).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(PULLUP_EMBED)).toHaveCount(0);

  // Expand in place → the cued player mounts.
  await inlineToggle.click();
  const iframe = page.locator(PULLUP_EMBED);
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('src', /start=42/);
  await expect(page.getByRole('link', { name: 'Otwórz na YouTube' }).first()).toHaveAttribute(
    'href',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
  );

  // The non-linked video appears in the fallback group, also collapsed → expandable.
  const fallbackToggle = page.getByRole('button', { name: 'mostek biodrowy' });
  await expect(fallbackToggle).toBeVisible();
  await expect(page.locator(BRIDGE_EMBED)).toHaveCount(0);
  await fallbackToggle.click();
  await expect(page.locator(BRIDGE_EMBED)).toBeVisible();

  // Reload → toggles rehydrate (collapsed again) from chat_messages.metadata.videos.
  await page.reload();
  await expect(page.getByRole('button', { name: 'podciąganie' })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(PULLUP_EMBED)).toHaveCount(0);
});
