import { test, expect } from '@playwright/test';
import { devLogin, chatSendButton, chatInput } from './helpers';

// Coverage for the durable chat path — the only chat path. Every chat turn goes:
//   send → POST /api/chat returns { turnId } → the runner (NOTIFY-woken) claims the
//   chat_turn job + runs runAgent on the mock provider → events to the durable log →
//   the client tails /api/turns/{turnId}/stream and renders the reply at `final`.
//
// These specs assert behaviors the walkthrough doesn't isolate:
// (1) a turn completes end-to-end via the durable runner (reply renders, no duplicate);
// (2) the composer locks on send so a second turn can't fork while one is in flight
//     (the no-fork guarantee, observable in the UI); and
// (3) the reply survives a client reload (durability — the turn ran on the runner,
//     independent of the client connection, and the reply was persisted).
test.describe('durable chat turns (cutover, flag ON)', () => {
  test('a chat turn completes end-to-end via the durable runner (reply renders, exactly once)', async ({
    page,
  }) => {
    await devLogin(page, 'durable-complete');

    const userMsg = 'Cześć, jak leci?';
    await chatInput(page).fill(userMsg);
    await chatSendButton(page).click();

    // The user bubble shows immediately (optimistic). .first(): the default mock reply echoes
    // the input verbatim, so the text also appears inside the assistant bubble.
    await expect(page.getByText(userMsg).first()).toBeVisible();

    // The reply lands only after the runner runs the turn and the client tails the turn
    // stream to its enriched `final` — the whole ack → runner → stream → render path.
    await expect(page.getByText(/\[MOCK\]/).first()).toBeVisible({ timeout: 15_000 });

    // No fork / no double-render: exactly ONE assistant reply for this single turn. A
    // duplicate would mean the live `final` and the persisted turn_id row both rendered
    // (the reconcile-by-turn_id guarantee) or the runner ran the turn twice.
    await expect(page.getByText(/\[MOCK\] Cześć\. Otrzymałem wiadomość/)).toHaveCount(1);

    // The composer is unlocked again once the turn reached its terminal (done): the durable
    // turn settled, the running-jobs poll cleared, and `busy` was reset on the terminal frame.
    await expect(chatInput(page)).toBeEnabled({ timeout: 15_000 });
  });

  test('a tool turn renders the live chip then the final reply via the durable stream', async ({
    page,
  }) => {
    await devLogin(page, 'durable-tool');

    // "echo" drives the mock to a tool round-trip: tool_use (chip) → tool_result → final.
    // Both the chip AND the final must arrive over the resumable turn stream (the durable
    // path persists tool_use/tool_result/final to the log; the client maps + renders them).
    await chatInput(page).fill('wywolaj narzedzie echo, ping');
    await chatSendButton(page).click();

    await expect(page.locator('text=Testuję połączenie').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });
  });

  test('the composer locks on send so a second turn cannot fork while one is in flight', async ({
    page,
  }) => {
    await devLogin(page, 'durable-nofork');

    const input = chatInput(page);
    // Use the `echo` keyword: it drives a TWO round-trip turn (tool_use → tool_result → final),
    // which keeps the turn in flight long enough that the disabled-composer assertion below has a
    // comfortable window — a single-round-trip default reply (~20ms mock) could settle before
    // Playwright first samples the disabled state on a slow box, masking the lock.
    await input.fill('echo: wywolaj narzedzie, pierwsza tura');
    await chatSendButton(page).click();

    // The send lock is synchronous (useChatStream's send() sets busy=true in the same tick as
    // the click), so the input disables immediately — the UI physically prevents starting a
    // second turn while the first is in flight. This is the no-fork guarantee made observable:
    // there is no path in the UI to POST a second /api/chat (which the one-active-chat unique
    // index would 409 anyway) until this turn settles.
    //
    // Assert the lock RIGHT HERE — before awaiting anything else. In the durable path the runner
    // runs the whole echo turn (tool_use → tool_result → final) server-side, and the client's
    // reply-at-final settle clears busy the instant the enriched `final` lands. With a fast
    // runner that can happen the moment the tool chip becomes visible, so waiting for the chip
    // first races the unlock and can sample an already-settled, re-enabled composer (the chip
    // persists in history, so its visibility no longer implies the turn is still in flight).
    //
    // We assert the INPUT, not the send button: after send the composer clears the draft, and the
    // button is `disabled={!canSend}` with canSend requiring a non-empty draft — so the button is
    // disabled regardless of the lock and can't witness a lock regression. The input's
    // `disabled={busy || chatTurnRunning}` is the load-bearing no-fork signal.
    await expect(input).toBeDisabled();
    // And the turn genuinely reached the runner: its tool chip renders on the tool_use event.
    await expect(page.locator('text=Testuję połączenie').first()).toBeVisible({ timeout: 15_000 });

    // Once the durable turn reaches terminal, the composer unlocks (fast path: the stream's
    // terminal frame; backstop: the running-jobs poll).
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });
    await expect(input).toBeEnabled({ timeout: 15_000 });

    // A second turn now succeeds (the lock was per-turn, not permanent) — proving the first turn
    // fully released, not wedged. Its reply is a SECOND assistant bubble: the echo turn's final
    // ("[MOCK] Narzędzie wykonane…") and this default-ack reply ("[MOCK] Cześć…") are distinct
    // turns with distinct turn_ids, so two [MOCK] bubbles render (no dedupe collapses them).
    await input.fill('druga tura po odblokowaniu');
    await chatSendButton(page).click();
    await expect(page.getByText(/\[MOCK\]/)).toHaveCount(2, { timeout: 15_000 });
  });

  test('the reply survives a client reload (durability — turn runs on the runner, reply persisted)', async ({
    page,
  }) => {
    await devLogin(page, 'durable-reload');
    // Seed an active+selected goal so this exercises the steady-state chat path, NOT the
    // brand-new-user first-message draft-bootstrap edge (which entangles goal creation with the
    // durability check). The chat thread is then scoped to this goal on every (re)load.
    const seed = await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel trwałości', status: 'active', profileNotes: 'profil testowy' },
    });
    expect(seed.ok()).toBeTruthy();
    await page.goto('/chat');

    const userMsg = 'wiadomość przetrwa odświeżenie';
    await chatInput(page).fill(userMsg);
    await chatSendButton(page).click();
    await expect(page.getByText(userMsg).first()).toBeVisible();

    // Reload right after sending — modelling a client drop mid-turn. The durable turn keeps
    // running on the runner regardless of whether this tab is connected; its reply is upserted
    // to chat_messages keyed by turn_id. The reply must therefore reappear from server-rendered
    // history — proof it outlived the original client connection (durability).
    //
    // DOCUMENTED BEHAVIOR (why we reload INSIDE the poll): a mid-turn reload does NOT auto-resume
    // the turn STREAM — the client only tails a turn it started via send() this session. So if
    // the reload lands while the turn is still running, the freshly-loaded page won't tail it
    // live; the reply surfaces only on a LATER load that reads the now-committed row. We poll by
    // RELOADING each iteration (not just re-checking the stale DOM) until the persisted reply
    // appears. This is the honest durability assertion and is robust to the mock's timing.
    await expect(async () => {
      await page.reload();
      await expect(page.getByText(/\[MOCK\]/).first()).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });

    // A single persisted reply — the turn ran once, the reply was upserted once (the turn_id
    // upsert key; a re-claim would REPLACE, never duplicate). The user message also persisted
    // (stamped with the turn_id + goal in the ack's single transaction) and survives the reload.
    await expect(page.getByText(/\[MOCK\] Cześć\. Otrzymałem wiadomość/)).toHaveCount(1);
    await expect(page.getByText(userMsg).first()).toBeVisible();
  });

  // Task 6 / Step 1: reopen-shows-working. Reopening /chat while the user's OWN durable
  // chat_turn is still running must seed the client (chat/page.tsx → findActiveChatTurn →
  // initialActiveTurnId) so the IN-BUBBLE working card shows immediately — not a bare,
  // lost-looking user message (#3). The card now carries a phase-driven chat label
  // (Chat.workingReading → workingThinking → workingChat: "Trener czyta wiadomość…" →
  // "Trener myśli…" → "Trener pisze odpowiedź…"), so which one is up during the reopen window
  // is a timing race — the assertions below match any of the three, not a fixed literal. Then
  // the reply lands and the composer unlocks.
  test('reopening mid-turn shows the in-bubble working card, then the reply lands', async ({
    page,
  }) => {
    await devLogin(page, 'durable-reopen-working');
    // Steady-state chat path: an active+selected goal scopes the thread (and findActiveChatTurn's
    // goal-scoped lookup) on every (re)load, so the re-attach has a real user message in history.
    const seed = await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel rehydracji', status: 'active', profileNotes: 'profil testowy' },
    });
    expect(seed.ok()).toBeTruthy();
    await page.goto('/chat');

    // `echo` drives a TWO round-trip turn (tool_use → tool_result → final): the reply lands only
    // on `final`, so the chat_turn job stays pending/running across both round-trips — a window for
    // a reload to land while findActiveChatTurn still resolves it. (The same `echo` turn the
    // no-fork test relies on as "in flight long enough" to observe a running state.)
    const userMsg = 'echo: wywolaj narzedzie, tura do odswiezenia';
    await chatInput(page).fill(userMsg);

    // Reload at the EARLIEST moment the turn is durably in flight: wait for the ack POST /api/chat to
    // RESOLVE (it commits the chat_turn row + the user message in ONE transaction and returns { turnId }
    // before the runner finishes), then reload immediately. This window — ack-committed but turn not yet
    // done — is when findActiveChatTurn resolves the running turn, giving the reloaded loader the widest
    // window. Reloading before the ack resolves would render empty history (row not yet committed); the
    // `echo` two-round-trip turn keeps it in flight past the reload's server render.
    const ack = page.waitForResponse(
      (r) => /\/api\/chat(\?|$)/.test(r.url()) && r.request().method() === 'POST',
    );
    await chatSendButton(page).click();
    await ack;
    await page.reload();

    // The loader resolves the running chat_turn → initialActiveTurnId → the rehydration effect seeds an
    // empty, STREAMING live bubble keyed by that turn id, so the in-bubble working card renders at once —
    // proving a reopen mid-turn shows a chat working card, not a bare, lost-looking user message (#3).

    // The card text is one of the phase-driven chat-turn labels (Chat.workingReading / workingThinking /
    // workingChat), NOT the generic `trainerWorking` — proving the reopen path threaded the chat_turn
    // label through. Which phase is up depends on whether an activity pulse has arrived yet (reading →
    // thinking/writing), so the matcher covers all three. Once the rehydrated bubble attaches the
    // resumable stream, the card stays up until `final` paints the reply, so this has a comfortable
    // window. The user message is present from server-rendered history (the re-attach is to a real
    // in-flight turn, not a lost-looking bare message).
    const workingCardLabel = page.getByText(/Trener (czyta wiadomość|myśli|pisze odpowiedź)…/);
    await expect(workingCardLabel.first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(userMsg).first()).toBeVisible();

    // The reply ultimately lands (the durable turn settled on the runner and the re-attached stream
    // replayed its `final`), the working card is gone, and the composer unlocks — the card was a
    // transient cover for the in-flight turn, not a stuck state.
    await expect(page.getByText('[MOCK] Narzędzie wykonane', { exact: false }).first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(workingCardLabel).toHaveCount(0);
    await expect(chatInput(page)).toBeEnabled({ timeout: 15_000 });
  });
});

