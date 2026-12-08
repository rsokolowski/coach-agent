import { expect, type Locator, type Page } from '@playwright/test';

// Log in as an exact email (creates the user + session, accepts terms on first login).
// devLogin (below) wraps this with a unique per-test email for state isolation.
export async function devLoginAs(page: Page, email: string): Promise<void> {
  await page.goto(`/api/dev/login?email=${encodeURIComponent(email)}`);
  // A never-accepted user is gated to /terms by the (app) layout. Accept once so the
  // helper lands callers in the app — mirroring a real first login. The terms-gate
  // tests below drive this flow directly rather than through the helper.
  if (new URL(page.url()).pathname === '/terms') {
    // Three unbundled consents, each individually required — tick all before accepting.
    await page.getByRole('checkbox', { name: /regulamin/ }).check();
    await page.getByRole('checkbox', { name: /danych o zdrowiu/ }).check();
    await page.getByRole('checkbox', { name: /18 lat/ }).check();
    // exact: the decline label "Nie akceptuję i wyloguj" substring-matches "Akceptuję".
    await page.getByRole('button', { name: 'Akceptuję', exact: true }).click();
  }
  await expect(page).toHaveURL(/\/chat$/);
}

// Each test logs in as a unique email so chat history doesn't leak between tests.
// (chat_messages table is shared per-user; isolation via fresh user is simpler than
// truncating.)
export async function devLogin(page: Page, label: string): Promise<string> {
  const email = `pw-${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;
  await devLoginAs(page, email);
  return email;
}

// The chat input's send button (icon-only, aria-label "Wyślij", type="submit", inside the
// bottom <form>) is distinct from the StructuredForm's submit button ("Wyślij odpowiedzi",
// type="button"). Ancestry selector kept so this survives further label tweaks.
export function chatSendButton(page: Page) {
  return page.locator('form button[type="submit"][aria-label="Wyślij"]');
}

// The chat composer's text input. Its placeholder varies by state — the generic
// "Napisz wiadomość...", the onboarding "Opisz swój cel..." (no active goal yet), or the
// busy "Trener odpowiada..." while a turn streams — so match any of the three. A fresh
// devLogin user has no goal, so it starts on the onboarding variant; a plain
// getByPlaceholder('Napisz wiadomość...') would miss it. StructuredForm text inputs carry
// their own form-supplied placeholders, so this regex stays unique to the composer.
// Accepts a Page or a scoped Locator (e.g. the exercise-chat dialog).
export function chatInput(root: Page | Locator): Locator {
  return root.getByPlaceholder(/Napisz wiadomość|Opisz swój cel|Trener odpowiada/);
}
