# Missed-Report Push Nag — design

**Status:** approved design, pending implementation
**Date:** 2026-06-20
**Author:** brainstormed with the user (n=1 owner)

## 1. Summary

Send a Web Push notification to the user's phone (Android + iPhone) when they
**miss reporting a planned training**. The notification fires the day *after* the
missed training and, if still unreported, once more the next morning ("ping +
one follow-up"). The notification text is written in the coach's voice by a
lightweight, no-tools LLM call, with a static Polish fallback.

This is delivered as **Web Push on top of the existing installable PWA** — no
native app, no App Store/Play Store, no FCM/APNs developer accounts, no new
always-on service. It reuses the in-process job runner for scheduling and the
existing LLM cost/budget plumbing.

## 2. Goals / non-goals

**Goals**

- Notify the user on their phone's lock screen when a planned training went
  unreported, nudging them back to log (or skip / close) the day.
- Work on Android (Chrome) and iPhone (installed PWA, iOS 16.4+).
- Coach-voice copy, cheap (≤ 2 LLM calls/day/user), with a guaranteed fallback.
- Per-user opt-in via a small settings page; nothing fires without explicit
  permission.
- Fit the project philosophy: single VM, no new infra, minimal new layers.

**Non-goals (v1)**

- No native app / push providers beyond standard Web Push (VAPID).
- No per-user configurable nag times or quiet hours (fixed 20:00 / 08:00
  Europe/Warsaw). A future enhancement, not now.
- No general notification center / in-app notification inbox. This is one
  notification kind; the schema is built to allow more later, but we ship one.
- No "you have a training *today*" reminder. Scope is strictly the
  missed-report nag. (Could be added later on the same rails.)
- No separate "pause nags but keep subscription" toggle — subscription
  presence *is* the on/off switch in v1.

## 3. User experience

### 3.1 Enabling notifications

A new authed page **`/notifications`** ("Powiadomienia"), reached from the
header `AccountMenu` (a `<Link>` item alongside Terms — *not* a 5th bottom-nav
tab; the bottom nav is a fixed `grid-cols-4`).

The page explains the feature and shows one primary control:

- **Android / desktop Chrome**: a "Włącz powiadomienia" button →
  `Notification.requestPermission()` → on grant, subscribe and POST to the
  server. State then shows "Powiadomienia włączone" with a "Wyłącz" button.
- **iPhone (Safari, not yet installed)**: detect non-standalone iOS and show
  install instructions instead of the button ("Dodaj aplikację do ekranu
  głównego, potem otwórz ją z ikony, żeby włączyć powiadomienia"). Once opened
  from the home-screen icon (standalone), the normal enable button appears.
- **Permission denied / blocked**: show guidance to re-enable in browser
  settings; the button reflects the blocked state.

The enable action must be triggered by a user gesture (required by iOS).

### 3.2 Receiving a nag

- Title (example): "Brakuje raportu z treningu"
- Body (LLM, coach voice, example): "Wczoraj był w planie trening
  (Podciąganie), ale nie mam raportu. Wskoczysz na chwilę i go uzupełnisz? 💪"
- Tapping the notification focuses the app if open, else opens `/today`
  (deep-link target; the day with the missing report).

### 3.3 Timing model (the core behavior)

For a training planned on day **D** that remains unreported:

- **First ping → D+1 at 20:00** (evening, the day *after* the missed training).
- **Follow-up → D+2 at 08:00** (next morning), only if still unreported.
- Then it lets go. At most two notifications per missed training day.

This gives the user all of day D (and that night) to log without being nagged.
Expressed as the two scheduled sweeps (both compute "today" in Europe/Warsaw):

- **Evening sweep (20:00 on day X)** → nags about **yesterday, X−1**.
- **Morning sweep (08:00 on day X)** → nags about **two days ago, X−2**.

Worked example: miss Monday → **Tue 20:00** first ping → **Wed 08:00**
follow-up → silence. If the user logs / skips / closes the day at any point, the
predicate re-checks live at send time and no (further) nag fires.

## 4. Architecture

Five units, each independently testable:

1. **Delivery** — Web Push (VAPID) + service-worker handlers.
2. **Subscription storage + API** — `push_subscriptions` table, subscribe /
   unsubscribe routes.
3. **Predicate** — "is there an unreported planned training for date D?"
4. **Scheduler + sender** — the runner hook, dedup, fan-out, dead-subscription
   pruning.
5. **Copy generation** — lightweight LLM + fallback.
6. **Opt-in UI** — the `/notifications` page.

### 4.1 Delivery (Web Push + VAPID)

- Add the **`web-push`** npm dependency (pure JS; no native postinstall, so no
  `onlyBuiltDependencies` entry needed — verify on install).
- A **VAPID keypair**, generated once (`web-push generate-vapid-keys`):
  - `VAPID_PUBLIC_KEY` — server-read, passed to the client (see 4.6); not a
    secret but used by `pushManager.subscribe`.
  - `VAPID_PRIVATE_KEY` — server-only secret.
  - `VAPID_SUBJECT` — `mailto:` or origin URL, required by the spec.
  - Added to `.env.example` (with comments) and the prod host `.env` (mode 0600).
    Read inline via `process.env` per the project's ad-hoc pattern (no central
    env module); follow `budget.ts`'s defensive blank-handling.
- **Service worker** (`public/sw.js`, currently a deliberate no-op): add two
  handlers, leaving the no-op fetch handler and no-caching stance intact.
  - `push`: parse `event.data?.json()` → `self.registration.showNotification(
    title, { body, icon, badge, data: { url }, tag })`. Use `tag` =
    missed-date+kind so a follow-up replaces rather than stacks. Wrap in
    `event.waitUntil(...)`.
  - `notificationclick`: `event.notification.close()`, then focus an existing
    client at the origin if present, else `clients.openWindow(url)` (default
    `/today`). Wrap in `event.waitUntil(...)`.
  - Keep changes additive and well-commented; cross-reference the PWA spec
    (`docs/superpowers/specs/2026-06-19-pwa-installable-design.md`).

### 4.2 Subscription storage + API

New table **`push_subscriptions`** (one row per device):

| column | type | notes |
| --- | --- | --- |
| `id` | uuid pk default random | |
| `user_id` | text → `user.id` **on delete cascade**, not null | |
| `endpoint` | text not null, **unique** | the push service URL; identity |
| `p256dh` | text not null | subscription key |
| `auth` | text not null | subscription key |
| `user_agent` | text | best-effort, for debugging |
| `created_at` | timestamptz not null default now() | |
| `last_used_at` | timestamptz | updated on successful send |

- **`POST /api/push/subscribe`** (auth, `runtime='nodejs'`): body = a
  `PushSubscriptionJSON`; validate with zod; **upsert on `endpoint`** (a device
  re-subscribing must not duplicate). Stamp `user_id` from the session.
- **`POST /api/push/unsubscribe`** (auth): body = `{ endpoint }`; delete the row
  for `(user_id, endpoint)`.
- Dead-subscription pruning happens in the sender (4.4), not here: on a
  `404`/`410` from `web-push`, delete that row.

### 4.3 The "unreported planned training" predicate

A query helper (in `src/server/db/queries.ts` or a feature module), given
`goalId` and a target `date D` (Warsaw-local ISO date), returns the candidate
plan item iff **all** hold:

- `plan_items.planned_date = D`
- `plan_items.type NOT IN ('rest', 'close_day')` (training types are
  `work` / `mobility` / `cardio` / `custom`)
- `plan_items.status = 'planned'` (authoritative: report → `done`, skip →
  `skipped`; a `PATCH` draft leaves `status='planned'` so a draft still counts
  as unreported — acceptable, "report" means finalize)
- **no `day_summaries` row** for `(goal_id, D)` (closing the day = "clearing
  it"; this also covers the case where close ran but left the item `planned`)

Goal scope: resolve via **`getActiveGoal(userId)`** (LIFECYCLE path — matches
`/api/sessions`, where trainings are logged). If there is no active goal, the
user has nothing to be nagged about.

### 4.4 Scheduler + sender (the runner hook)

- A new function, e.g. `maybeRunMissedReportSweep(now)`, called **once per tick
  inside the existing `runner.ts` try block** (sibling to
  `reconcileExerciseResearch`). No second `setInterval` — the single loop +
  `running` re-entrancy guard is the established concurrency model.
- **Slot gating** (avoid running the DB sweep every 2 s all evening): module-
  level `lastEveningSweep` / `lastMorningSweep` holding a Warsaw-local date
  string. Compute Warsaw `now`:
  - If hour ≥ 20 and `lastEveningSweep !== today` → run evening sweep for
    `D = today − 1 day`, then set `lastEveningSweep = today`.
  - If hour ≥ 8 and `lastMorningSweep !== today` → run morning sweep for
    `D = today − 2 days`, then set `lastMorningSweep = today`.
  - These module vars are a pure optimization; correctness comes from the dedup
    table (4.5), so a process restart that re-runs a slot never double-sends.
- **Per slot**: for each user that has ≥ 1 `push_subscriptions` row:
  1. Resolve `getActiveGoal(userId)`; skip if none.
  2. Run the predicate (4.3) for `(goalId, D)`; skip if no candidate.
  3. Check dedup (4.5) for `(userId, D, kind)`; skip if already sent.
  4. Generate copy (4.5 / 4.7); send via `web-push` to **all** the user's
     subscriptions.
  5. On per-subscription `404`/`410`, delete that subscription row; on success,
     bump `last_used_at`. If at least one send succeeded, record dedup.
- The whole sweep is wrapped so a throw can't kill the runner tick (mirror the
  `reconcileExerciseResearch` error handling).
- Wall-clock uses the existing `USER_TZ` (`Europe/Warsaw`) constant from
  `src/lib/format.ts`, consistent with `close_day`. (Sourcing per-user TZ from
  `user_profile` is explicitly out of scope; see non-goals.)

### 4.5 Dedup record

New table **`sent_notifications`** (also the audit trail for this feature; a
scheduled push is *not* agent-tool-scoped, so no `agent_audit` row):

| column | type | notes |
| --- | --- | --- |
| `id` | uuid pk default random | |
| `user_id` | text → `user.id` on delete cascade, not null | |
| `goal_id` | uuid | nullable, advisory |
| `missed_date` | date not null | the training day D being nagged about |
| `kind` | text not null | `'missed_report_evening'` \| `'missed_report_morning'` |
| `sent_at` | timestamptz not null default now() | |
| **unique** | | `(user_id, missed_date, kind)` |

The unique index is the correctness guard: insert-then-send or
check-then-insert so concurrent ticks / restarts can't double-send. (Naming is
generic so future notification kinds can reuse the table.)

