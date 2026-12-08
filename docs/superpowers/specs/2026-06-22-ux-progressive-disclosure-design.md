# UX progressive disclosure & first-run polish — design

**Date:** 2026-06-22
**Status:** approved, implementing
**Scope:** Four UX refinements that stop the app front-loading features on first contact and
instead reveal them at the moment they become relevant: (A) the comeback banner stops
promising "I'll create today's plan" when a plan may already exist; (B) the trainer steers
toward forms with suggested answers instead of free-text questions; (C) a single in-chat
**CTA-card** mechanism replaces the always-on install banner and surfaces the install prompt
*and* the notifications opt-in at committed moments — install after the first closed day,
notifications after the first missed-day comeback.

## Why

The user's first-run experience shows everything up front: an "install app" banner on every
page (including desktop, where it's mobile-only by intent), notifications buried in a settings
page nobody visits, and onboarding forms that ask open free-text questions when a few tap-able
options would be faster. The fix is **progressive disclosure** — show each capability once the
user has demonstrated enough commitment for it to be welcome rather than noise.

Two facts from the codebase shape the design:

1. **Forward planning happens only in `close_day`** (its step 5 calls `add_plan_item` for the
   next day). If a day is missed, `close_day` never runs, so *today usually has no plan* when
   the comeback banner shows — but it sometimes does. The banner must be correct either way.
2. **Proactive trainer messages come only from `close_day`** (`chat_messages.source =
   'proactive'`). So "user received ≥1 proactive message" ⟺ "user finished and reviewed ≥1
   day" — a single clean commitment signal, no separate "first session" check needed.

### Core architectural principle for Feature C

**The server stamps the *anchor*; the client renders the *control*.**

- The **server** decides *which message* hosts a CTA, gated only on facts it actually knows
  (a durable mute flag; for notifications, whether a push subscription already exists). It sets
  `chat_messages.metadata.cta`.
- The **client** decides whether to *actually render* the interactive control, gated on live
  device capability (installable? running standalone? push supported? mobile?).

This split is what makes install robust without the server ever knowing install state (it
can't — there is no server-visible "is installed" signal, and a browser tab can't reliably
know either). Desktop users, already-installed users, and unsupported browsers simply render
nothing; the metadata is inert. Install therefore needs **no** server-side tracking or re-nag
logic — the card and the menu entry self-suppress once `beforeinstallprompt` stops firing.

---

## Feature A — Comeback banner: conditional plan copy

**Item 1.** `src/ui/today/UnclosedDaysBanner.tsx` + `messages/pl.json` (`Today.unclosedSubtitle`,
line ~210) + `src/app/(app)/today/page.tsx` + `src/ui/today/TodayClient.tsx`.

Today the `unclosed*` variant hardcodes the tail "— ułożę plan na dziś" (I'll create a plan for
today). When a plan for today already exists this reads wrong; when it doesn't, the current
text is fine. (The `resume*` variant is already action-neutral — leave it.)

**Change:** thread a `todayHasPlan: boolean` from the page (which already loads today's plan
items) through `TodayClient` into `UnclosedDaysBanner`, and use an ICU `select` in the one
existing key so a single string covers both cases:

```
"unclosedSubtitle": "Masz {count, plural, one {# niezamknięty dzień} few {# niezamknięte dni} many {# niezamkniętych dni} other {# niezamkniętych dni}} od {date}. Opowiedz mi, co się działo — {hasPlan, select, true {dopasuję dzisiejszy plan} other {ułożę plan na dziś}}."
```

No agent-side change: the reconcile prompt already says "populating today if it is empty"
(`system.en.md:108`), so behavior is correct; only the banner's promise was overstated.

---

## Feature B — Trainer prefers suggested-answer forms

**Item 4.** Prompt-only: `src/server/agent/prompts/system.en.md`. The UI already renders
`single_select` / `multi_select` options plus an expandable "+ dodaj notatkę" free-text note
per choice question (`src/ui/chat/StructuredForm.tsx`) — no UI or type changes.

The prompt currently says "use structured forms for typed questions" and "open-ended →
`text` field" but never tells the agent to *prefer a few suggested options + a note
escape-hatch over a free-text question*. Add that steer in three places:

1. **Operating principle 2** (`~line 112`): when a question's likely answers are a small known
   set, use `single_select`/`multi_select` with those options **and** a `note` for the
   unexpected case — rather than a bare `text` field. Reserve `text`/`multiline` for genuinely
   open answers (goal vision, training history, injuries) where enumerating options would be
   fake or constraining.
2. **Structured-forms section** (`~line 118–140`): add one line stating the same preference and
   noting every selection question may carry a `note`.
3. **Onboarding** (`~line 269–283`): the starter/clarifier forms should lean on suggested
   options (training days/week, equipment, experience level, constraints) so the user taps
   rather than types — consistent with the existing "fast time-to-value, ≤2 forms" clamp.

**Verification is manual** (LLM phrasing isn't unit-testable). Existing form tests
(`tests/server/agent/tools/send-message.test.ts`, `tests/server/agent/sse.test.ts`) must stay
green; the mock keyword paths are unaffected.

---

## Feature C — Unified in-chat CTA cards

**Items 2, 3a, 3b.** One mechanism, two triggers.

### C1 — CTA infrastructure

- **Message metadata.** Extend the chat-message `metadata` shape to allow an optional
  `cta: 'install_pwa' | 'enable_notifications'` (metadata is already jsonb and already carries
  `kind`/`form` for the comeback opener — `src/server/agent/tools/proactive-chat.ts`,
  `src/app/api/chat/reconcile/route.ts`). If a zod/TS type pins metadata, add the field there.
- **Renderer.** A new `'use client'` `CtaCard` under `src/ui/chat/`, rendered by the chat
  message renderer (`src/ui/chat/Message.tsx` / `ChatPanel.tsx`) whenever a message has
  `metadata.cta` **and** the client capability check for that kind passes. Renders nothing
  otherwise. Each card has a primary action and a quiet secondary "dismiss / nie przypominaj".
- **`isMobile()` helper.** New `src/lib/isMobile.ts` (client-only): UA test for
  Android/iPhone/iPad + iPadOS (`maxTouchPoints`), optionally AND `matchMedia('(pointer:
  coarse)')`. Reused by the install card and the account-menu install entry. (`isIosSafari()`
  already exists in `InstallHint.tsx`; lift the shared bits.)
- **Poller passes metadata.** `GET /api/chat/proactive` currently returns only
  `{ content, createdAt }`; include `metadata` (or at least `cta`) so the install CTA stamped
  on a proactive message renders when it arrives. The chat-history read already surfaces
  metadata (the comeback form renders from it), so reloads are covered.
- **Mute state.** Only **notifications** needs durable server mute (it re-offers across
  comebacks; the trigger runs server-side and must know "muted"). Add a nullable
  `notifyPromptMutedAt timestamp` column to **`user_state`** (`src/server/db/schema.ts`,
  migration via `pnpm db:generate`). `user_state` is the right home — it is system/UI state
  (already holds `selectedGoalId`), never touched by the LLM, so no `update_user_profile`
  merge hazard. A tiny route `POST /api/cta/mute { kind: 'enable_notifications' }` (auth-gated,
  Node runtime) sets it. **Install** uses the existing client `localStorage` dismiss only
  (it's offered once and has a permanent menu entry — see C2), so it needs no server flag.

### C2 — Install CTA (replaces the always-on banner)

- **Remove** `InstallHint` from `src/app/(app)/layout.tsx`. Keep `installPrompt.ts`
  (`beforeinstallprompt` capture + `promptInstall()`) and `ServiceWorkerRegister` untouched.
  Repurpose the existing iOS-instructions / Android-button rendering into the `CtaCard`
  install branch (or a small `InstallCardBody` it shares).
- **Trigger (server anchor).** In `proactive-chat.ts` `execute`, when persisting a proactive
  message, if it is the user's **first** proactive message (prior `source='proactive'` count
  for the user is 0), stamp `metadata.cta = 'install_pwa'`. No other gating server-side (it
  can't know install state).
- **Render (client control).** The install `CtaCard` shows only when: `isMobile()` **and**
  not `display-mode: standalone` **and** (Chromium: a deferred `beforeinstallprompt` is
  available → "Zainstaluj" button calling `promptInstall()`; iOS Safari: the Share → "Dodaj do
  ekranu początkowego" instructions) **and** not locally dismissed. Desktop / installed →
  renders nothing.
- **Permanent fallback.** Add a "Zainstaluj aplikację" item to `AccountMenu`
  (`src/ui/account/AccountMenu.tsx`), shown only when installable (same client gate, mobile),
  calling `promptInstall()` — the durable re-entry point, symmetric with notifications living
  permanently in Settings. (iOS: links to / shows the same install hint.)

### C3 — Notifications CTA

- **Reusable enable flow.** Extract the enable logic from
  `src/ui/notifications/NotificationsClient.tsx` (`serviceWorker.ready` →
  `Notification.requestPermission()` → `pushManager.subscribe` → `POST /api/push/subscribe`)
  into a shared `src/ui/notifications/enablePush.ts` (`enablePush(vapidPublicKey)` returning a
  typed result: `granted | denied | unsupported | needs_ios_install | error`). Refactor
  `NotificationsClient` to use it; the `CtaCard` notifications branch uses the same function.
  The VAPID public key reaches the card as a prop from the chat **server** page
  (`chat/page.tsx` → `ChatPanel` → `CtaCard`), mirroring how `notifications/page.tsx` passes it.
- **Trigger (server anchor).** In the chat route that handles a user reply
  (`src/app/api/chat/route.ts`), compute `listUnclosedDays(goalId, todayLocalIso())` **before**
  and **after** the agent run. If it went from `> 0` to `0` (the comeback was fully reconciled
  this turn) **and** VAPID is configured **and** `!userHasPushSubscription(userId)` **and**
  `user_state.notifyPromptMutedAt IS NULL`, stamp the persisted assistant recap message with
  `metadata.cta = 'enable_notifications'`. This re-offers on each comeback until the user
  enables or mutes.
- **Render (client control).** The notifications `CtaCard` shows only when push is supported
  and (iOS) running standalone and not already subscribed. Primary "Włącz powiadomienia" →
  `enablePush()`; on `granted`, swap to a confirmation that points to Settings to disable
  ("…możesz je wyłączyć w ustawieniach", linking `/notifications`). On `needs_ios_install`,
  show the iOS install hint instead of the button. Secondary "Nie przypominaj" → `POST
  /api/cta/mute`.

All new user-visible strings live in `messages/pl.json` (new `Cta` namespace; reuse existing
`Install` / `Notifications` strings where they fit). No hardcoded Polish in components.

---

## Data model changes

- **`user_state.notifyPromptMutedAt timestamp` (nullable)** — the only schema change. Migration
  generated via `pnpm db:generate`, applied on app boot. No new tables.
- **`chat_messages.metadata.cta`** — additive, within the existing jsonb column; no migration.

---

## Testing

- **A:** `UnclosedDaysBanner` unit — create-copy when `todayHasPlan=false`, adjust-copy when
  `true`; `resume*` variant unchanged. Optional e2e assertion on banner text.
- **B:** manual validation against real Gemini (onboarding leans on option forms; free-text
  reserved for open answers). Existing form/SSE tests stay green.
- **C1:** `isMobile()` unit (UA matrix). `CtaCard` unit — renders nothing without `metadata.cta`;
  install branch renders button when mobile+installable, iOS instructions for iOS UA, nothing on
  desktop/standalone; notifications branch renders enable button when supported+unsubscribed,
  nothing when subscribed, mute hides it. `POST /api/cta/mute` sets `notifyPromptMutedAt`.
  Poller returns `metadata`.
- **C2:** `proactive-chat` unit — stamps `cta:'install_pwa'` on the first proactive message
  only, not subsequent ones. `AccountMenu` shows the install entry only when installable.
- **C3:** `enablePush` unit (mock `navigator`/`serviceWorker`/`fetch` for each result).
  Chat-route trigger unit — stamps `cta:'enable_notifications'` exactly when unclosed `>0 → 0`
  AND unsubscribed AND not muted AND VAPID set; no stamp otherwise.
- **e2e** (`e2e/`, mock LLM): drive a comeback (mock `zamykasz dzień` / reconcile keywords) so
  the recap renders the notifications card; assert the card + "Włącz powiadomienia" button
  appear and that "Nie przypominaj" dismisses. As with the PWA spec, `beforeinstallprompt` and
  the OS permission prompt can't be triggered headlessly — those paths are unit-covered, not e2e.

## Acceptance

- Comeback banner reads "ułożę plan na dziś" when today is empty and "dopasuję dzisiejszy plan"
  when a plan exists.
- On desktop, no install prompt anywhere. On a committed mobile user (≥1 closed day), the first
  proactive message shows an install card; "Zainstaluj aplikację" also lives in the account menu.
- After a first missed-day comeback, the recap shows a "Włącz powiadomienia" card that enables
  push and then points to Settings; "Nie przypominaj" silences it permanently; an already-
  subscribed or muted user never sees it.
- Onboarding forms present tap-able options for the common questions, with a note escape hatch.

## Out of scope (YAGNI)

Server-side install-state tracking; re-offering install (once + menu entry is enough);
multi-device mute sync; push/install analytics; A/B of copy; a generic per-user feature-flags
table (one `user_state` column suffices); changing the notifications settings page beyond the
`enablePush` extraction; offline caching (already excluded by the PWA spec).

## Implementation order

1. **A** — banner conditional copy (independent, tiny).
2. **B** — forms prompt steer (independent, small; manual validation).
3. **C1** — CTA infrastructure: metadata.cta type, `CtaCard` shell, `isMobile()`,
   `user_state.notifyPromptMutedAt` + migration + `/api/cta/mute`, poller returns metadata.
4. **C2** — install CTA: remove layout banner, install card branch, account-menu entry,
   first-proactive trigger.
5. **C3** — notifications CTA: `enablePush` extraction, comeback trigger in the chat route,
   notifications card branch.