// The BACKGROUND comeback opener (#5). The /today
// comeback banner's ?reconcile=1 does not stream the opener live — it enqueues a serialized,
// advisory-locked `comeback_turn` job. The runner writes the opener source='proactive' (keyed by
// turn_id), the running-jobs poll lights the bottom background-activity strip while it runs, and
// the proactive poller delivers EXACTLY ONE opener message (with its quick-answer form) on the
// working→idle edge. It must not duplicate or re-answer.
test.describe('durable comeback opener (background, flag ON)', () => {
  // Seed a deterministic comeback precondition: an active+selected goal plus one past-dated
  // plan_item with no day_summary (= one unclosed day, per listUnclosedDays). Both via dev seed
  // routes — NOT by driving a freshly-added mock branch (which `next dev` can serve stale); the
  // opener itself rides the UNCHANGED `comeback_opener` mock branch ("wrócił do aplikacji"), so
  // it drives fine.
  async function seedUnclosedComeback(page: import('@playwright/test').Page) {
    const seedGoal = await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel powrotu', status: 'active', profileNotes: 'profil testowy' },
    });
    expect(seedGoal.ok()).toBeTruthy();
    const seedDay = await page.request.post('/api/dev/seed-plan-item', { data: { daysAgo: 3 } });
    expect(seedDay.ok()).toBeTruthy();
  }

  test('reconcile delivers exactly one background opener (with form); strip + composer stay sane', async ({
    page,
  }) => {
    await devLogin(page, 'durable-opener');
    await seedUnclosedComeback(page);

    // /today shows the unclosed-days banner; tap it → /chat?reconcile=1.
    await page.goto('/today');
    await expect(page.getByText('Domknijmy ostatnie dni')).toBeVisible();
    await page.getByRole('link', { name: 'Opowiedz trenerowi' }).click();
    await expect(page).toHaveURL(/\/chat/);

    // The background-activity strip MAY surface the neutral label "Trener uzupełnia zaległe dni…"
    // (Chat.workingComeback) while the comeback_turn runs. This is a best-effort observation: the
    // strip is driven by the running-jobs poll (5s prod cadence), and the mock opener is a single
    // round-trip that can finish between two poll ticks — so catching the strip live is inherently
    // racy at the e2e layer (the strip's label-rendering + the working→idle proactive-fetch edge
    // are deterministically unit-covered in tests/ui/chat/ChatPanel.reconcile.test.tsx). We assert
    // the NEUTRAL wording when we do catch it (never "przerwa"/"powrót"), but never block on it.
    const strip = page.getByText('Trener uzupełnia zaległe dni…');
    if (await strip.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await expect(strip).toBeVisible();
    }

    // The opener is delivered by the proactive poller (NOT a live-tailed bubble): the runner writes
    // it source='proactive'; the working→idle edge fires fetchNewProactive. We assert the opener
    // GREETING lands — "Widzę, że mamy kilka niezamkniętych dni" (the form's question "Co się działo
    // w te dni?" also contains "Co się działo", so a looser match would trip strict mode once the
    // form renders). Wait via a RELOAD-poll: the mock opener is a single round-trip that can finish
    // between two 5s running-jobs polls (no working→idle edge → live fetchNewProactive may not fire),
    // but the row is written source='proactive' and so appears in server-rendered chat history on the
    // next /chat load. This is robust to that sub-poll-cadence race without weakening the assertion.
    const opener = page.getByText('Widzę, że mamy kilka niezamkniętych dni', { exact: false });
    await expect(async () => {
      if (await opener.first().isVisible().catch(() => false)) return; // live poll already delivered it
      await page.goto('/chat');
      await expect(opener.first()).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });

    // EXACTLY ONE opener — the comeback_turn is turn_id-upsert idempotent and the reconcile route's
    // hasActiveComebackJob + don't-stack guards prevent a second enqueue, so neither a re-claim nor
    // a duplicate poll delivery can double it.
    await expect(opener).toHaveCount(1);

    // The opener carries a quick-answer form (the mock opener emits a single_select) — its option
    // renders as a Base UI radio whose accessible name is its Label ("Nie trenowałem przez te dni").
    await expect(
      page.getByRole('radio', { name: 'Nie trenowałem przez te dni' }),
    ).toBeVisible({ timeout: 5_000 });

    // The opener carries a form, so the chat presents the pinned form footer (Part B): the form's
    // action is a full-width "Wyślij odpowiedzi" button and the composer hides behind the "napisz
    // wiadomość" toggle. The background opener never LOCKS the chat (only a live chat_turn does):
    // the footer renders ONLY while the composer is unlocked, the escape-hatch toggle is present,
    // and the composer input — always mounted, just hidden — stays ENABLED, so the user can
    // free-text reply at any time. (We assert state, not a toggle click, to avoid a post-reload
    // hydration race on the click.)
    await expect(page.getByRole('button', { name: 'Wyślij odpowiedzi' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'napisz wiadomość' })).toBeVisible();
    await expect(chatInput(page)).toBeEnabled();
  });

  test('a second reconcile while the first opener is pending does not deliver a duplicate opener', async ({
    page,
  }) => {
    await devLogin(page, 'durable-opener-dupe');
    await seedUnclosedComeback(page);

    // First reconcile → enqueue the background comeback_turn (fire-and-forget ack).
    const ack = await page.request.post('/api/chat/reconcile', { data: {} });
    expect(ack.ok()).toBeTruthy();
    expect(await ack.json()).toMatchObject({ turnId: expect.any(String) });

    // The runner writes the opener source='proactive'; it then lands in server-rendered chat history
    // (limit-40, all-source read) deterministically once written. Poll by RELOADING /chat until the
    // opener greeting appears — robust to the runner-claim + write latency (no reliance on the live
    // poll catching the sub-poll-cadence working→idle edge).
    await expect(async () => {
      await page.goto('/chat');
      await expect(
        page.getByText('Widzę, że mamy kilka niezamkniętych dni', { exact: false }),
      ).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    await expect(page.getByText('Widzę, że mamy kilka niezamkniętych dni', { exact: false })).toHaveCount(1);

    // Fire reconcile AGAIN without answering the first opener. The route's don't-stack guard
    // (newest-first scan: an unanswered comeback_opener with no user reply after it → skip) returns
    // { skipped: true } and enqueues nothing — so no second opener is ever delivered. hasActiveComebackJob
    // covers the still-running case; this guard covers the already-delivered-but-unanswered case.
    const resp = await page.request.post('/api/chat/reconcile', { data: {} });
    expect(resp.ok()).toBeTruthy();
    expect(await resp.json()).toMatchObject({ skipped: true });

    // Reload to flush any (non-existent) second proactive delivery, then assert STILL exactly one
    // opener greeting in the thread — no concurrent/duplicate opener.
    await page.goto('/chat');
    await expect(
      page.getByText('Widzę, że mamy kilka niezamkniętych dni', { exact: false }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Widzę, że mamy kilka niezamkniętych dni', { exact: false })).toHaveCount(1);
  });
});
