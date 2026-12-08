import { test, expect } from '@playwright/test';

// First end-to-end walkthrough. Requires AUTH_DEV_LOGIN=true and LLM_MOCK=true on the
// app process — set in .env.local for dev. The mock recognises specific keywords in user
// messages ("echo", "form", etc.), so these tests construct prompts that exercise those paths.
//
// Each test logs in as a unique email so chat history doesn't leak between tests.
// (chat_messages table is shared per-user; isolation via fresh user is simpler than truncating.)

import { devLogin, chatSendButton, chatInput } from './helpers';

test.describe('walkthrough', () => {
  test('public / shows the landing; gated routes redirect to /login; dev-login routes to /chat', async ({ page, context }) => {
    await context.clearCookies();

    // `/` is the public landing now — no redirect to /login when logged out.
    await page.goto('/');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { name: /Trener, który/ })).toBeVisible();

    // A gated app route still redirects to /login when logged out.
    await page.goto('/today');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Zaloguj się' })).toBeVisible();

    // A fresh dev-login lands on the terms gate (no acceptance yet), not straight in the app.
    await page.goto('/api/dev/login');
    await expect(page).toHaveURL(/\/terms$/);
  });

  test('terms: a fresh user is gated to /terms; all three consents required; accepting persists', async ({ page, context }) => {
    await context.clearCookies();
    const email = `pw-terms-accept-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;

    // Logging in but NOT yet accepting: the (app) layout bounces every route to /terms.
    await page.goto(`/api/dev/login?email=${encodeURIComponent(email)}`);
    await expect(page).toHaveURL(/\/terms$/);
    await expect(page.getByRole('heading', { name: 'Warunki korzystania' })).toBeVisible();

    const termsBox = page.getByRole('checkbox', { name: /regulamin/ });
    const healthBox = page.getByRole('checkbox', { name: /danych o zdrowiu/ });
    const adultBox = page.getByRole('checkbox', { name: /18 lat/ });
    const acceptBtn = page.getByRole('button', { name: 'Akceptuję', exact: true });

    // Accepting with NOTHING ticked bounces back with the terms error (first failing box).
    await acceptBtn.click();
    await expect(page).toHaveURL(/\/terms\?error=terms$/);
    await expect(page.getByText(/musisz zaakceptować regulamin/)).toBeVisible();

    // The consents are unbundled: ticking only the regulamin still fails — now on health.
    await termsBox.check();
    await acceptBtn.click();
    await expect(page).toHaveURL(/\/terms\?error=health$/);
    await expect(page.getByText(/musisz wyrazić zgodę na przetwarzanie danych o zdrowiu/)).toBeVisible();

    // Terms + health but missing the 18+ box still fails — on adult.
    await termsBox.check();
    await healthBox.check();
    await acceptBtn.click();
    await expect(page).toHaveURL(/\/terms\?error=adult$/);
    await expect(page.getByText(/musisz potwierdzić, że masz ukończone 18 lat/)).toBeVisible();

    // Ticking all three then accepting records consent and lets the user into the app.
    // exact: the decline label "Nie akceptuję i wyloguj" substring-matches "Akceptuję".
    await termsBox.check();
    await healthBox.check();
    await adultBox.check();
    await acceptBtn.click();
    await expect(page).toHaveURL(/\/chat$/);

    // It sticks: a reload no longer re-gates (acceptance was persisted).
    await page.reload();
    await expect(page).toHaveURL(/\/chat$/);

    // /terms now serves as a read-only viewer: no accept button, just a back link.
    await page.goto('/terms');
    await expect(page.getByText('Te warunki zostały już przez Ciebie zaakceptowane.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Akceptuję', exact: true })).toHaveCount(0);
  });

  test('terms: declining signs the user out', async ({ page, context }) => {
    await context.clearCookies();
    const email = `pw-terms-decline-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;

    await page.goto(`/api/dev/login?email=${encodeURIComponent(email)}`);
    await expect(page).toHaveURL(/\/terms$/);

    await page.getByRole('button', { name: 'Nie akceptuję i wyloguj' }).click();
    await expect(page).toHaveURL(new URL('/', page.url()).href);
    await expect(page.getByText('Trener osobisty · prowadzi Cię do celu')).toBeVisible();

    // Signed out: a gated route redirects back to /login, not into the app.
    await page.goto('/today');
    await expect(page).toHaveURL(/\/login$/);
  });

  test('chat: streams default mock reply', async ({ page }) => {
    await devLogin(page, 'default');

    await chatInput(page).fill('Cześć, jak się masz?');
    await chatSendButton(page).click();

    await expect(page.getByText('Cześć, jak się masz?')).toBeVisible();
    await expect(page.getByText(/\[MOCK\] Cześć\./)).toBeVisible({ timeout: 15_000 });
  });

  test('chat: echo path renders a tool-use chip and final reply', async ({ page }) => {
    await devLogin(page, 'echo');

    await chatInput(page).fill('wywolaj narzedzie echo i powiedz ping');
    await chatSendButton(page).click();

    // Tool-use chip uses a monospace span; just match the name.
    await expect(page.locator('text=Testuję połączenie').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });
  });

  test('chat: form path renders a structured-form card', async ({ page }) => {
    await devLogin(page, 'form');

    await chatInput(page).fill('pokaz formularz testowy');
    await chatSendButton(page).click();

    await expect(page.getByText('Jak się dziś czujesz?')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Dobrze')).toBeVisible();
    await expect(page.getByText('Słabo')).toBeVisible();

    // Pinned form footer (Part B): while a form is pending the composer is replaced by a
    // full-width "Wyślij odpowiedzi" footer button (disabled until an answer is picked), and
    // the composer input is hidden behind the "napisz wiadomość" toggle.
    const footerSubmit = page.getByRole('button', { name: 'Wyślij odpowiedzi' });
    await expect(footerSubmit).toBeVisible();
    await expect(footerSubmit).toBeDisabled();
    // The composer stays mounted (it owns attachment state + a window drag/drop guard) but is
    // hidden until the toggle opens it.
    await expect(chatInput(page)).toBeHidden();
    // The toggle reveals the normal composer for a free-text answer.
    await page.getByRole('button', { name: 'napisz wiadomość' }).click();
    await expect(chatInput(page)).toBeVisible();
    // The composer's circular send button is distinct from the footer button (the ancestry
    // selector still resolves it even though both share the "Wyślij" substring).
    await expect(chatSendButton(page)).toBeVisible();

    // Answer and submit via the footer button. Once answered, the interactive form (its radios +
    // submit button) must stop rendering — only the read-only answer card remains. Regression
    // guard: previously the answered form lingered next to the response.
    await page.getByRole('radio', { name: 'Dobrze' }).click();
    await expect(footerSubmit).toBeEnabled();
    await footerSubmit.click();

    // The submitted answer is recorded as a read-only card.
    await expect(page.getByText('Twoje odpowiedzi')).toBeVisible({ timeout: 15_000 });
    // The form is resolved → the footer reverts to the plain composer, and the form's
    // interactive controls are gone (the answer card re-renders the question as a plain label).
    await expect(page.getByRole('button', { name: 'Wyślij odpowiedzi' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'napisz wiadomość' })).toHaveCount(0);
    await expect(page.getByRole('radio', { name: 'Dobrze' })).toHaveCount(0);
    await expect(chatInput(page)).toBeVisible();
  });

  test('nav: bottom tabs render Polish labels and route between stubs', async ({ page }) => {
    await devLogin(page, 'nav');

    const nav = page.getByRole('navigation');
    for (const label of ['Dziś', 'Plan', 'Wykresy', 'Czat']) {
      await expect(nav.getByText(label, { exact: true })).toBeVisible();
    }
    // Workbook/KB are deliberately not tabs (internal coach artifacts); pin the tab set
    // so a partial revert can't reintroduce them against the grid-cols-4 layout.
    for (const label of ['Notatnik', 'KB']) {
      await expect(nav.getByText(label, { exact: true })).toHaveCount(0);
    }

    // Seed profile + goal so requireOnboarded() on /today and /plan doesn't redirect to /chat.
    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    await nav.getByText('Dziś', { exact: true }).click();
    await expect(page).toHaveURL(/\/today$/);
    // /today is no longer a stub since P3-T18 — assert the URL only.

    await nav.getByText('Plan', { exact: true }).click();
    await expect(page).toHaveURL(/\/plan$/);
    // /plan is no longer a stub since P4-T12. The h1 is sr-only (1x1px box), which
    // Playwright still counts as visible — this is a render/a11y check, not a visual one.
    await expect(page.getByRole('heading', { name: 'Plan' })).toBeVisible();

    await nav.getByText('Czat', { exact: true }).click();
    await expect(page).toHaveURL(/\/chat$/);
  });

  test('chat history persists across navigations and reload', async ({ page }) => {
    await devLogin(page, 'history');

    const marker = `marker-${Date.now()}`;
    await chatInput(page).fill(marker);
    await chatSendButton(page).click();

    // Wait for the assistant turn to land (mock finishes quickly).
    await expect(page.getByText(/\[MOCK\]/).first()).toBeVisible({ timeout: 15_000 });

    // Navigate away and back.
    await page.getByRole('navigation').getByText('Dziś', { exact: true }).click();
    await expect(page).toHaveURL(/\/today$/);
    await page.getByRole('navigation').getByText('Czat', { exact: true }).click();
    await expect(page).toHaveURL(/\/chat$/);

    await expect(page.getByText(marker).first()).toBeVisible();

    // Hard reload — server-renders history from DB.
    await page.reload();
    await expect(page.getByText(marker).first()).toBeVisible();
  });

  test('profile: agent calls update_user_profile and basics persist', async ({ page }) => {
    await devLogin(page, 'profile');

    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();

    // The mock emits a tool call to update_user_profile then a final text. The tool chip is a
    // transient live-only marker (it clears on `final`), so we sync on the final reply, not the chip.
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    // Reload chat — preamble would now include USER_PROFILE basics, but we can't read
    // the prompt from the UI. Instead verify the agent's history shows the user msg.
    await page.reload();
    await expect(page.getByText('zaktualizuj profil')).toBeVisible();
  });

  test('workbook: append_note round-trip completes without an error bubble', async ({ page }) => {
    await devLogin(page, 'workbook');

    // Seed profile so the user is onboarded.
    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    // append_note requires an active goal — create one first (mock pattern: 'cel').
    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    // 'notatnik' routes the mock to an append_note tool call (writes part B, the live
    // journal). The /workbook page renders only the curated part-A narrative, so we assert
    // the round-trip itself: the turn finishes cleanly with the final reply (the append_note
    // chip is a transient live-only marker that clears on `final`, so we don't sync on it).
    await chatInput(page).fill('zapisz cos w notatniku');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(2)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/błąd/i)).toHaveCount(0);
  });

  test('kb: agent writes a KB file and tree shows it', async ({ page }) => {
    await devLogin(page, 'kb');

    // Seed profile so requireOnboarded() on /kb doesn't redirect.
    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    // Make sure an active goal exists first (mock pattern: 'cel')
    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    // Trigger kb_write via the mock
    await chatInput(page).fill('dodaj notatke do kb');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(2)).toBeVisible({ timeout: 15_000 });

    await page.goto('/kb');
    await expect(page.getByText('mocks/sample.md')).toBeVisible();
    await expect(page.getByText('Sample KB file written by mock for e2e.')).toBeVisible();
  });

  test('today: a typed note autosaves as a draft and survives reload without finalizing', async ({ page }) => {
    await devLogin(page, 'logsess');

    // Seed profile + goal via chat (LLM_MOCK paths)
    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    // Seed a plan_item for today via dev helper
    const seedResp = await page.request.post('/api/dev/seed-plan-item');
    expect(seedResp.ok()).toBeTruthy();

    // Visit Today, log the session
    await page.goto('/today');
    await expect(page.getByText('Heavy Pull (mock)')).toBeVisible();
    // Session details from the seeded planned payload: warmup/cooldown guidance,
    // per-exercise technique notes and the rest interval.
    await expect(page.getByText(/Rozgrzewka · ~10 min/)).toBeVisible();
    await expect(page.getByText(/Tempo 1-0-3-0/)).toBeVisible();
    await expect(page.getByText(/przerwa: 3 min/)).toBeVisible();
    await expect(page.getByText(/Wiszenie bierne/)).toBeVisible();
    // The PlanItemCard auto-expands when status='planned' — SessionLogger is visible.
    // The user's scenario: jot a note on what you did and come back later. Typing
    // autosaves a draft (PATCH, status stays 'planned') — no finalize, no coach
    // feedback, the day stays open.
    await page.getByRole('button', { name: '+ notatka' }).first().click();
    const note = page.getByPlaceholder('Notatka do ćwiczenia (opcjonalna)').first();
    const patch = page.waitForResponse(
      (r) => r.url().includes('/api/sessions') && r.request().method() === 'PATCH',
    );
    await note.fill('na kółkach ciężko, opuszczanie powolne');
    await patch;

    // Reload proves the draft persisted server-side; the session is still editable
    // (not finalized) and the day's close CTA is still on offer.
    await page.reload();
    await expect(page.getByPlaceholder('Notatka do ćwiczenia (opcjonalna)').first()).toHaveValue(
      'na kółkach ciężko, opuszczanie powolne',
    );
    await expect(page.getByRole('button', { name: 'Zamknij dzień' })).toBeVisible();
    // No coach feedback was triggered: the chat unread badge stays absent.
    await expect(
      page.locator('nav a[href="/chat"] span[aria-label="nieprzeczytane"]'),
    ).toHaveCount(0);
  });

  test('today: an empty day shows an actionable CTA that opens a pre-filled chat', async ({ page }) => {
    await devLogin(page, 'today-empty');

    // Seed a profile + active goal but NO plan item for today — the deterministic
    // empty-/today precondition (requireOnboarded needs profile+goal; zero items → CTA).
    const seedResp = await page.request.post('/api/dev/seed-goal', {
      data: { profileNotes: 'e2e empty-today' },
    });
    expect(seedResp.ok()).toBeTruthy();

    await page.goto('/today');
    await expect(page.getByText('Na dziś nic nie zaplanowano.')).toBeVisible();

    // The CTA is a link to a pre-filled chat (not a dead-end paragraph).
    const cta = page.getByRole('link', { name: 'Zapytaj trenera o dziś' });
    await expect(cta).toBeVisible();
    await cta.click();

    await expect(page).toHaveURL(/\/chat\?prefill=/);
    await expect(chatInput(page)).toHaveValue('Co robimy dziś?');
  });

  test('today: empty today with a future training day shows the read-only Nadchodzące preview', async ({ page }) => {
    await devLogin(page, 'upcoming');

    // Profile + active goal but NO item today (requireOnboarded needs profile+goal).
    const seedGoal = await page.request.post('/api/dev/seed-goal', {
      data: { profileNotes: 'e2e upcoming' },
    });
    expect(seedGoal.ok()).toBeTruthy();

    // A training day 3 days out (future-dated via the Task 9 param).
    const seedItem = await page.request.post('/api/dev/seed-plan-item', {
      data: { daysAhead: 3 },
    });
    expect(seedItem.ok()).toBeTruthy();

    await page.goto('/today');

    // The Nadchodzące banner (relative "za 3 dni" is deterministic; weekday is not asserted).
    await expect(page.getByText(/Najbliższy trening: .+ · za 3 dni/)).toBeVisible();
    // The seeded session renders read-only…
    await expect(page.getByText('Heavy Pull (mock)')).toBeVisible();
    // …with no logger (no "+ notatka") and no close action.
    await expect(page.getByRole('button', { name: 'Zamknij dzień' })).toHaveCount(0);
    // The dead-end empty-CTA must be absent.
    await expect(page.getByRole('link', { name: 'Zapytaj trenera o dziś' })).toHaveCount(0);
  });

  test('plan: week grid renders 42 day cells and current day has the dziś pill', async ({ page }) => {
    await devLogin(page, 'plan');

    // Onboard
    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    await page.goto('/plan');
    // 42 day-cell buttons (no drawer open yet)
    const dayCells = page.locator('section button');
    await expect(dayCells).toHaveCount(42);
    // The "dziś" pill is rendered lowercase in the today cell; the bottom-nav "Dziś"
    // link is capitalized. Use exact match (case-sensitive) to disambiguate.
    await expect(page.getByText('dziś', { exact: true })).toBeVisible();
  });

  test('charts: empty banner shows when no charts defined', async ({ page }) => {
    await devLogin(page, 'charts-empty');

    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    await page.goto('/charts');
    await expect(page.getByText(/Tu pojawią się wykresy/)).toBeVisible();
  });

  test('close day: card triggers job, shows toast, lands on the read-only closed view', async ({ page }) => {
    await devLogin(page, 'closeday');

    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });
    // Chat messages carry an HH:MM timestamp.
    await expect(page.locator('text=/^\\d{2}:\\d{2}$/').first()).toBeVisible();

    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    // Seed an already-logged (done) session: the day has something to close but its
    // close_day job hasn't run, so /today offers the standalone close-retry card. (An
    // empty day — nothing planned — deliberately shows no close button.)
    const seedResp = await page.request.post('/api/dev/seed-plan-item', { data: { done: true } });
    expect(seedResp.ok()).toBeTruthy();

    await page.goto('/today');
    // The standalone CloseDayCard's "Zamknij dzień" button renders after the plan list
    const closeBtn = page.getByRole('button', { name: 'Zamknij dzień' });
    await expect(closeBtn).toBeVisible();
    await closeBtn.click();

    // No streaming drawer: a transient toast announces the background work and the
    // close CTA disappears while the job runs.
    await expect(page.getByRole('status')).toContainText('Trener analizuje');
    await expect(page.getByRole('button', { name: 'Zamknij dzień', exact: true })).toHaveCount(0);

    // When the close_day job finishes, the running-jobs poll refreshes the page into the
    // read-only closed view: the trainer's day summary appears and the CTA stays gone.
    await expect(page.getByText('Komentarz trenera')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('[MOCK] Podsumowanie dnia: solidna robota.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Zamknij dzień', exact: true })).toHaveCount(0);

    // The close also posted a proactive coach message; it's unread, so the chat tab
    // shows the unread badge (the close's router.refresh re-rendered the layout).
    const chatTab = page.locator('nav a[href="/chat"]');
    const unreadBadge = chatTab.locator('span[aria-label="nieprzeczytane"]');
    await expect(unreadBadge).toBeVisible();

    // Opening the chat by TAPPING THE TAB (client navigation, not a full load) marks
    // the message read and must clear the badge. The badge lives in the shared layout,
    // which Next does not re-render on client nav — ChatPanel issues a router.refresh()
    // to re-sync it. Without that fix the badge would stay stale here. Using page.goto
    // would hard-load the layout and mask the bug, so click the tab instead.
    await chatTab.click();
    await expect(chatInput(page)).toBeVisible();
    await expect(unreadBadge).toHaveCount(0);
  });

  test('finish day: a set edit autosaves and survives reload; the close CTA closes the day', async ({ page }) => {
    await devLogin(page, 'finish');

    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    const seedResp = await page.request.post('/api/dev/seed-plan-item');
    expect(seedResp.ok()).toBeTruthy();

    await page.goto('/today');
    await expect(page.getByText('Heavy Pull (mock)')).toBeVisible();

    // Edit a set value → autosave (debounced PATCH draft). Register the wait BEFORE
    // the edit so the save can't land after the reload (which would race the restore
    // assertion). reps inputs are prefilled to 5 from the seeded target.
    const reps = page.getByPlaceholder('powt.').first();
    await expect(reps).toHaveValue('5');
    const patchDone = page.waitForResponse(
      (r) => r.url().includes('/api/sessions') && r.request().method() === 'PATCH',
    );
    await reps.fill('8');
    await patchDone;
    await page.reload();
    // Draft restored server-side; the session is still editable.
    await expect(page.getByPlaceholder('powt.').first()).toHaveValue('8');

    // Single planned session → exactly one combined close CTA (no separate standalone
    // card). It finalizes the session and starts the background close.
    const closeCta = page.getByRole('button', { name: 'Zamknij dzień', exact: true });
    await expect(closeCta).toHaveCount(1);
    await closeCta.click();
    // Transient toast, no drawer; the day lands on the read-only closed view when done.
    await expect(page.getByRole('status')).toContainText('Trener analizuje');
    await expect(page.getByText('Komentarz trenera')).toBeVisible({ timeout: 60_000 });
  });

  test('today: exercise mini-chat talks to the coach and set inputs survive', async ({ page }) => {
    await devLogin(page, 'exchat');

    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    const seedResp = await page.request.post('/api/dev/seed-plan-item');
    expect(seedResp.ok()).toBeTruthy();

    await page.goto('/today');
    await expect(page.getByText('Heavy Pull (mock)')).toBeVisible();

    // Enter a rep value first — it must survive the chat round trip (overlay, no nav).
    const firstReps = page.locator('input[type="number"]').first();
    await firstReps.fill('9');

    await page.getByRole('button', { name: 'Zapytaj trenera' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('podciąganie')).toBeVisible();

    // "echo" drives the LLM mock: tool call then final text. The tool chip is a transient
    // live-only marker (it clears on `final`), so we sync on the final reply, not the chip.
    await chatInput(dialog).fill('echo z sesji');
    await dialog.getByRole('button', { name: 'Wyślij', exact: true }).click();
    await expect(dialog.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'Zamknij', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(firstReps).toHaveValue('9');
  });

  test('today: technique video renders', async ({ page }) => {
    await devLogin(page, 'exvideo');

    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    const seedResp = await page.request.post('/api/dev/seed-plan-item', {
      data: { withVideo: true },
    });
    expect(seedResp.ok()).toBeTruthy();

    await page.goto('/today');
    // The exercise name is now an in-app toggle (collapsed by default), not a YouTube link.
    const toggle = page.getByRole('button', { name: 'podciąganie' });
    await expect(toggle).toBeVisible();
    await expect(page.locator('iframe[src*="youtube-nocookie.com/embed/dQw4w9WgXcQ"]')).toHaveCount(0);
    await toggle.click();
    const iframe = page.locator('iframe[src*="youtube-nocookie.com/embed/dQw4w9WgXcQ"]');
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute('src', /start=42/);
    await expect(page.getByRole('link', { name: 'Otwórz na YouTube' }).first()).toHaveAttribute(
      'href',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
    );
  });

  test('plan: day drawer shows the technique-video toggle', async ({ page }) => {
    await devLogin(page, 'planvideo');

    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    // Seed today's plan item with a resolved global video.
    const seedResp = await page.request.post('/api/dev/seed-plan-item', {
      data: { withVideo: true },
    });
    expect(seedResp.ok()).toBeTruthy();

    // Open today's cell in the calendar; the exercise name itself is the in-app video toggle.
    await page.goto('/plan');
    await page.getByRole('button', { name: /dziś/ }).click();
    const toggle = page.getByRole('button', { name: 'podciąganie' });
    await expect(toggle).toBeVisible();
    await expect(page.locator('iframe[src*="youtube-nocookie.com/embed/dQw4w9WgXcQ"]')).toHaveCount(0);
    await toggle.click();
    const iframe = page.locator('iframe[src*="youtube-nocookie.com/embed/dQw4w9WgXcQ"]');
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute('src', /start=42/);
    await expect(page.getByRole('link', { name: 'Otwórz na YouTube' }).first()).toHaveAttribute(
      'href',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
    );
  });

  test('comeback: an unclosed past day shows the banner and reconciling clears it', async ({ page }) => {
    await devLogin(page, 'comeback');

    // Seed profile + goal via the mock chat paths.
    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });
    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    // Seed a plan_item 3 days ago and never close it (no day_summary → unclosed).
    const seedResp = await page.request.post('/api/dev/seed-plan-item', { data: { daysAgo: 3 } });
    expect(seedResp.ok()).toBeTruthy();

    // /today shows the unclosed-days banner.
    await page.goto('/today');
    await expect(page.getByText('Domknijmy ostatnie dni')).toBeVisible();

    // Tap it -> lands in chat, coach opens first with a quick-answer form.
    await page.getByRole('link', { name: 'Opowiedz trenerowi' }).click();
    await expect(page).toHaveURL(/\/chat/);
    // The mock opener greeting: "[MOCK] Hej! Widzę, że mamy kilka niezamkniętych dni...".
    // Assert on text unique to the opener message — "Co się działo" also appears in the
    // opener form's question ("Co się działo w te dni?"), so once the form renders that
    // locator matches two elements and trips strict mode.
    //
    // The opener is now produced by a durable background `comeback_turn` job and delivered
    // via the proactive poller (running-jobs working→idle edge → fetchNewProactive). Under
    // the fast mock the job can start AND finish between two poll ticks, so the edge is
    // missed and live auto-delivery doesn't fire. Poll-with-reload until the opener is
    // visible: the chat page loader reads chat history (incl. the source='proactive' opener
    // row, unfiltered by source), so a reload renders it deterministically.
    await expect(async () => {
      await page.reload();
      await expect(
        page.getByText('Widzę, że mamy kilka niezamkniętych dni', { exact: false }),
      ).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 25_000 });

    // Answer "nie trenowałem" via the quick-answer form. The option renders as a Base UI
    // radio whose accessible name comes from its aria-labelledby Label ("Nie trenowałem
    // przez te dni"); target it by role to toggle reliably, then submit.
    // Retry the radio click until the footer submit enables: this runs right after a reload, so the
    // first click can land before React rehydrates the radio's handler (focus moves but the value
    // doesn't set). Re-selecting the same radio is idempotent, so the retry is safe.
    const footerSubmit = page.getByRole('button', { name: 'Wyślij odpowiedzi' });
    await expect(async () => {
      await page.getByRole('radio', { name: 'Nie trenowałem przez te dni' }).click();
      await expect(footerSubmit).toBeEnabled({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await footerSubmit.click();

    // The reconcile turn runs server-side (update_past_session + write_day_summary +
    // add_plan_item). It completes even though we navigate away — the chat route keeps
    // running after client disconnect. Synchronising on chat chips/text is unreliable
    // (the mock's final text reuses "Narzędzie wykonane", and seeding-turn text persists
    // in history), so instead poll /today by reloading until write_day_summary has
    // committed and the banner is gone — the banner clearing IS the proof of reconcile.
    await expect(async () => {
      await page.goto('/today');
      await expect(page.getByText('Domknijmy ostatnie dni')).toHaveCount(0);
    }).toPass({ timeout: 20_000 });
  });

  // Progressive-disclosure: when a comeback is FULLY reconciled in a chat turn (unclosed
  // days went >0 → 0), the server stamps the assistant reply with cta='enable_notifications'
  // and the in-chat CtaCard surfaces the opt-in. Requires VAPID_* in the e2e env (set in
  // scripts/e2e.ts) so vapidConfigured() is true and a public key reaches the card. We stay
  // on /chat (unlike the comeback test above, which navigates away) so the live `final`
  // event carries the CTA into the recap. We do NOT click "Włącz powiadomienia" — that
  // triggers the OS permission prompt, which is unavailable headless (its path is unit-
  // covered); we only assert the card appears and that "Nie przypominaj" mutes it.
  test('notifications: a fully-reconciled comeback surfaces the opt-in card, dismissable', async ({ page }) => {
    await devLogin(page, 'notifycta');

    await chatInput(page).fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });
    await chatInput(page).fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    // One unclosed past day (no day_summary) — the comeback precondition.
    const seedResp = await page.request.post('/api/dev/seed-plan-item', { data: { daysAgo: 3 } });
    expect(seedResp.ok()).toBeTruthy();

    // Banner → coach-opens turn (quick-answer form).
    await page.goto('/today');
    await expect(page.getByText('Domknijmy ostatnie dni')).toBeVisible();
    await page.getByRole('link', { name: 'Opowiedz trenerowi' }).click();
    await expect(page).toHaveURL(/\/chat/);
    // The opener is a durable background `comeback_turn` delivered via the proactive poller,
    // and under the fast mock its working→idle edge can fall between two poll ticks (missed
    // auto-delivery). Poll-with-reload until visible: the chat loader reads the
    // source='proactive' opener row from history (unfiltered), so a reload renders it
    // deterministically. The opener's form is carried in the proactive row's metadata.form,
    // so it still renders after the reload for the answer interaction below.
    await expect(async () => {
      await page.reload();
      await expect(
        page.getByText('Widzę, że mamy kilka niezamkniętych dni', { exact: false }),
      ).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 25_000 });

    // The notify card's client gate waits on navigator.serviceWorker.ready (it probes for an
    // existing push subscription). The root layout's ServiceWorkerRegister registers /sw.js,
    // but activation is async — await it explicitly so the card can't stay hidden on
    // `subscribed===null` and flake the assertion below on a cold context. evaluate() awaits
    // the returned promise, so this resolves only once the SW is active.
    await page.evaluate(async () => {
      if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    });

    // Answer "nie trenowałem" → the reconcile turn writes the day_summary (unclosed >0 → 0),
    // so the chat route stamps cta='enable_notifications' on the terminal `final`. We stay
    // on the page; the card renders live from that event.
    // Retry the radio click until the footer submit enables: this runs right after a reload, so the
    // first click can land before React rehydrates the radio's handler (focus moves but the value
    // doesn't set). Re-selecting the same radio is idempotent, so the retry is safe.
    const footerSubmit = page.getByRole('button', { name: 'Wyślij odpowiedzi' });
    await expect(async () => {
      await page.getByRole('radio', { name: 'Nie trenowałem przez te dni' }).click();
      await expect(footerSubmit).toBeEnabled({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await footerSubmit.click();

    // The opt-in card surfaces in the recap. Its title text and the "Włącz powiadomienia"
    // button are unique to this CTA (the opener reply carries no CTA), so no strict-mode
    // ambiguity. Headless Chromium has a registered service worker (root layout) and no
    // existing push subscription, so the client gating (subscribed===false, pushSupported)
    // passes and the button shows.
    await expect(page.getByText('Chcesz, żebym przypominał Ci o treningu?')).toBeVisible({
      timeout: 20_000,
    });
    const enableBtn = page.getByRole('button', { name: 'Włącz powiadomienia' });
    await expect(enableBtn).toBeVisible();

    // "Nie przypominaj" is the card's dismiss control (icon button, aria-label). Clicking it
    // POSTs /api/cta/mute and removes the card. Register the wait before the click so the
    // request can't slip past the assertion.
    const muteReq = page.waitForRequest(
      (r) => r.url().includes('/api/cta/mute') && r.method() === 'POST',
    );
    await page.getByRole('button', { name: 'Nie przypominaj' }).click();
    const req = await muteReq;
    expect(JSON.parse(req.postData() ?? '{}')).toMatchObject({ kind: 'enable_notifications' });

    // The card is gone: both the title and the enable button.
    await expect(enableBtn).toHaveCount(0);
    await expect(page.getByText('Chcesz, żebym przypominał Ci o treningu?')).toHaveCount(0);
  });

  test('account: type-to-confirm deletion logs the user out and kills the session', async ({ page }) => {
    await devLogin(page, 'delacct');

    // Open the account menu (avatar button, aria-label = "Menu konta") and start deletion.
    await page.getByRole('button', { name: 'Menu konta' }).click();
    await page.getByRole('menuitem', { name: 'Usuń konto' }).click();

    // Scope to the dialog: /chat also has the message composer textbox.
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: 'Usuń konto' });
    await expect(confirm).toBeDisabled();

    const input = dialog.getByRole('textbox');
    await input.fill('usun'); // wrong (missing diacritic) — stays disabled
    await expect(confirm).toBeDisabled();

    await input.fill('USUŃ'); // exact confirm word — arms the button
    await expect(confirm).toBeEnabled();

    await confirm.click();

    // The action deletes the row + signs out, landing on the public landing page.
    await expect(page).toHaveURL(/\/$/);

    // The session is genuinely gone: a gated route now bounces to /login.
    await page.goto('/today');
    await expect(page).toHaveURL(/\/login$/);
  });

  // Phase-1 regression: the selected-goal plumbing (Tasks 1.1–1.3) must be a no-op for a
  // single-goal user. A seeded active goal + non-empty profile satisfies requireOnboarded,
  // so /today renders without redirecting to /chat and /plan still renders its grid. Seeds
  // via the dev route (not the mock agent) so the assertion can't drift with mock changes.
  test('multi-goal P1: seeded active goal renders today + plan (no behavior change)', async ({ page }) => {
    await devLogin(page, 'mg-p1');
    const res = await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel jeden', status: 'active', profileNotes: 'testowy profil' },
    });
    expect(res.ok()).toBeTruthy();
    await page.goto('/today');
    await expect(page).toHaveURL(/\/today$/); // not redirected to /chat
    await page.goto('/plan');
    await expect(page.getByRole('heading', { name: 'Plan' })).toBeVisible();
  });
});
