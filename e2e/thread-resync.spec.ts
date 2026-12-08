import { test, expect } from '@playwright/test';
import { devLoginAs, chatSendButton, chatInput } from './helpers';

// A second window/tab of /chat loads history once at mount and never re-fetches regular chat
// history — so a message sent from ANOTHER window never appears there until a hard reload. The
// visibility re-sync (GET /api/chat/history on visibilitychange→visible) heals that: this drives
// two pages in the SAME context (same logged-in user), sends from page A, and asserts the message
// surfaces in the stale page B after a visibilitychange. Avoids the mock-keyword branches
// (echo/form/thinking/zamykasz dzień) in the prompt.
test('a message from one window appears in a stale second window after visibility re-sync', async ({
  context,
}) => {
  const email = `pw-resync-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;

  const pageA = await context.newPage();
  await devLoginAs(pageA, email);

  // Page B loads the (currently empty) thread FIRST, so it's genuinely stale when A sends.
  const pageB = await context.newPage();
  await devLoginAs(pageB, email);

  const userMsg = 'witaj resync sprawdzam';
  await chatInput(pageA).fill(userMsg);
  await chatSendButton(pageA).click();
  // Wait for the durable turn to complete on A (reply rendered) so the row is persisted.
  await expect(pageA.getByText(/\[MOCK\]/).first()).toBeVisible({ timeout: 15_000 });

  // B is stale — it never saw A's message.
  await expect(pageB.getByText(userMsg)).toHaveCount(0);

  // Fire visibilitychange on B (visibilityState is already 'visible' under Playwright, so the
  // handler's guard passes) → the re-sync fetches history and replaces the stale thread.
  await pageB.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

  await expect(pageB.getByText(userMsg).first()).toBeVisible({ timeout: 15_000 });
  await expect(pageB.getByText(/\[MOCK\]/).first()).toBeVisible({ timeout: 15_000 });
});