### 4.6 Opt-in UI (`/notifications`)

- **Server component** `src/app/(app)/notifications/page.tsx`: auth/terms gating
  inherited from the `(app)` layout; read `VAPID_PUBLIC_KEY` from `process.env`
  and whether the user currently has a subscription; pass both as props to a
  `'use client'` child. (Passing the public key as a prop avoids `NEXT_PUBLIC_`
  build-time coupling — the prod host build doesn't need the value baked in.)
- **Client component**: handles the gesture → permission → `pushManager
  .subscribe({ userVisibleOnly: true, applicationServerKey })` → `POST
  /api/push/subscribe`; and the disable path → `subscription.unsubscribe()` +
  `POST /api/push/unsubscribe`. iOS-standalone detection drives the
  install-first hint.
- **Entry point**: a `<Link href="/notifications">` item in
  `src/ui/account/AccountMenu.tsx` (mirror the Terms link).
- All user-visible strings in `messages/pl.json` under a new namespace (e.g.
  `Notifications`); add the menu label under the existing menu namespace.

### 4.7 Copy generation

- A helper, e.g. `src/server/notifications/copy.ts`, mirroring
  `src/server/photos/describe.ts`'s `runVisionCall`: a single-shot generation
  **through `generateAgentStream`** (so `LLM_MOCK` works end-to-end), no tools,
  `thinkingLevel: 'minimal'`, small max-output. Input: goal title + plan-item
  name/focus + which nag (evening/morning). Output: one short Polish coach-voice
  line (no markdown, ≤ ~140 chars). Capture `usageMetadata` and call
  `recordLlmCall` (→ `llm_calls`), same as `describe.ts`.
- **Budget gate**: call `isTrainerOverBudget(userId)` first; if over budget,
  skip the LLM and use the fallback. (The single-shot path is *not* the agent
  loop, so it isn't auto-gated like `loop.ts`.)
- **Fallback**: a static Polish template with the plan-item name interpolated,
  used on LLM error, empty output, or over-budget. The nag always fires.
- **Mock**: because the copy helper calls `generateAgentStream`, the relevant
  `LLM_MOCK` path is **`src/server/llm/gemini-mock.ts`** (NOT `providers/mock.ts`,
  which only serves the agent loop). Add a sentinel-keyed branch there (like the
  describer's `ZADANIE: …` sentinels) returning a short Polish line, placed before
  the generic keyword branches. (See the e2e-gemini-mock-staleness note: `next dev`
  can serve a stale mock; prefer the dev trigger route to drive state in e2e rather
  than relying on the mock.)

## 5. Security / privacy

- Subscriptions are user-scoped and cascade-delete with the user (consistent
  with account deletion). `sent_notifications` also cascades.
- `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` are server-only secrets (prod host `.env`,
  0600, excluded from rsync — same handling as other secrets).
- Notification payloads contain only the plan-item name + coach line — no
  sensitive data beyond what's already in the app. Web Push payloads are
  encrypted end-to-end by `web-push` using the subscription keys.
- Nothing fires without an explicit, gesture-driven opt-in.

## 6. Testing

Per project rules: no real LLM/DB; mock at the module boundary.

- **Unit — predicate**: planned non-rest with no summary → candidate; `done` /
  `skipped` / has-`day_summaries` / `rest` / no-plan-item → not a candidate;
  PATCH-draft (`actual` set, `status='planned'`) → still a candidate.
- **Unit — scheduler slot logic**: evening picks D = today−1, morning picks
  D = today−2; slot gating fires once per day; dedup prevents re-send;
  restart (module vars reset) + existing dedup row → no re-send. Inject `now`.
- **Unit — sender**: `404`/`410` prunes the subscription; other errors are
  logged and don't abort the loop; dedup recorded only when ≥ 1 send succeeds.
- **Unit — copy**: over-budget → fallback; LLM error / empty → fallback;
  happy path → LLM text; cost recorded.
- **Unit — subscribe/unsubscribe routes**: upsert on duplicate endpoint;
  unauth → 401; bad body → 400.
- **Dev trigger**: a dev-gated endpoint (behind `AUTH_DEV_LOGIN`, like
  `/api/dev/login`) to fire a sweep on demand for a given date/slot, so the flow
  is testable without waiting for 20:00 — and usable for the manual
  real-device acceptance check.
- **e2e**: assert the `/notifications` page renders the enable control and that
  `/api/push/subscribe` stores a row (drive via the dev route, not the mock,
  per the staleness note). **Real push delivery to a phone is a manual
  acceptance check** (same status as the existing PWA install check) — call this
  out explicitly; it is not automated.

## 7. Rollout / ops

- Migration via `pnpm db:generate` → inspect SQL in `drizzle/` → applied on app
  boot (`scripts/migrate.ts`). Two new tables; additive, no backfill.
- Generate VAPID keys once; add the three vars to the prod host `.env`; recreate the
  app container so it picks them up (`docker compose -f compose.prod.yml up -d
  app`). Document in `docs/deploy.md` (env table) and `.env.example`.
- No new always-on process; the sweep rides the existing runner.
- Manual acceptance after deploy: install the PWA on a real phone, enable
  notifications, use the dev/admin trigger (or wait for 20:00) to confirm a nag
  lands on the lock screen and the tap deep-links to `/today`.

## 8. Open questions / future

- Per-user nag time + quiet hours (would move prefs into `user_profile.data`).
- "Training today" reminder and other notification kinds (same rails;
  `sent_notifications.kind` already generic).
- A "pause nags without losing subscription" toggle.
- Sourcing timezone per-user from `user_profile` (CLAUDE.md's stated P2+ intent)
  — currently still the hardcoded `USER_TZ`.

## 9. File-level change list (for planning)

- `package.json` — add `web-push` (+ `@types/web-push` dev).
- `.env.example` — `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`.
- `public/sw.js` — `push` + `notificationclick` handlers.
- `src/server/db/schema.ts` — `push_subscriptions`, `sent_notifications` tables;
  `pnpm db:generate` migration.
- `src/server/db/queries.ts` — predicate + subscription/dedup query helpers.
- `src/server/notifications/` — `webpush.ts` (send wrapper + VAPID config),
  `copy.ts` (LLM + fallback), `sweep.ts` (predicate→generate→send→record).
- `src/server/jobs/runner.ts` — call `maybeRunMissedReportSweep(now)` in the
  tick.
- `src/app/api/push/subscribe/route.ts`, `.../unsubscribe/route.ts`.
- `src/app/api/dev/notify/route.ts` (dev-gated trigger).
- `src/app/(app)/notifications/page.tsx` + a `'use client'` child component.
- `src/ui/account/AccountMenu.tsx` — link to `/notifications`.
- `messages/pl.json` — `Notifications` strings + menu label.
- `src/server/llm/gemini-mock.ts` — nag mock branch (the `generateAgentStream` path).
- Tests under `tests/server/notifications/`, `tests/server/jobs/`,
  `tests/app/` and an e2e spec.
- `docs/deploy.md` — VAPID env documentation.
