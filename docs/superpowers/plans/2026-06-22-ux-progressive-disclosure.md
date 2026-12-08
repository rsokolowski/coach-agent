# UX Progressive Disclosure Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop front-loading features on first contact — fix the comeback-banner plan promise, steer the trainer toward suggested-answer forms, and replace the always-on install banner with a unified in-chat CTA-card mechanism that surfaces install (after first closed day) and notifications (after first missed-day comeback) at committed moments.

**Architecture:** Server stamps a CTA *anchor* on a chat message (`metadata.cta`), gated only on facts it knows (mute flag, subscription state); the client decides whether to *render the control*, gated on live device capability (installable / standalone / push-supported / mobile). Install needs no server tracking (localStorage dismiss + a permanent account-menu entry); notifications re-offer across comebacks until enabled or muted (one `user_state` column).

**Tech Stack:** Next.js 16 (App Router, React 19), TypeScript strict, Drizzle ORM/Postgres, next-intl (pl), Tailwind v4 + shadcn (Base UI), Vitest + Testing Library, Playwright. Web Push (`web-push`, VAPID).

**Spec:** `docs/superpowers/specs/2026-06-22-ux-progressive-disclosure-design.md`

---

## Conventions for every task

- Run unit tests host-side: `pnpm test <path>` (single file) or `pnpm test` (all). Typecheck: `pnpm exec tsc --noEmit`. Lint: `pnpm lint`.
- All user-visible Polish lives in `messages/pl.json` — never hardcode Polish in components.
- `@/...` imports always. Server-only code under `src/server/` must not be imported by client components.
- Commit after each task with the project's scoped-prefix style. End every commit message with:
  `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`
- shadcn radio/checkbox render a visible role element AND a hidden input — use `aria-labelledby`/`id` in tests, not `<Label htmlFor>` (see `StructuredForm.tsx`).

---

## Task 1: Feature A — comeback banner conditional plan copy

**Files:**
- Modify: `messages/pl.json` (`Today.unclosedSubtitle`)
- Modify: `src/ui/today/UnclosedDaysBanner.tsx`
- Modify: `src/ui/today/TodayClient.tsx`
- Modify: `src/app/(app)/today/page.tsx`
- Test: `tests/ui/today/UnclosedDaysBanner.test.tsx` (create if absent)

- [ ] **Step 1: Read the current shape.** Read `UnclosedDaysBanner.tsx`, `TodayClient.tsx` (around lines 100–120 where the banner renders), and `today/page.tsx` (around lines 22–49 where `unclosedCount`/`unclosedEarliestLabel` are computed and today's plan items are loaded). Confirm how `count`/`date` already flow to the banner — you will add `todayHasPlan` along the same path.

- [ ] **Step 2: Write the failing test.** Render `UnclosedDaysBanner` (the `unclosed`, non-`resumed` variant) with a next-intl provider and assert the tail copy switches on `todayHasPlan`.

```tsx
// tests/ui/today/UnclosedDaysBanner.test.tsx
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { UnclosedDaysBanner } from '@/ui/today/UnclosedDaysBanner';

function renderBanner(props: Partial<React.ComponentProps<typeof UnclosedDaysBanner>> = {}) {
  return render(
    <NextIntlClientProvider locale="pl" messages={messages}>
      <UnclosedDaysBanner count={1} earliestLabel="21 czerwca" resumed={false} todayHasPlan={false} {...props} />
    </NextIntlClientProvider>,
  );
}

it('promises to create today plan when none exists', () => {
  renderBanner({ todayHasPlan: false });
  expect(screen.getByText(/ułożę plan na dziś/)).toBeInTheDocument();
});

it('promises to adjust today plan when one exists', () => {
  renderBanner({ todayHasPlan: true });
  expect(screen.getByText(/dopasuję dzisiejszy plan/)).toBeInTheDocument();
});
```

Match the banner's actual prop names from Step 1 (rename `earliestLabel`/`count` if the component differs).

- [ ] **Step 3: Run it, expect FAIL** (`pnpm test tests/ui/today/UnclosedDaysBanner.test.tsx`) — fails because `todayHasPlan` isn't a prop and the string lacks the `select`.

- [ ] **Step 4: Update the i18n string** to an ICU `select` on `hasPlan` (keep the existing plural for `count`):

```json
"unclosedSubtitle": "Masz {count, plural, one {# niezamknięty dzień} few {# niezamknięte dni} many {# niezamkniętych dni} other {# niezamkniętych dni}} od {date}. Opowiedz mi, co się działo — {hasPlan, select, true {dopasuję dzisiejszy plan} other {ułożę plan na dziś}}."
```

- [ ] **Step 5: Thread the prop.** Add `todayHasPlan: boolean` to `UnclosedDaysBanner`'s props; pass `hasPlan={String(todayHasPlan)}` (next-intl `select` keys are strings) into `t('unclosedSubtitle', { count, date: earliestLabel, hasPlan: String(todayHasPlan) })`. In `TodayClient.tsx` add `todayHasPlan` to its props and forward it to the banner. In `today/page.tsx` compute `const todayHasPlan = todaysPlanItems.length > 0` (use whatever variable already holds today's plan items) and pass it to `TodayClient`.

- [ ] **Step 6: Run tests, expect PASS.** Then `pnpm exec tsc --noEmit`.

- [ ] **Step 7: Commit.**
```bash
git add -A && git commit -m "ui(today): conditional comeback-banner plan copy (create vs adjust)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 2: Feature B — steer the trainer toward suggested-answer forms

**Files:**
- Modify: `src/server/agent/prompts/system.en.md`

Prompt-only; no automated test (LLM phrasing isn't unit-testable). Existing form/SSE tests must stay green.

- [ ] **Step 1: Read** `system.en.md` operating-principle 2 (~line 112), the "Structured forms" section (~lines 118–140), and the Onboarding section (~lines 269–283).

- [ ] **Step 2: Edit operating-principle 2** — after the existing sentence about open-ended → `text`, add:

> When a question's likely answers are a small known set, ask it as `single_select`/`multi_select` with those options **and** an optional `note` for the unexpected case — don't make the user type what they could tap. Reserve `text`/`multiline` for genuinely open answers (goal vision, training history, injuries) where enumerating options would be fake or constraining.

- [ ] **Step 3: Edit the Structured-forms section** — add one line:

> Prefer choice questions with a few well-chosen options over free-text; every selection question may carry a `note` (the UI renders "+ dodaj notatkę"), which is your escape hatch for answers the options don't cover.

- [ ] **Step 4: Edit the Onboarding section** — add:

> Lean on suggested options for the common onboarding questions (training days/week, equipment access, experience level, hard constraints) so the user taps rather than types — this is the premise of the app. Keep the ≤2-form clamp; use `text`/`multiline` only for the goal vision and anything genuinely open.

- [ ] **Step 5: Verify nothing else broke.** `pnpm test tests/server/agent` and `pnpm exec tsc --noEmit`. (Manual end-to-end validation against real Gemini is tracked separately — note it in the PR.)

- [ ] **Step 6: Commit.**
```bash
git add -A && git commit -m "agent: steer trainer toward suggested-answer forms with note escape hatch

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 3: C1a — `isMobile()` client helper

**Files:**
- Create: `src/lib/isMobile.ts`
- Test: `tests/lib/isMobile.test.ts`

- [ ] **Step 1: Write the failing test.**

```ts
// tests/lib/isMobile.test.ts
import { isMobileUA } from '@/lib/isMobile';

const cases: [string, number, boolean][] = [
  ['Mozilla/5.0 (Linux; Android 14; Pixel 8) ... Chrome/124 Mobile Safari/537.36', 5, true],
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) ... Mobile/15E', 5, true],
  ['Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) ... Mobile/15E', 5, true],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ... Safari/605', 5, true],   // iPadOS desktop-mode: touch points > 1
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ... Chrome/124 Safari/537', 0, false], // real desktop
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... Chrome/124 Safari/537', 0, false],
];

it.each(cases)('isMobileUA(%s, maxTouchPoints=%i) === %s', (ua, mtp, expected) => {
  expect(isMobileUA(ua, mtp)).toBe(expected);
});
```

- [ ] **Step 2: Run it, expect FAIL** (`pnpm test tests/lib/isMobile.test.ts`).

- [ ] **Step 3: Implement.**

```ts
// src/lib/isMobile.ts
/** Pure, testable UA check. iPadOS in desktop mode reports a Macintosh UA with maxTouchPoints > 1. */
export function isMobileUA(ua: string, maxTouchPoints: number): boolean {
  if (/android|iphone|ipod|ipad/i.test(ua)) return true;
  if (/macintosh/i.test(ua) && maxTouchPoints > 1) return true; // iPadOS desktop mode
  return false;
}

/** Browser-side convenience. Guarded for SSR — callers must already be client-only. */
export function isMobile(): boolean {
  if (typeof navigator === 'undefined') return false;
  return isMobileUA(navigator.userAgent, navigator.maxTouchPoints ?? 0);
}
```

- [ ] **Step 4: Run tests, expect PASS.** Then `pnpm exec tsc --noEmit`.

- [ ] **Step 5: Commit.**
```bash
git add -A && git commit -m "lib: add isMobile UA helper for mobile-only PWA affordances

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 4: C1b — `user_state.notifyPromptMutedAt` + `/api/cta/mute`

**Files:**
- Modify: `src/server/db/schema.ts` (`user_state`, ~lines 150–156)
- Generate: `drizzle/NNNN_*.sql` (via `pnpm db:generate`)
- Modify: `src/server/db/queries.ts` (add mute read + setter)
- Create: `src/app/api/cta/mute/route.ts`
- Test: `tests/server/api/cta-mute.test.ts`

- [ ] **Step 1: Add the column** to the `userState` table definition in `schema.ts`:
```ts
notifyPromptMutedAt: timestamp('notify_prompt_muted_at'),
```

- [ ] **Step 2: Generate the migration.** `pnpm db:generate`. Inspect the new SQL in `drizzle/` — it must be a single `ALTER TABLE "user_state" ADD COLUMN "notify_prompt_muted_at" timestamp;`. Commit the generated file with this task.

- [ ] **Step 3: Add queries** to `queries.ts` (follow the existing `user_state` access pattern — there is already a getter/upsert for `selectedGoalId`):
```ts
export async function isNotifyPromptMuted(userId: string): Promise<boolean> {
  const row = await db.query.userState.findFirst({
    where: eq(userState.userId, userId),
    columns: { notifyPromptMutedAt: true },
  });
  return row?.notifyPromptMutedAt != null;
}

export async function muteNotifyPrompt(userId: string, at: Date): Promise<void> {
  await db.insert(userState).values({ userId, notifyPromptMutedAt: at })
    .onConflictDoUpdate({ target: userState.userId, set: { notifyPromptMutedAt: at, updatedAt: at } });
}
```
Match the actual import names/`onConflict` shape already used for `user_state` in this file.

- [ ] **Step 4: Write the failing test** for the route (mock auth + db client at the module boundary, per `tests/server/agent/loop.test.ts` style):
```ts
// tests/server/api/cta-mute.test.ts
// mock '@/server/auth' to return a session userId, mock '@/server/db/queries' muteNotifyPrompt
// POST { kind: 'enable_notifications' } -> 200 and muteNotifyPrompt called with that userId
// POST { kind: 'install_pwa' } -> 400 (install has no server mute)
// unauthenticated -> 401
```
Write the three assertions concretely against the route handler.

- [ ] **Step 5: Run it, expect FAIL.**

- [ ] **Step 6: Implement the route** (Node runtime; reuse the project's auth helper used by other `/api/*` routes):
```ts
// src/app/api/cta/mute/route.ts
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { muteNotifyPrompt } from '@/server/db/queries';

export const runtime = 'nodejs';

const Body = z.object({ kind: z.literal('enable_notifications') });

export async function POST(req: Request) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  await muteNotifyPrompt(userId, new Date());
  return NextResponse.json({ ok: true });
}
```
Confirm the real auth accessor (e.g. `auth()` vs a `getSessionUser()` helper) by reading a neighboring route such as `src/app/api/push/subscribe/route.ts`.

- [ ] **Step 7: Run tests, expect PASS.** `pnpm exec tsc --noEmit`.

- [ ] **Step 8: Commit.**
```bash
git add -A && git commit -m "db,api: add notifyPromptMutedAt + /api/cta/mute for notification opt-out

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 5: C1c — `metadata.cta` type + poller returns metadata

**Files:**
- Modify: the chat-message metadata type (find it: grep `comeback_opener` / `metadata` in `src/server/agent/types.ts`, `src/app/api/chat/reconcile/route.ts`, `src/server/db/schema.ts`)
- Modify: `src/app/api/chat/proactive/route.ts` (~lines 33–57) + its query in `queries.ts`
- Test: `tests/server/api/proactive-metadata.test.ts` (or extend an existing proactive test)

- [ ] **Step 1: Locate the metadata type.** Find where `metadata.kind`/`metadata.form` is typed for chat messages. Add an optional field:
```ts
cta?: 'install_pwa' | 'enable_notifications';
```
If metadata is currently an untyped `jsonb`/`Record`, introduce a small exported `ChatMessageMetadata` type next to the existing `kind`/`form` usage and use it where the reconcile route and proactive tool build metadata.

- [ ] **Step 2: Write the failing test** — the proactive poller must return `metadata` (or at least `cta`) alongside `content`/`createdAt`. Mock the proactive query to return a row with `metadata: { cta: 'install_pwa' }` and assert the JSON response includes it.

- [ ] **Step 3: Run it, expect FAIL.**

- [ ] **Step 4: Implement.** In the proactive query (`queries.ts`, near `countUnreadProactive`/the existing proactive fetch ~lines 446–465), add `metadata: chatMessages.metadata` to the selected columns. In `proactive/route.ts`, include `metadata` (or `cta: m.metadata?.cta`) in each returned message object.

- [ ] **Step 5: Run tests, expect PASS.** `pnpm exec tsc --noEmit`.

- [ ] **Step 6: Commit.**
```bash
git add -A && git commit -m "chat: type metadata.cta and surface it through the proactive poller

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 6: C1d — `CtaCard` shell + chat wiring

**Files:**
- Create: `src/ui/chat/CtaCard.tsx`
- Modify: `src/ui/chat/Message.tsx` (and/or `ChatPanel.tsx`) to render it under a message
- Modify: `messages/pl.json` (new `Cta` namespace)
- Test: `tests/ui/chat/CtaCard.test.tsx`

This task builds the inert shell only; the install/notifications branches land in Tasks 7 and 11.

- [ ] **Step 1: Read** `Message.tsx`/`ChatPanel.tsx` to see how an assistant message and its `metadata.form` (StructuredForm) are rendered — render the `CtaCard` in the same place, reading `metadata.cta`.

- [ ] **Step 2: Add strings** to `messages/pl.json`:
```json
"Cta": {
  "installTitle": "Dodaj Trenera do ekranu początkowego",
  "installButton": "Zainstaluj",
  "installIos": "Zainstaluj: dotknij ikony Udostępnij na dole, a potem „Dodaj do ekranu początkowego”.",
  "notifyTitle": "Chcesz, żebym przypominał Ci o treningu?",
  "notifyButton": "Włącz powiadomienia",
  "notifyEnabled": "Powiadomienia włączone — możesz je wyłączyć w ustawieniach.",
  "notifyIosInstall": "Najpierw dodaj aplikację do ekranu głównego, aby włączyć powiadomienia.",
  "dismiss": "Nie przypominaj"
}
```

- [ ] **Step 3: Write the failing test** — shell renders nothing for an unknown/absent cta:
```tsx
// tests/ui/chat/CtaCard.test.tsx
import { render } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { CtaCard } from '@/ui/chat/CtaCard';

it('renders nothing when there is no cta', () => {
  const { container } = render(
    <NextIntlClientProvider locale="pl" messages={messages}>
      <CtaCard cta={undefined} vapidPublicKey="" />
    </NextIntlClientProvider>,
  );
  expect(container).toBeEmptyDOMElement();
});
```

- [ ] **Step 4: Run it, expect FAIL.**

- [ ] **Step 5: Implement the shell.**
```tsx
// src/ui/chat/CtaCard.tsx
'use client';
import { useIsClient } from '@/lib/useIsClient';

export type CtaKind = 'install_pwa' | 'enable_notifications';

export function CtaCard({ cta, vapidPublicKey }: { cta?: CtaKind; vapidPublicKey: string }) {
  const isClient = useIsClient();
  if (!isClient || !cta) return null;
  // install branch -> Task 7; notifications branch -> Task 11
  return null;
}
```
Wire it into the message renderer: where the form renders, add `<CtaCard cta={message.metadata?.cta} vapidPublicKey={vapidPublicKey} />`. Thread `vapidPublicKey` down from the chat page (it is passed in Task 11; for now pass `""` from the call site and add the prop to the panel so the type exists).

- [ ] **Step 6: Run tests, expect PASS.** `pnpm exec tsc --noEmit`, `pnpm lint`.

- [ ] **Step 7: Commit.**
```bash
git add -A && git commit -m "chat: add inert CtaCard shell + Cta strings, wire into message renderer

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 7: C2a — install CTA branch + remove the always-on banner

**Files:**
- Modify: `src/ui/chat/CtaCard.tsx` (install branch)
- Modify: `src/ui/pwa/InstallHint.tsx` (extract reusable bits) and `src/ui/pwa/installPrompt.ts` (export a capability check if needed)
- Modify: `src/app/(app)/layout.tsx` (remove `<InstallHint />`, ~line 69)
- Test: `tests/ui/chat/CtaCard.install.test.tsx`

- [ ] **Step 1: Read** `InstallHint.tsx` (lines 13–106) and `installPrompt.ts`. Identify: `isStandalone()`, `isIosSafari()`, the `localStorage` dismiss (`pwa-install-hint-dismissed`), and how the deferred `beforeinstallprompt` is exposed (a subscribe/getter in `installPrompt.ts`). Export whatever the card needs (e.g. `hasDeferredPrompt()`, `promptInstall()`, `onInstallChange()`), keeping `InstallHint`'s logic intact for reuse or lifting the shared helpers into `installPrompt.ts`.

- [ ] **Step 2: Write failing tests** for the install branch (mock `@/lib/isMobile`, `installPrompt` capability getters, `matchMedia`):
```tsx
// renders "Zainstaluj" button when mobile + deferred prompt available + not standalone + not dismissed
// renders iOS instructions text when iOS Safari (no deferred prompt)
// renders nothing when isMobile() === false (desktop)
// renders nothing when standalone (already installed)
```
Write each as a concrete `it(...)` mocking the inputs.

- [ ] **Step 3: Run, expect FAIL.**

- [ ] **Step 4: Implement the install branch** in `CtaCard` (gate exactly per spec): `isMobile()` AND `!isStandalone()` AND not locally dismissed AND (`hasDeferredPrompt()` → render the `Cta.installButton` calling `promptInstall()`; else if `isIosSafari()` → render `Cta.installIos`; else render nothing). Dismiss (the existing localStorage key) hides it.

- [ ] **Step 5: Remove `<InstallHint />`** from `(app)/layout.tsx`. Keep `ServiceWorkerRegister` and the `beforeinstallprompt` capture mounted. (Leave `InstallHint.tsx` in the tree only if its exported helpers are imported; otherwise delete it and move helpers into `installPrompt.ts`.)

- [ ] **Step 6: Run all tests** (`pnpm test`), `pnpm exec tsc --noEmit`, `pnpm lint`. Update/remove any existing `InstallHint` layout test that assumed the banner.

- [ ] **Step 7: Commit.**
```bash
git add -A && git commit -m "pwa: move install prompt into in-chat CtaCard, drop always-on layout banner

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 8: C2b — stamp install CTA on the first proactive message

**Files:**
- Modify: `src/server/agent/tools/proactive-chat.ts` (~line 39, the `chat_messages` insert)
- Modify: `src/server/db/queries.ts` (a "count prior proactive for user" helper if none exists)
- Test: `tests/server/agent/tools/proactive-chat.test.ts` (extend or create)

- [ ] **Step 1: Write the failing test** — mock the db client; assert the inserted row has `metadata.cta === 'install_pwa'` when the user has zero prior proactive messages, and `metadata.cta` undefined when they have ≥1.

- [ ] **Step 2: Run, expect FAIL.**

- [ ] **Step 3: Implement.** In `proactive-chat.ts` `execute`, before inserting, count existing `source='proactive'` rows for the user (add `countProactiveForUser(userId)` to `queries.ts` if absent — `EXISTS`/`count` on `chat_messages WHERE user_id=? AND source='proactive'`). If the count is 0, set `metadata: { ...existingMetadata, cta: 'install_pwa' }` on the insert. No other server gate (the client decides whether to render).

- [ ] **Step 4: Run tests, expect PASS.** `pnpm exec tsc --noEmit`.

- [ ] **Step 5: Commit.**
```bash
git add -A && git commit -m "agent: stamp install CTA on the user's first proactive message

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 9: C2c — permanent "Install app" account-menu entry

**Files:**
- Modify: `src/ui/account/AccountMenu.tsx` (~lines 104–111, near the `/notifications` link)
- Modify: `messages/pl.json` (`Account` namespace — add `install`)
- Test: `tests/ui/account/AccountMenu.test.tsx` (extend or create)

- [ ] **Step 1: Add string** `"Account": { ..., "install": "Zainstaluj aplikację" }`.

- [ ] **Step 2: Write the failing test** — mock `@/lib/isMobile` and the install capability getter; assert the install menu item renders when installable+mobile and is absent on desktop.

- [ ] **Step 3: Run, expect FAIL.**

- [ ] **Step 4: Implement.** Add a menu item (icon: lucide `Download` or `Share`), shown only when `isMobile()` AND (`hasDeferredPrompt()` OR `isIosSafari()`) AND `!isStandalone()`. On click: `promptInstall()` (Android) or surface the iOS hint. Because `AccountMenu` is client, gate visibility with `useIsClient()` to avoid hydration mismatch.

- [ ] **Step 5: Run tests, expect PASS.** `pnpm exec tsc --noEmit`, `pnpm lint`.

- [ ] **Step 6: Commit.**
```bash
git add -A && git commit -m "ui(account): permanent mobile install entry in the account menu

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 10: C3a — extract reusable `enablePush()`

**Files:**
- Create: `src/ui/notifications/enablePush.ts`
- Modify: `src/ui/notifications/NotificationsClient.tsx` (use the extracted fn)
- Test: `tests/ui/notifications/enablePush.test.ts`

- [ ] **Step 1: Read** `NotificationsClient.tsx` lines 7–95 (feature detection, iOS-needs-install, enable flow, disable flow). The extraction must preserve current behavior.

- [ ] **Step 2: Write failing tests** (mock `navigator.serviceWorker`, `window.Notification`, `PushManager`, `fetch`):
```ts
// enablePush returns 'unsupported' when serviceWorker/PushManager/Notification missing
// returns 'needs_ios_install' on iOS Safari not in standalone
// returns 'denied' when Notification.requestPermission resolves 'denied'
// returns 'granted' and POSTs the subscription to /api/push/subscribe on success
```

- [ ] **Step 3: Run, expect FAIL.**

- [ ] **Step 4: Implement** `enablePush(vapidPublicKey: string): Promise<'granted'|'denied'|'unsupported'|'needs_ios_install'|'error'>`, moving the exact logic out of `NotificationsClient` (reuse its existing `needsIosInstall()` and the base64→Uint8Array VAPID key conversion). Also export `disablePush(): Promise<void>` for symmetry. Then refactor `NotificationsClient` to call these (no behavior change).

- [ ] **Step 5: Run tests, expect PASS** — including the existing notifications tests. `pnpm exec tsc --noEmit`.

- [ ] **Step 6: Commit.**
```bash
git add -A && git commit -m "notifications: extract reusable enablePush/disablePush from NotificationsClient

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 11: C3b — notifications CTA branch + VAPID prop threading

**Files:**
- Modify: `src/ui/chat/CtaCard.tsx` (notifications branch)
- Modify: `src/app/(app)/chat/page.tsx` (pass `vapidPublicKey` to the panel)
- Modify: `src/ui/chat/ChatPanel.tsx` (accept + forward `vapidPublicKey`)
- Test: `tests/ui/chat/CtaCard.notify.test.tsx`

- [ ] **Step 1: Thread VAPID.** In `chat/page.tsx` (server), read the key via the same helper the notifications page uses (`getVapidPublicKey()` from `@/server/notifications/webpush`) and pass `vapidPublicKey` to `ChatPanel`; `ChatPanel` forwards it to the message renderer / `CtaCard`. (Removes the temporary `""` from Task 6.)

- [ ] **Step 2: Write failing tests** (mock `enablePush`, `@/lib/isMobile`, push-support detection, `pushManager.getSubscription`):
```tsx
// renders "Włącz powiadomienia" when push supported + not subscribed (+ standalone on iOS)
// clicking it calls enablePush(vapidPublicKey); on 'granted' shows Cta.notifyEnabled with a Settings link
// renders nothing when already subscribed
// "Nie przypominaj" POSTs /api/cta/mute { kind: 'enable_notifications' } and hides the card
```

- [ ] **Step 3: Run, expect FAIL.**

- [ ] **Step 4: Implement the notifications branch.** Gate: push supported AND not already subscribed (`(await registration.pushManager.getSubscription()) == null`) AND (non-iOS OR standalone). Primary button → `enablePush(vapidPublicKey)`: on `granted` show `Cta.notifyEnabled` + a link to `/notifications`; on `needs_ios_install` show `Cta.notifyIosInstall`; on `denied`/`error` show a retry/blocked message (reuse `Notifications.denied`/`Notifications.error`). Secondary `Cta.dismiss` → `fetch('/api/cta/mute', { method: 'POST', body: JSON.stringify({ kind: 'enable_notifications' }) })`, then hide.

- [ ] **Step 5: Run tests, expect PASS.** `pnpm exec tsc --noEmit`, `pnpm lint`.

- [ ] **Step 6: Commit.**
```bash
git add -A && git commit -m "chat: notifications opt-in CtaCard branch wired to enablePush + mute

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 12: C3c — stamp notifications CTA when a comeback is fully reconciled

**Files:**
- Modify: `src/app/api/chat/route.ts` (the user-reply handler + assistant-message insert)
- Test: `tests/server/api/chat-notify-cta.test.ts` (or extend the existing chat-route test)

- [ ] **Step 1: Read** `api/chat/route.ts` to find: where the active goal + `todayLocalIso()` are resolved, where `runAgent` is invoked, and where the assistant message is persisted (the `chatMessages` insert). The trigger wraps the agent run with a before/after unclosed count.

- [ ] **Step 2: Write the failing test** — mock `listUnclosedDays`, `vapidConfigured`, `userHasPushSubscription`, `isNotifyPromptMuted`, and the db insert. Assert the persisted assistant message gets `metadata.cta = 'enable_notifications'` exactly when: unclosed `before > 0`, `after === 0`, VAPID configured, not subscribed, not muted. Assert NO stamp when any condition fails (subscribed; muted; `before === 0`; `after > 0`).

- [ ] **Step 3: Run, expect FAIL.**

- [ ] **Step 4: Implement.**
```ts
// inside the user-reply handler, around the existing runAgent call:
const todayIso = todayLocalIso();
const unclosedBefore = (await listUnclosedDays(activeGoalId, todayIso)).length;
// ... existing agent run + collect finalText/finalForm ...
let cta: 'enable_notifications' | undefined;
if (unclosedBefore > 0) {
  const unclosedAfter = (await listUnclosedDays(activeGoalId, todayIso)).length;
  if (unclosedAfter === 0 && vapidConfigured()
      && !(await userHasPushSubscription(userId))
      && !(await isNotifyPromptMuted(userId))) {
    cta = 'enable_notifications';
  }
}
// merge cta into the metadata of the assistant-message insert:
//   metadata: { ...(form ? { form } : {}), ...(cta ? { cta } : {}) }
```
Use the route's actual variable names. `vapidConfigured`/`getVapidPublicKey` are in `@/server/notifications/webpush`; `userHasPushSubscription` is in `queries.ts`.

- [ ] **Step 5: Run tests, expect PASS.** `pnpm exec tsc --noEmit`.

- [ ] **Step 6: Commit.**
```bash
git add -A && git commit -m "chat: offer notifications after a fully-reconciled comeback (gated, re-offerable)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 13: e2e + full verification

**Files:**
- Modify: `e2e/walkthrough.spec.ts`

- [ ] **Step 1: Read** `e2e/walkthrough.spec.ts` and the mock dispatcher `src/server/llm/providers/mock.ts` to see how a comeback/close-day is driven (keywords `zamykasz dzień`, reconcile). Confirm how to get a fresh user to a state with unclosed days `>0 → 0` in one reply under the mock.

- [ ] **Step 2: Add an e2e** that drives a comeback reconcile to completion and asserts the notifications CtaCard ("Włącz powiadomienia") appears on the recap, and that "Nie przypominaj" dismisses it. (Do NOT assert the OS permission prompt or `beforeinstallprompt` — unreachable headlessly, covered by unit tests, same caveat as the PWA spec.)

- [ ] **Step 3: Run e2e.** `pnpm test:e2e` (self-contained: ephemeral Postgres + mock LLM; does not touch the :3000 play stack).

- [ ] **Step 4: Full gate.** `pnpm test` (all unit), `pnpm exec tsc --noEmit`, `pnpm lint`, `pnpm build`. All green.

- [ ] **Step 5: Commit.**
```bash
git add -A && git commit -m "test(e2e): notifications CtaCard appears after a comeback reconcile

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Final review (after Task 13)

- Run `/code-review` (medium; high if the diff is large) on the full branch diff; address critical/major findings and re-run.
- Re-run `pnpm test` + `pnpm test:e2e` after any review fixes.
- Update the roadmap (`docs/superpowers/plans/00-roadmap.md`) if this closes/advances a tracked item.
- Manual validation of Feature B (suggested-answer forms) against real Gemini before deploy — note results in the PR.
