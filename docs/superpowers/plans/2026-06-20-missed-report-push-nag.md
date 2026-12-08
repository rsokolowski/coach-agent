# Missed-Report Push Nag — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Send a Web Push notification to the user's phone the day after they miss reporting a planned training (evening ping + next-morning follow-up).

**Architecture:** Web Push (VAPID) layered on the existing installable PWA. A date-keyed sweep rides the existing in-process job runner, finds unreported trainings, generates coach-voice copy via a lightweight no-tools LLM call (static fallback), and pushes to the user's stored subscriptions. Opt-in via a small settings page.

**Tech Stack:** Next.js 16 (App Router), React 19, Drizzle/Postgres, `web-push`, `@google/genai` (via the existing `generateAgentStream` wrapper), Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-06-20-missed-report-push-nag-design.md`

## Global Constraints

(Every task's requirements implicitly include this section.)

- **Polish UI strings live ONLY in `messages/pl.json`** — no hardcoded Polish in components. Use `useTranslations` (client) / `getTranslations` (server).
- **Server-only code** under `src/server/`; never imported from `src/ui/` or pages without a `'use client'` boundary. API routes / server components are the boundary.
- **Imports use the `@/` alias** (→ `src/`).
- **Any route or module touching `@/server/db/*` or `@/server/llm/*` must run on Node.js runtime**: `export const runtime = 'nodejs'` in route files.
- **No real LLM or DB in unit tests.** Mock at the module boundary (`vi.mock('@/server/llm/gemini', …)`, `vi.mock('@/server/db/queries', …)`). DB-query helpers are verified by e2e (real ephemeral Postgres), not unit tests.
- **Vitest config has `globals: false`** — import `{ describe, it, expect, vi, beforeEach }` from `'vitest'` in every test. `tests/setup.ts` already adds `afterEach(cleanup)`.
- **TypeScript strict + `noUncheckedIndexedAccess`** — index access yields `T | undefined`; guard it.
- **`thinkingLevel`** is passed via `config.thinkingConfig.thinkingLevel` using the SDK enum `ThinkingLevel` from `@google/genai` (e.g. `SdkThinkingLevel.MINIMAL`).
- **A scheduled push is NOT an agent tool** → it does NOT write `agent_audit` (that table is agent-tool-scoped). `sent_notifications` is this feature's own record.
- **Commits:** imperative mood, scoped prefix. One commit per task. End each commit message with:
  `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`
- **Mock keyword gotcha:** the copy helper goes through `generateAgentStream`, whose `LLM_MOCK` path is `src/server/llm/gemini-mock.ts` (NOT `providers/mock.ts`, which only serves the agent loop). Add the nag mock branch there, keyed on a unique sentinel, before the generic keyword branches.
- **Timezone** for all wall-clock logic: `USER_TZ` (`Europe/Warsaw`) from `src/lib/format.ts`.

---

## File structure

**Create:**
- `src/server/notifications/webpush.ts` — VAPID config + `sendPush` wrapper.
- `src/server/notifications/copy.ts` — nag copy (LLM + fallback).
- `src/server/notifications/sweep.ts` — `dueSweeps` (pure) + `runMissedReportSweep` + `maybeRunMissedReportSweep`.
- `src/app/api/push/subscribe/route.ts`, `src/app/api/push/unsubscribe/route.ts`.
- `src/app/api/dev/notify/route.ts` — dev-gated trigger.
- `src/app/(app)/notifications/page.tsx` — settings page (server).
- `src/ui/notifications/NotificationsClient.tsx` — opt-in UI (client).
- Tests under `tests/server/notifications/`, `tests/app/`, plus `e2e/notifications.spec.ts`.

**Modify:**
- `package.json` — add `web-push` + `@types/web-push`.
- `.env.example` — `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`.
- `src/server/db/schema.ts` — `push_subscriptions`, `sent_notifications`.
- `src/server/db/queries.ts` — subscription / predicate / dedup helpers.
- `src/server/jobs/runner.ts` — extract `runnerTick()`, call the sweep.
- `public/sw.js` — `push` + `notificationclick` handlers.
- `src/server/llm/gemini-mock.ts` — nag sentinel branch.
- `src/ui/account/AccountMenu.tsx` — link to `/notifications`.
- `messages/pl.json` — `Notifications` namespace + `Account.notifications` label.
- `docs/deploy.md` — VAPID env documentation.

---

## Task 1: Web Push wrapper + VAPID config + dependency + env

**Files:**
- Modify: `package.json`
- Modify: `.env.example` (gitignored — use `git add -f`)
- Create: `src/server/notifications/webpush.ts`
- Test: `tests/server/notifications/webpush.test.ts`

**Interfaces:**
- Produces:
  - `getVapidPublicKey(): string | null`
  - `vapidConfigured(): boolean`
  - `type PushTarget = { endpoint: string; p256dh: string; auth: string }`
  - `type NagPayload = { title: string; body: string; url: string; tag: string }`
  - `type SendResult = 'ok' | 'gone' | 'error'`
  - `sendPush(target: PushTarget, payload: NagPayload): Promise<SendResult>`

- [ ] **Step 1: Add the dependency**

Run:
```bash
pnpm add web-push && pnpm add -D @types/web-push
```
Expected: `web-push` in `dependencies`, `@types/web-push` in `devDependencies`. (`web-push` is pure JS — no native postinstall, so no `pnpm-workspace.yaml` `onlyBuiltDependencies` entry. If pnpm prints a build-script approval prompt, then add it; otherwise skip.)

- [ ] **Step 2: Document the env vars**

Append to `.env.example` (then `git add -f .env.example`):
```bash
# Web Push (VAPID) — for missed-report push notifications. Generate once with:
#   npx web-push generate-vapid-keys
# Public key is sent to the browser; private key + subject are server-only secrets.
VAPID_PUBLIC_KEY=
VAPID_PRIVATE_KEY=
VAPID_SUBJECT=mailto:you@example.com
```

- [ ] **Step 3: Write the failing test**

Create `tests/server/notifications/webpush.test.ts`:
```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendNotification = vi.fn();
const setVapidDetails = vi.fn();
vi.mock('web-push', () => ({
  default: {
    sendNotification: (...a: unknown[]) => sendNotification(...a),
    setVapidDetails: (...a: unknown[]) => setVapidDetails(...a),
  },
}));

const PAYLOAD = { title: 't', body: 'b', url: '/today', tag: 'x' };
const TARGET = { endpoint: 'https://push.example/abc', p256dh: 'p', auth: 'a' };

beforeEach(() => {
  vi.resetModules(); // webpush.ts caches "configured"; reset between cases
  sendNotification.mockReset();
  setVapidDetails.mockReset();
  process.env.VAPID_PUBLIC_KEY = 'pub';
  process.env.VAPID_PRIVATE_KEY = 'priv';
  process.env.VAPID_SUBJECT = 'mailto:a@b.c';
});

it('getVapidPublicKey returns the env value', async () => {
  const { getVapidPublicKey } = await import('@/server/notifications/webpush');
  expect(getVapidPublicKey()).toBe('pub');
});

it('vapidConfigured is false when a var is blank', async () => {
  process.env.VAPID_PRIVATE_KEY = '   ';
  const { vapidConfigured } = await import('@/server/notifications/webpush');
  expect(vapidConfigured()).toBe(false);
});

it('sendPush returns ok on success', async () => {
  sendNotification.mockResolvedValue(undefined);
  const { sendPush } = await import('@/server/notifications/webpush');
  expect(await sendPush(TARGET, PAYLOAD)).toBe('ok');
  expect(setVapidDetails).toHaveBeenCalledOnce();
});

it('sendPush returns gone on 410', async () => {
  sendNotification.mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 410 }));
  const { sendPush } = await import('@/server/notifications/webpush');
  expect(await sendPush(TARGET, PAYLOAD)).toBe('gone');
});

it('sendPush returns error on other failures', async () => {
  sendNotification.mockRejectedValue(Object.assign(new Error('boom'), { statusCode: 500 }));
  const { sendPush } = await import('@/server/notifications/webpush');
  expect(await sendPush(TARGET, PAYLOAD)).toBe('error');
});

it('sendPush returns error when VAPID is unconfigured', async () => {
  process.env.VAPID_PUBLIC_KEY = '';
  const { sendPush } = await import('@/server/notifications/webpush');
  expect(await sendPush(TARGET, PAYLOAD)).toBe('error');
  expect(sendNotification).not.toHaveBeenCalled();
});
```

- [ ] **Step 4: Run the test to verify it fails**

Run: `pnpm test tests/server/notifications/webpush.test.ts`
Expected: FAIL — `Cannot find module '@/server/notifications/webpush'`.

- [ ] **Step 5: Implement `webpush.ts`**

Create `src/server/notifications/webpush.ts`:
```ts
import webpush from 'web-push';
import { log } from '@/server/log';

export function getVapidPublicKey(): string | null {
  const k = process.env.VAPID_PUBLIC_KEY?.trim();
  return k ? k : null;
}

export function vapidConfigured(): boolean {
  return Boolean(
    process.env.VAPID_PUBLIC_KEY?.trim() &&
      process.env.VAPID_PRIVATE_KEY?.trim() &&
      process.env.VAPID_SUBJECT?.trim(),
  );
}

let configured = false;
function ensureVapid(): boolean {
  if (configured) return true;
  if (!vapidConfigured()) return false;
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT!.trim(),
    process.env.VAPID_PUBLIC_KEY!.trim(),
    process.env.VAPID_PRIVATE_KEY!.trim(),
  );
  configured = true;
  return true;
}

export type PushTarget = { endpoint: string; p256dh: string; auth: string };
export type NagPayload = { title: string; body: string; url: string; tag: string };
export type SendResult = 'ok' | 'gone' | 'error';

// Send one push. 'gone' (404/410) means the subscription is dead and the caller
// should delete it; 'error' is a transient/other failure (logged, not fatal).
export async function sendPush(target: PushTarget, payload: NagPayload): Promise<SendResult> {
  if (!ensureVapid()) {
    log.warn('sendPush: VAPID not configured; skipping');
    return 'error';
  }
  try {
    await webpush.sendNotification(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      JSON.stringify(payload),
    );
    return 'ok';
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) return 'gone';
    log.error({ err, endpoint: target.endpoint }, 'sendPush failed');
    return 'error';
  }
}
```

- [ ] **Step 6: Run the test to verify it passes**

Run: `pnpm test tests/server/notifications/webpush.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 7: Commit**

```bash
git add package.json pnpm-lock.yaml .env.example src/server/notifications/webpush.ts tests/server/notifications/webpush.test.ts
git commit -m "feat(notifications): add web-push wrapper + VAPID config

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 2: Schema + migration + query helpers

**Files:**
- Modify: `src/server/db/schema.ts`
- Modify: `src/server/db/queries.ts`
- Create (generated): `drizzle/NNNN_*.sql`

**Interfaces:**
- Produces (queries.ts):
  - `listUsersWithPushSubscriptions(): Promise<string[]>`
  - `listPushSubscriptions(userId): Promise<{ endpoint; p256dh; auth; … }[]>`
  - `upsertPushSubscription(args: { userId; endpoint; p256dh; auth; userAgent?: string | null }): Promise<void>`
  - `deletePushSubscriptionByEndpoint(endpoint: string): Promise<void>`
  - `touchPushSubscription(endpoint: string): Promise<void>`
  - `userHasPushSubscription(userId: string): Promise<boolean>`
  - `findUnreportedTraining(goalId: string, dateIso: string): Promise<PlanItem | null>`
  - `wasNotificationSent(userId: string, missedDate: string, kind: string): Promise<boolean>`
  - `recordSentNotification(args: { userId; goalId: string | null; missedDate: string; kind: string }): Promise<void>`

- [ ] **Step 1: Add the tables to `schema.ts`**

Append after the `accessRequests` table (near the end of the app-tables section):
```ts
// ---- Push notifications (see 2026-06-20-missed-report-push-nag spec) ----

// One row per device subscription. Dead subscriptions (404/410 on send) are pruned
// by the sweep. No agent_audit — scheduled pushes are not agent-tool mutations.
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('push_subscriptions_endpoint_uq').on(t.endpoint)],
);

// Dedup + audit trail for sent notifications. The unique index is the correctness
// guard against double-sends across runner ticks / restarts. `kind` is generic so
// future notification kinds reuse this table.
export const sentNotifications = pgTable(
  'sent_notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    goalId: uuid('goal_id'),
    missedDate: date('missed_date').notNull(),
    kind: text('kind').notNull(), // 'missed_report_evening' | 'missed_report_morning'
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sent_notifications_user_date_kind_uq').on(t.userId, t.missedDate, t.kind)],
);
```
(`pgTable`, `text`, `uuid`, `date`, `timestamp`, `uniqueIndex` are already imported at the top of `schema.ts`.)

- [ ] **Step 2: Generate the migration**

Run: `pnpm db:generate`
Expected: a new `drizzle/NNNN_*.sql` creating both tables + the two unique indexes. Inspect it — it must be plain `CREATE TABLE` + `CREATE UNIQUE INDEX`, no `DROP`.

- [ ] **Step 3: Add the query helpers to `queries.ts`**

At the top of `queries.ts`, extend the drizzle import to include `notInArray`, and the schema import to include the two new tables:
```ts
import { and, count, desc, eq, gt, gte, isNotNull, isNull, lt, lte, notExists, notInArray, sql } from 'drizzle-orm';
```
```ts
import {
  agentJobEvents,
  agentJobs,
  charts,
  chatMessages,
  daySummaries,
  goalProfile,
  goals,
  goalWorkbook,
  legalAcceptances,
  llmCalls,
  planItems,
  pushSubscriptions,
  sentNotifications,
  userProfile,
  userState,
} from './schema';
```

Append these helpers at the end of `queries.ts`:
```ts
// ---- Push notifications ----

export async function listUsersWithPushSubscriptions(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ userId: pushSubscriptions.userId })
    .from(pushSubscriptions);
  return rows.map((r) => r.userId);
}

export async function listPushSubscriptions(userId: string) {
  return db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
}

export async function upsertPushSubscription(args: {
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
}): Promise<void> {
  await db
    .insert(pushSubscriptions)
    .values({
      userId: args.userId,
      endpoint: args.endpoint,
      p256dh: args.p256dh,
      auth: args.auth,
      userAgent: args.userAgent ?? null,
    })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: {
        userId: args.userId,
        p256dh: args.p256dh,
        auth: args.auth,
        userAgent: args.userAgent ?? null,
      },
    });
}

export async function deletePushSubscriptionByEndpoint(endpoint: string): Promise<void> {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}

export async function touchPushSubscription(endpoint: string): Promise<void> {
  await db
    .update(pushSubscriptions)
    .set({ lastUsedAt: new Date() })
    .where(eq(pushSubscriptions.endpoint, endpoint));
}

export async function userHasPushSubscription(userId: string): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId))
    .limit(1);
  return rows.length > 0;
}

// A non-rest training planned for `dateIso` that is still unreported AND not part of a
// closed day. status='planned' is authoritative (report → 'done', skip → 'skipped');
// the day_summaries check covers "the day was closed" (= cleared). Mirrors the
// listUnclosedDays pattern.
export async function findUnreportedTraining(goalId: string, dateIso: string) {
  const rows = await db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        eq(planItems.plannedDate, dateIso),
        eq(planItems.status, 'planned'),
        notInArray(planItems.type, ['rest', 'close_day']),
        notExists(
          db
            .select({ one: sql`1` })
            .from(daySummaries)
            .where(and(eq(daySummaries.goalId, goalId), eq(daySummaries.date, dateIso))),
        ),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function wasNotificationSent(
  userId: string,
  missedDate: string,
  kind: string,
): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(sentNotifications)
    .where(
      and(
        eq(sentNotifications.userId, userId),
        eq(sentNotifications.missedDate, missedDate),
        eq(sentNotifications.kind, kind),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function recordSentNotification(args: {
  userId: string;
  goalId: string | null;
  missedDate: string;
  kind: string;
}): Promise<void> {
  // onConflictDoNothing: the unique (user, date, kind) index makes concurrent ticks safe.
  await db
    .insert(sentNotifications)
    .values({
      userId: args.userId,
      goalId: args.goalId,
      missedDate: args.missedDate,
      kind: args.kind,
    })
    .onConflictDoNothing();
}
```

- [ ] **Step 4: Verify types + migration + existing tests**

Run: `pnpm exec tsc --noEmit && pnpm test`
Expected: tsc clean; all existing tests still pass (no new unit tests here — these DB helpers are exercised by Task 7's mocked orchestration tests and the Task 11 e2e against real Postgres).

- [ ] **Step 5: Commit**

```bash
git add src/server/db/schema.ts src/server/db/queries.ts drizzle/
git commit -m "db: add push_subscriptions + sent_notifications tables and helpers

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 3: Service worker push + notificationclick handlers

**Files:**
- Modify: `public/sw.js`

**Interfaces:** none (browser runtime). Manual device acceptance covers delivery.

- [ ] **Step 1: Add the handlers**

Append to `public/sw.js` (after the existing `fetch` handler; keep the no-op fetch handler and no-caching stance):
```js
// --- Web Push (missed-report nag). See docs/superpowers/specs/2026-06-20-missed-report-push-nag-design.md ---
// Payload shape (set by src/server/notifications/webpush.ts): { title, body, url, tag }.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = data.title || 'Fitness AI';
  const options = {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    // tag = missedDate:kind, so the morning follow-up replaces the evening ping
    // instead of stacking a second card.
    tag: data.tag || 'fitness-ai',
    data: { url: data.url || '/today' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/today';
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of all) {
        // Focus an already-open app window if we have one.
        if ('focus' in client) {
          await client.focus();
          if ('navigate' in client) await client.navigate(url).catch(() => {});
          return;
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
```
(Confirm `/icons/icon-192.png` exists — `public/icons/` was listed in the repo. If the exact filename differs, match what `src/app/manifest.ts` references.)

- [ ] **Step 2: Verify the icon path + lint**

Run:
```bash
ls public/icons
pnpm lint
```
Expected: an `icon-192*.png` (or the name used in `manifest.ts`) exists; lint clean. Adjust the icon path in `sw.js` to match the real filename if needed.

- [ ] **Step 3: Commit**

```bash
git add public/sw.js
git commit -m "feat(pwa): add push + notificationclick handlers to service worker

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 4: Subscribe / unsubscribe API routes

**Files:**
- Create: `src/app/api/push/subscribe/route.ts`
- Create: `src/app/api/push/unsubscribe/route.ts`
- Test: `tests/app/push-routes.test.ts`

**Interfaces:**
- Consumes: `upsertPushSubscription`, `deletePushSubscriptionByEndpoint` (Task 2); `auth` (`@/server/auth`); `jsonError` (`@/lib/api-errors`).

- [ ] **Step 1: Write the failing test**

Create `tests/app/push-routes.test.ts`:
```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const auth = vi.fn();
const upsertPushSubscription = vi.fn();
const deletePushSubscriptionByEndpoint = vi.fn();

vi.mock('@/server/auth', () => ({ auth: () => auth() }));
vi.mock('@/server/db/queries', () => ({
  upsertPushSubscription: (...a: unknown[]) => upsertPushSubscription(...a),
  deletePushSubscriptionByEndpoint: (...a: unknown[]) => deletePushSubscriptionByEndpoint(...a),
}));

function req(body: unknown, ua = 'jest-ua') {
  return new Request('http://localhost/api/push/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': ua },
    body: JSON.stringify(body),
  });
}

const SUB = { endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } };

beforeEach(() => {
  auth.mockReset();
  upsertPushSubscription.mockReset();
  deletePushSubscriptionByEndpoint.mockReset();
});

it('subscribe rejects unauthenticated', async () => {
  auth.mockResolvedValue(null);
  const { POST } = await import('@/app/api/push/subscribe/route');
  const res = await POST(req(SUB) as never);
  expect(res.status).toBe(401);
  expect(upsertPushSubscription).not.toHaveBeenCalled();
});

it('subscribe rejects a bad body', async () => {
  auth.mockResolvedValue({ user: { id: 'u1' } });
  const { POST } = await import('@/app/api/push/subscribe/route');
  const res = await POST(req({ nope: true }) as never);
  expect(res.status).toBe(400);
});

it('subscribe upserts and returns ok', async () => {
  auth.mockResolvedValue({ user: { id: 'u1' } });
  const { POST } = await import('@/app/api/push/subscribe/route');
  const res = await POST(req(SUB) as never);
  expect(res.status).toBe(200);
  expect(upsertPushSubscription).toHaveBeenCalledWith({
    userId: 'u1',
    endpoint: SUB.endpoint,
    p256dh: 'p',
    auth: 'a',
    userAgent: 'jest-ua',
  });
});

it('unsubscribe deletes the endpoint', async () => {
  auth.mockResolvedValue({ user: { id: 'u1' } });
  const { POST } = await import('@/app/api/push/unsubscribe/route');
  const r = new Request('http://localhost/api/push/unsubscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: SUB.endpoint }),
  });
  const res = await POST(r as never);
  expect(res.status).toBe(200);
  expect(deletePushSubscriptionByEndpoint).toHaveBeenCalledWith(SUB.endpoint);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test tests/app/push-routes.test.ts`
Expected: FAIL — route modules don't exist.

- [ ] **Step 3: Implement the routes**

Create `src/app/api/push/subscribe/route.ts`:
```ts
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { upsertPushSubscription } from '@/server/db/queries';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    endpoint: z.string().url(),
    keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
  })
  .strict();

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, 'Invalid body', { code: 'invalid_body', details: parsed.error.flatten() });
  }

  await upsertPushSubscription({
    userId: session.user.id,
    endpoint: parsed.data.endpoint,
    p256dh: parsed.data.keys.p256dh,
    auth: parsed.data.keys.auth,
    userAgent: req.headers.get('user-agent'),
  });
  return Response.json({ ok: true });
}
```

Create `src/app/api/push/unsubscribe/route.ts`:
```ts
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { deletePushSubscriptionByEndpoint } from '@/server/db/queries';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

const bodySchema = z.object({ endpoint: z.string().url() }).strict();

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, 'Invalid body', { code: 'invalid_body', details: parsed.error.flatten() });
  }

  // endpoint is the device's own secret URL; deleting by endpoint is sufficient.
  await deletePushSubscriptionByEndpoint(parsed.data.endpoint);
  return Response.json({ ok: true });
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm test tests/app/push-routes.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/app/api/push/ tests/app/push-routes.test.ts
git commit -m "feat(notifications): subscribe/unsubscribe push API routes

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 5: Nag copy generation (LLM + fallback) + mock branch

**Files:**
- Create: `src/server/notifications/copy.ts`
- Modify: `src/server/llm/gemini-mock.ts`
- Test: `tests/server/notifications/copy.test.ts`

**Interfaces:**
- Consumes: `generateAgentStream`, `MODEL_ID` (`@/server/llm/gemini`); `recordLlmCall` (`@/server/llm/cost`); `isTrainerOverBudget` (`@/server/llm/budget`).
- Produces:
  - `type NagKind = 'missed_report_evening' | 'missed_report_morning'`
  - `nagTitle(): string`
  - `nagFallbackBody(itemTitle: string): string`
  - `generateNagCopy(args: { userId: string; goalName: string; itemTitle: string; kind: NagKind }): Promise<{ title: string; body: string }>`

- [ ] **Step 1: Write the failing test**

Create `tests/server/notifications/copy.test.ts`:
```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const isTrainerOverBudget = vi.fn();
const generateAgentStream = vi.fn();
const recordLlmCall = vi.fn();

vi.mock('@/server/llm/budget', () => ({ isTrainerOverBudget: (...a: unknown[]) => isTrainerOverBudget(...a) }));
vi.mock('@/server/llm/gemini', () => ({
  MODEL_ID: 'test-model',
  generateAgentStream: (...a: unknown[]) => generateAgentStream(...a),
}));
vi.mock('@/server/llm/cost', () => ({ recordLlmCall: (...a: unknown[]) => recordLlmCall(...a) }));

// Build an async iterable of stream chunks shaped like the genai stream.
function stream(text: string) {
  return (async function* () {
    yield {
      candidates: [{ content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    };
  })();
}

const ARGS = { userId: 'u1', goalName: 'Podciąganie', itemTitle: 'Pull A', kind: 'missed_report_evening' as const };

beforeEach(() => {
  isTrainerOverBudget.mockReset();
  generateAgentStream.mockReset();
  recordLlmCall.mockReset();
});

it('uses the fallback when over budget (no LLM call)', async () => {
  isTrainerOverBudget.mockResolvedValue(true);
  const { generateNagCopy, nagFallbackBody } = await import('@/server/notifications/copy');
  const out = await generateNagCopy(ARGS);
  expect(out.body).toBe(nagFallbackBody('Pull A'));
  expect(generateAgentStream).not.toHaveBeenCalled();
});

it('returns LLM text and records cost on the happy path', async () => {
  isTrainerOverBudget.mockResolvedValue(false);
  generateAgentStream.mockResolvedValue(stream('Wczoraj był trening — dorzuć raport!'));
  const { generateNagCopy } = await import('@/server/notifications/copy');
  const out = await generateNagCopy(ARGS);
  expect(out.body).toBe('Wczoraj był trening — dorzuć raport!');
  expect(recordLlmCall).toHaveBeenCalledOnce();
});

it('falls back when the LLM throws', async () => {
  isTrainerOverBudget.mockResolvedValue(false);
  generateAgentStream.mockRejectedValue(new Error('boom'));
  const { generateNagCopy, nagFallbackBody } = await import('@/server/notifications/copy');
  const out = await generateNagCopy(ARGS);
  expect(out.body).toBe(nagFallbackBody('Pull A'));
});

it('falls back when the LLM returns empty text', async () => {
  isTrainerOverBudget.mockResolvedValue(false);
  generateAgentStream.mockResolvedValue(stream('   '));
  const { generateNagCopy, nagFallbackBody } = await import('@/server/notifications/copy');
  const out = await generateNagCopy(ARGS);
  expect(out.body).toBe(nagFallbackBody('Pull A'));
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test tests/server/notifications/copy.test.ts`
Expected: FAIL — `@/server/notifications/copy` not found.

- [ ] **Step 3: Implement `copy.ts`**

Create `src/server/notifications/copy.ts`:
```ts
import { ThinkingLevel as SdkThinkingLevel } from '@google/genai';
import { generateAgentStream, MODEL_ID } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { isTrainerOverBudget } from '@/server/llm/budget';
import { log } from '@/server/log';

export type NagKind = 'missed_report_evening' | 'missed_report_morning';

// Sentinel so LLM_MOCK (gemini-mock.ts) can recognise this single-shot request.
const NAG_SENTINEL = 'ZADANIE: PRZYPOMNIENIE O RAPORCIE';
const MAX_BODY = 180;

export function nagTitle(): string {
  return 'Brakuje raportu z treningu';
}

export function nagFallbackBody(itemTitle: string): string {
  return `Nie mam raportu z treningu (${itemTitle}). Wskocz na chwilę i go uzupełnij 💪`;
}

async function runNagCall(args: {
  userId: string;
  goalName: string;
  itemTitle: string;
  kind: NagKind;
}): Promise<string> {
  const when = args.kind === 'missed_report_morning' ? 'przedwczoraj' : 'wczoraj';
  const prompt = [
    NAG_SENTINEL,
    'Jesteś osobistym trenerem (po polsku). Napisz JEDNO krótkie, ciepłe zdanie-przypomnienie',
    '(maks. ~140 znaków), że użytkownik nie zaraportował treningu i warto go uzupełnić.',
    'Bez markdown, bez listy, najwyżej jedno emoji.',
    `Cel: ${args.goalName}.`,
    `Trening (${when}): ${args.itemTitle}.`,
  ].join('\n');

  const streamResult = await generateAgentStream({
    model: MODEL_ID,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    config: { thinkingConfig: { thinkingLevel: SdkThinkingLevel.MINIMAL } },
  });

  let text = '';
  let usage = { promptTokenCount: 0, candidatesTokenCount: 0, cachedContentTokenCount: 0 };
  for await (const chunk of streamResult as AsyncIterable<{
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      cachedContentTokenCount?: number;
    };
  }>) {
    for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (!p.thought && p.text) text += p.text;
    }
    if (chunk.usageMetadata) {
      usage = {
        promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
        candidatesTokenCount: chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
        cachedContentTokenCount:
          chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
      };
    }
  }
  await recordLlmCall({
    userId: args.userId,
    model: MODEL_ID,
    inTokens: usage.promptTokenCount,
    outTokens: usage.candidatesTokenCount,
    cachedInTokens: usage.cachedContentTokenCount,
  });
  return text;
}

// Coach-voice nag body, with a guaranteed static fallback (over budget / LLM error / empty).
export async function generateNagCopy(args: {
  userId: string;
  goalName: string;
  itemTitle: string;
  kind: NagKind;
}): Promise<{ title: string; body: string }> {
  const title = nagTitle();
  if (await isTrainerOverBudget(args.userId)) {
    return { title, body: nagFallbackBody(args.itemTitle) };
  }
  try {
    const raw = (await runNagCall(args)).trim();
    if (!raw) return { title, body: nagFallbackBody(args.itemTitle) };
    return { title, body: raw.slice(0, MAX_BODY) };
  } catch (err) {
    log.warn({ err, userId: args.userId }, 'generateNagCopy: LLM failed; using fallback');
    return { title, body: nagFallbackBody(args.itemTitle) };
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm test tests/server/notifications/copy.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Add the LLM_MOCK branch to `gemini-mock.ts`**

In `src/server/llm/gemini-mock.ts`, inside `pickChunks`, add this branch immediately AFTER the `'zadanie: odpowiedź na pytanie o zdjęciu'` describer branch (so it precedes all generic keyword branches):
```ts
  // Missed-report nag copy (src/server/notifications/copy.ts) → a short Polish line.
  if (turnLower.includes('zadanie: przypomnienie o raporcie')) {
    return [
      {
        candidates: [
          {
            content: {
              parts: [
                { text: '[MOCK] Wczoraj był trening w planie — wskocz i dorzuć raport, zajmie chwilę.' },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 18 },
      },
    ];
  }
```
Also add a line to the file's top-of-file comment list of recognised patterns:
```
//   describer nag ("ZADANIE: PRZYPOMNIENIE O RAPORCIE") → short Polish reminder line
```

- [ ] **Step 6: Verify nothing else regressed**

Run: `pnpm test tests/server/notifications/ && pnpm exec tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 7: Commit**

```bash
git add src/server/notifications/copy.ts src/server/llm/gemini-mock.ts tests/server/notifications/copy.test.ts
git commit -m "feat(notifications): coach-voice nag copy with static fallback

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 6: Sweep timing logic (`dueSweeps`, pure)

**Files:**
- Create: `src/server/notifications/sweep.ts` (timing only; orchestration added in Task 7)
- Test: `tests/server/notifications/sweep-timing.test.ts`

**Interfaces:**
- Produces:
  - `type SweepKind = NagKind` (re-exported from copy)
  - `type SweepRun = { kind: SweepKind; missedDate: string }`
  - `type SweepState = { lastEvening: string | null; lastMorning: string | null }`
  - `dueSweeps(now: Date, state: SweepState): { runs: SweepRun[]; next: SweepState }`

- [ ] **Step 1: Write the failing test**

Create `tests/server/notifications/sweep-timing.test.ts`:
```ts
import { describe, it, expect } from 'vitest';
import { dueSweeps } from '@/server/notifications/sweep';

// Europe/Warsaw is UTC+2 in June. So 2026-06-20 20:30 local == 18:30Z; 08:00 local == 06:00Z.
const FRESH = { lastEvening: null, lastMorning: null };

it('evening slot at 20:30 nags about yesterday (D-1)', () => {
  const now = new Date('2026-06-20T18:30:00Z'); // 20:30 Warsaw
  const { runs } = dueSweeps(now, { lastEvening: null, lastMorning: '2026-06-20' });
  expect(runs).toEqual([{ kind: 'missed_report_evening', missedDate: '2026-06-19' }]);
});

it('morning slot at 08:00 nags about two days ago (D-2)', () => {
  const now = new Date('2026-06-20T06:00:00Z'); // 08:00 Warsaw
  const { runs } = dueSweeps(now, FRESH);
  expect(runs).toEqual([{ kind: 'missed_report_morning', missedDate: '2026-06-18' }]);
});

it('does nothing before 08:00', () => {
  const now = new Date('2026-06-20T05:00:00Z'); // 07:00 Warsaw
  const { runs } = dueSweeps(now, FRESH);
  expect(runs).toEqual([]);
});

it('does not refire a slot already run today', () => {
  const now = new Date('2026-06-20T19:00:00Z'); // 21:00 Warsaw
  const { runs } = dueSweeps(now, { lastEvening: '2026-06-20', lastMorning: '2026-06-20' });
  expect(runs).toEqual([]);
});

it('updates next state for the slots it ran', () => {
  const now = new Date('2026-06-20T18:30:00Z'); // 20:30 Warsaw
  const { next } = dueSweeps(now, { lastEvening: null, lastMorning: '2026-06-20' });
  expect(next).toEqual({ lastEvening: '2026-06-20', lastMorning: '2026-06-20' });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test tests/server/notifications/sweep-timing.test.ts`
Expected: FAIL — `@/server/notifications/sweep` not found.

- [ ] **Step 3: Implement the timing logic**

Create `src/server/notifications/sweep.ts`:
```ts
import { formatUserDateTime } from '@/lib/format';
import type { NagKind } from '@/server/notifications/copy';

export type SweepKind = NagKind;
export type SweepRun = { kind: SweepKind; missedDate: string };
export type SweepState = { lastEvening: string | null; lastMorning: string | null };

const EVENING_HOUR = 20;
const MORNING_HOUR = 8;

// Calendar arithmetic on a YYYY-MM-DD string (anchored at UTC noon to dodge DST edges).
function addDaysIso(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

// Pure: given the current instant and the last-run markers, decide which slots are due.
// Evening (>=20:00) nags about yesterday; morning (>=08:00) about two days ago. Both are
// gated to once-per-Warsaw-date via the markers; correctness against restarts comes from
// the sent_notifications dedup, so these markers are only an optimization.
export function dueSweeps(now: Date, state: SweepState): { runs: SweepRun[]; next: SweepState } {
  const local = formatUserDateTime(now); // "YYYY-MM-DD HH:MM" in Europe/Warsaw
  const today = local.slice(0, 10);
  const hour = Number(local.slice(11, 13));

  const runs: SweepRun[] = [];
  let { lastEvening, lastMorning } = state;

  if (hour >= EVENING_HOUR && lastEvening !== today) {
    runs.push({ kind: 'missed_report_evening', missedDate: addDaysIso(today, -1) });
    lastEvening = today;
  }
  if (hour >= MORNING_HOUR && lastMorning !== today) {
    runs.push({ kind: 'missed_report_morning', missedDate: addDaysIso(today, -2) });
    lastMorning = today;
  }
  return { runs, next: { lastEvening, lastMorning } };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm test tests/server/notifications/sweep-timing.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/server/notifications/sweep.ts tests/server/notifications/sweep-timing.test.ts
git commit -m "feat(notifications): pure sweep timing logic (dueSweeps)

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 7: Sweep orchestration (`runMissedReportSweep`, `maybeRunMissedReportSweep`)

**Files:**
- Modify: `src/server/notifications/sweep.ts`
- Test: `tests/server/notifications/sweep-run.test.ts`

**Interfaces:**
- Consumes (Task 2 queries): `listUsersWithPushSubscriptions`, `getActiveGoal`, `findUnreportedTraining`, `wasNotificationSent`, `listPushSubscriptions`, `touchPushSubscription`, `deletePushSubscriptionByEndpoint`, `recordSentNotification`. Plus `generateNagCopy` (Task 5), `sendPush` (Task 1).
- Produces:
  - `runMissedReportSweep(run: SweepRun): Promise<void>`
  - `maybeRunMissedReportSweep(now?: Date): Promise<void>`
  - `__resetSweepState(): void` (test helper)

- [ ] **Step 1: Write the failing test**

Create `tests/server/notifications/sweep-run.test.ts`:
```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const q = {
  listUsersWithPushSubscriptions: vi.fn(),
  getActiveGoal: vi.fn(),
  findUnreportedTraining: vi.fn(),
  wasNotificationSent: vi.fn(),
  listPushSubscriptions: vi.fn(),
  touchPushSubscription: vi.fn(),
  deletePushSubscriptionByEndpoint: vi.fn(),
  recordSentNotification: vi.fn(),
};
const generateNagCopy = vi.fn();
const sendPush = vi.fn();

vi.mock('@/server/db/queries', () => q);
vi.mock('@/server/notifications/copy', () => ({ generateNagCopy: (...a: unknown[]) => generateNagCopy(...a) }));
vi.mock('@/server/notifications/webpush', () => ({ sendPush: (...a: unknown[]) => sendPush(...a) }));

const RUN = { kind: 'missed_report_evening' as const, missedDate: '2026-06-19' };
const SUB = { endpoint: 'https://push/abc', p256dh: 'p', auth: 'a' };

beforeEach(() => {
  Object.values(q).forEach((f) => f.mockReset());
  generateNagCopy.mockReset();
  sendPush.mockReset();
  generateNagCopy.mockResolvedValue({ title: 'T', body: 'B' });
});

it('sends and records when a user has an unreported training', async () => {
  q.listUsersWithPushSubscriptions.mockResolvedValue(['u1']);
  q.getActiveGoal.mockResolvedValue({ id: 'g1', name: 'Cel' });
  q.findUnreportedTraining.mockResolvedValue({ id: 'p1', planned: { title: 'Pull A' } });
  q.wasNotificationSent.mockResolvedValue(false);
  q.listPushSubscriptions.mockResolvedValue([SUB]);
  sendPush.mockResolvedValue('ok');

  const { runMissedReportSweep } = await import('@/server/notifications/sweep');
  await runMissedReportSweep(RUN);

  expect(sendPush).toHaveBeenCalledOnce();
  expect(q.touchPushSubscription).toHaveBeenCalledWith(SUB.endpoint);
  expect(q.recordSentNotification).toHaveBeenCalledWith({
    userId: 'u1',
    goalId: 'g1',
    missedDate: '2026-06-19',
    kind: 'missed_report_evening',
  });
});

it('skips a user with no active goal', async () => {
  q.listUsersWithPushSubscriptions.mockResolvedValue(['u1']);
  q.getActiveGoal.mockResolvedValue(null);
  const { runMissedReportSweep } = await import('@/server/notifications/sweep');
  await runMissedReportSweep(RUN);
  expect(sendPush).not.toHaveBeenCalled();
  expect(q.recordSentNotification).not.toHaveBeenCalled();
});

it('skips when already sent (dedup)', async () => {
  q.listUsersWithPushSubscriptions.mockResolvedValue(['u1']);
  q.getActiveGoal.mockResolvedValue({ id: 'g1', name: 'Cel' });
  q.findUnreportedTraining.mockResolvedValue({ id: 'p1', planned: { title: 'Pull A' } });
  q.wasNotificationSent.mockResolvedValue(true);
  const { runMissedReportSweep } = await import('@/server/notifications/sweep');
  await runMissedReportSweep(RUN);
  expect(sendPush).not.toHaveBeenCalled();
});

it('prunes a dead subscription and does not record when no send succeeds', async () => {
  q.listUsersWithPushSubscriptions.mockResolvedValue(['u1']);
  q.getActiveGoal.mockResolvedValue({ id: 'g1', name: 'Cel' });
  q.findUnreportedTraining.mockResolvedValue({ id: 'p1', planned: { title: 'Pull A' } });
  q.wasNotificationSent.mockResolvedValue(false);
  q.listPushSubscriptions.mockResolvedValue([SUB]);
  sendPush.mockResolvedValue('gone');
  const { runMissedReportSweep } = await import('@/server/notifications/sweep');
  await runMissedReportSweep(RUN);
  expect(q.deletePushSubscriptionByEndpoint).toHaveBeenCalledWith(SUB.endpoint);
  expect(q.recordSentNotification).not.toHaveBeenCalled();
});

it('maybeRunMissedReportSweep runs due slots then advances state', async () => {
  q.listUsersWithPushSubscriptions.mockResolvedValue([]); // nothing to do, just exercise wiring
  const { maybeRunMissedReportSweep, __resetSweepState } = await import('@/server/notifications/sweep');
  __resetSweepState();
  const now = new Date('2026-06-20T18:30:00Z'); // 20:30 Warsaw → evening due
  await maybeRunMissedReportSweep(now);
  expect(q.listUsersWithPushSubscriptions).toHaveBeenCalledTimes(1);
  await maybeRunMissedReportSweep(now); // same instant → already ran → no second sweep
  expect(q.listUsersWithPushSubscriptions).toHaveBeenCalledTimes(1);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test tests/server/notifications/sweep-run.test.ts`
Expected: FAIL — `runMissedReportSweep` / `maybeRunMissedReportSweep` not exported.

- [ ] **Step 3: Extend `sweep.ts`**

Append to `src/server/notifications/sweep.ts`:
```ts
import {
  deletePushSubscriptionByEndpoint,
  findUnreportedTraining,
  getActiveGoal,
  listPushSubscriptions,
  listUsersWithPushSubscriptions,
  recordSentNotification,
  touchPushSubscription,
  wasNotificationSent,
} from '@/server/db/queries';
import { generateNagCopy } from '@/server/notifications/copy';
import { sendPush } from '@/server/notifications/webpush';
import { log } from '@/server/log';

// plan_items.planned is jsonb; the title lives at planned.title (see shapes.ts).
function planItemTitle(item: { planned: unknown }): string {
  const planned = item.planned as { title?: string } | null;
  return planned?.title?.trim() || 'Trening';
}

async function nagUser(userId: string, run: SweepRun): Promise<void> {
  const goal = await getActiveGoal(userId);
  if (!goal) return;
  const item = await findUnreportedTraining(goal.id, run.missedDate);
  if (!item) return;
  if (await wasNotificationSent(userId, run.missedDate, run.kind)) return;

  const copy = await generateNagCopy({
    userId,
    goalName: goal.name,
    itemTitle: planItemTitle(item),
    kind: run.kind,
  });
  const subs = await listPushSubscriptions(userId);
  const payload = {
    title: copy.title,
    body: copy.body,
    url: '/today',
    tag: `${run.missedDate}:${run.kind}`,
  };

  let anyOk = false;
  for (const sub of subs) {
    const res = await sendPush({ endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }, payload);
    if (res === 'ok') {
      anyOk = true;
      await touchPushSubscription(sub.endpoint);
    } else if (res === 'gone') {
      await deletePushSubscriptionByEndpoint(sub.endpoint);
    }
  }
  // Only record (and thus suppress future retries) if at least one device received it.
  if (anyOk) {
    await recordSentNotification({
      userId,
      goalId: goal.id,
      missedDate: run.missedDate,
      kind: run.kind,
    });
  }
}

export async function runMissedReportSweep(run: SweepRun): Promise<void> {
  const userIds = await listUsersWithPushSubscriptions();
  for (const userId of userIds) {
    try {
      await nagUser(userId, run);
    } catch (err) {
      log.error({ err, userId, run }, 'missed-report nag failed for user');
    }
  }
}

let sweepState: SweepState = { lastEvening: null, lastMorning: null };

// Called once per runner tick. Cheap when no slot is due (just a tz format + compares).
export async function maybeRunMissedReportSweep(now: Date = new Date()): Promise<void> {
  const { runs, next } = dueSweeps(now, sweepState);
  sweepState = next; // advance BEFORE running so a slow sweep can't double-fire next tick
  for (const run of runs) {
    await runMissedReportSweep(run);
  }
}

export function __resetSweepState(): void {
  sweepState = { lastEvening: null, lastMorning: null };
}
```
(Confirm `goals.name` exists — `getActiveGoal` returns a full goals row; `name` is referenced by `getGoalsByName`, so it exists.)

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm test tests/server/notifications/sweep-run.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/server/notifications/sweep.ts tests/server/notifications/sweep-run.test.ts
git commit -m "feat(notifications): missed-report sweep orchestration

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 8: Wire the sweep into the job runner

**Files:**
- Modify: `src/server/jobs/runner.ts`
- Test: `tests/server/jobs/runner-tick.test.ts`

**Interfaces:**
- Consumes: `maybeRunMissedReportSweep` (Task 7).
- Produces: `runnerTick(): Promise<void>` (extracted from the interval body, exported for testing).

- [ ] **Step 1: Write the failing test**

Create `tests/server/jobs/runner-tick.test.ts`:
```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const processOneJob = vi.fn();
const reconcileExerciseResearch = vi.fn();
const maybeRunMissedReportSweep = vi.fn();

// Mock the heavy collaborators so we test only the tick wiring.
vi.mock('@/server/exercises/reconcile', () => ({
  reconcileExerciseResearch: (...a: unknown[]) => reconcileExerciseResearch(...a),
}));
vi.mock('@/server/notifications/sweep', () => ({
  maybeRunMissedReportSweep: (...a: unknown[]) => maybeRunMissedReportSweep(...a),
}));

beforeEach(() => {
  processOneJob.mockReset();
  reconcileExerciseResearch.mockReset();
  maybeRunMissedReportSweep.mockReset();
});

it('runnerTick runs the missed-report sweep each tick', async () => {
  const mod = await import('@/server/jobs/runner');
  vi.spyOn(mod, 'processOneJob').mockResolvedValue(false);
  await mod.runnerTick();
  expect(maybeRunMissedReportSweep).toHaveBeenCalledOnce();
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test tests/server/jobs/runner-tick.test.ts`
Expected: FAIL — `runnerTick` not exported.

- [ ] **Step 3: Refactor `runner.ts` to extract `runnerTick` and call the sweep**

In `src/server/jobs/runner.ts`:

Add the import near the top:
```ts
import { maybeRunMissedReportSweep } from '@/server/notifications/sweep';
```

Replace the `startRunner` function (and add `runnerTick`) so the per-tick body is an exported function:
```ts
// One unit of runner work: drain a burst of jobs, periodically reconcile research,
// and run the missed-report nag sweep. Exported so it can be unit-tested without timers.
export async function runnerTick(): Promise<void> {
  // Process up to N jobs per tick to drain bursts; but yield between to give I/O room.
  for (let i = 0; i < 5; i++) {
    const ran = await processOneJob();
    if (!ran) break;
  }
  // Reconcile the exercise-research queue ~once a minute (ticks are POLL_INTERVAL_MS).
  tickCount++;
  if (tickCount % Math.max(1, Math.round(60_000 / POLL_INTERVAL_MS)) === 0) {
    await reconcileExerciseResearch();
  }
  // Missed-report push nag: cheap no-op unless a 20:00/08:00 slot is due (Europe/Warsaw).
  await maybeRunMissedReportSweep();
}

export function startRunner(): void {
  if (intervalId !== null) return; // already started (HMR safety)
  intervalId = setInterval(async () => {
    if (running) return; // skip overlapping ticks
    running = true;
    try {
      // Kept inside the try so a sweep/reconciler throw can't kill the runner loop.
      await runnerTick();
    } catch (err) {
      log.error({ err }, 'runner tick crashed');
    } finally {
      running = false;
    }
  }, POLL_INTERVAL_MS);
  log.info({ pollMs: POLL_INTERVAL_MS }, 'job runner started');
}
```
(Leave `processOneJob`, `stopRunner`, and the module-level `POLL_INTERVAL_MS` / `intervalId` / `running` / `tickCount` exactly as they were.)

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm test tests/server/jobs/runner-tick.test.ts`
Expected: PASS.

- [ ] **Step 5: Run the existing runner tests to confirm no regression**

Run: `pnpm test tests/server/jobs/`
Expected: PASS (existing runner tests still green).

- [ ] **Step 6: Commit**

```bash
git add src/server/jobs/runner.ts tests/server/jobs/runner-tick.test.ts
git commit -m "feat(notifications): run the missed-report sweep on the runner tick

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 9: Dev-gated trigger endpoint

**Files:**
- Create: `src/app/api/dev/notify/route.ts`
- Test: `tests/app/dev-notify-route.test.ts`

**Interfaces:**
- Consumes: `runMissedReportSweep` (Task 7).
- Note: `/api/dev/*` is excluded from the auth middleware matcher (see CLAUDE.md), so this route is reachable without the gate. It is fenced by `AUTH_DEV_LOGIN === 'true'` — never enabled in production.

- [ ] **Step 1: Write the failing test**

Create `tests/app/dev-notify-route.test.ts`:
```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const runMissedReportSweep = vi.fn();
vi.mock('@/server/notifications/sweep', () => ({
  runMissedReportSweep: (...a: unknown[]) => runMissedReportSweep(...a),
}));

function req(body: unknown) {
  return new Request('http://localhost/api/dev/notify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  runMissedReportSweep.mockReset();
  delete process.env.AUTH_DEV_LOGIN;
});

it('404s when dev login is off', async () => {
  const { POST } = await import('@/app/api/dev/notify/route');
  const res = await POST(req({ kind: 'missed_report_evening', missedDate: '2026-06-19' }) as never);
  expect(res.status).toBe(404);
  expect(runMissedReportSweep).not.toHaveBeenCalled();
});

it('triggers a sweep when dev login is on', async () => {
  process.env.AUTH_DEV_LOGIN = 'true';
  const { POST } = await import('@/app/api/dev/notify/route');
  const res = await POST(req({ kind: 'missed_report_evening', missedDate: '2026-06-19' }) as never);
  expect(res.status).toBe(200);
  expect(runMissedReportSweep).toHaveBeenCalledWith({
    kind: 'missed_report_evening',
    missedDate: '2026-06-19',
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test tests/app/dev-notify-route.test.ts`
Expected: FAIL — route not found.

- [ ] **Step 3: Implement the route**

Create `src/app/api/dev/notify/route.ts`:
```ts
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { runMissedReportSweep } from '@/server/notifications/sweep';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    kind: z.enum(['missed_report_evening', 'missed_report_morning']),
    missedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'missedDate must be YYYY-MM-DD'),
  })
  .strict();

// Dev/e2e only: fire a sweep on demand for a given (kind, missedDate) so the flow is
// testable without waiting for 20:00. Fenced by AUTH_DEV_LOGIN; never enabled in prod.
export async function POST(req: NextRequest) {
  if (process.env.AUTH_DEV_LOGIN !== 'true') {
    return jsonError(404, 'Not found', { code: 'not_found' });
  }
  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, 'Invalid body', { code: 'invalid_body', details: parsed.error.flatten() });
  }
  await runMissedReportSweep({ kind: parsed.data.kind, missedDate: parsed.data.missedDate });
  return Response.json({ ok: true });
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm test tests/app/dev-notify-route.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/app/api/dev/notify/route.ts tests/app/dev-notify-route.test.ts
git commit -m "feat(notifications): dev-gated sweep trigger endpoint

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 10: Settings page + client + menu link + i18n

**Files:**
- Create: `src/app/(app)/notifications/page.tsx`
- Create: `src/ui/notifications/NotificationsClient.tsx`
- Modify: `src/ui/account/AccountMenu.tsx`
- Modify: `messages/pl.json`
- Test: `tests/ui/NotificationsClient.test.tsx`

**Interfaces:**
- Consumes: `requireOnboarded` (`@/server/auth-gate`), `userHasPushSubscription` (Task 2), `getVapidPublicKey` (Task 1).

- [ ] **Step 1: Add i18n strings**

In `messages/pl.json`, add a `Notifications` namespace (place it after `Install`):
```json
  "Notifications": {
    "title": "Powiadomienia",
    "description": "Przypomnimy Ci na telefonie, jeśli zapomnisz zaraportować zaplanowany trening.",
    "enable": "Włącz powiadomienia",
    "disable": "Wyłącz powiadomienia",
    "enabled": "Powiadomienia są włączone.",
    "denied": "Powiadomienia są zablokowane w ustawieniach przeglądarki. Włącz je tam, aby otrzymywać przypomnienia.",
    "unsupported": "Twoja przeglądarka nie obsługuje powiadomień push.",
    "notConfigured": "Powiadomienia nie są jeszcze skonfigurowane na serwerze.",
    "iosInstallHint": "Na iPhonie najpierw dodaj aplikację do ekranu głównego (Udostępnij → Dodaj do ekranu początkowego) i otwórz ją z ikony, aby włączyć powiadomienia."
  },
```
And add a label to the existing `Account` namespace (alongside `terms`):
```json
    "notifications": "Powiadomienia",
```

- [ ] **Step 2: Write the failing client test**

Create `tests/ui/NotificationsClient.test.tsx`:
```tsx
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { NotificationsClient } from '@/ui/notifications/NotificationsClient';

function renderClient(props: { vapidPublicKey: string | null; initiallyEnabled: boolean }) {
  return render(
    <NextIntlClientProvider locale="pl" messages={messages}>
      <NotificationsClient {...props} />
    </NextIntlClientProvider>,
  );
}

it('shows the description and the enable button when configured', () => {
  renderClient({ vapidPublicKey: 'pub', initiallyEnabled: false });
  expect(screen.getByText(messages.Notifications.description)).toBeDefined();
  expect(screen.getByRole('button', { name: messages.Notifications.enable })).toBeDefined();
});

it('shows the not-configured message when no VAPID key', () => {
  renderClient({ vapidPublicKey: null, initiallyEnabled: false });
  expect(screen.getByText(messages.Notifications.notConfigured)).toBeDefined();
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `pnpm test tests/ui/NotificationsClient.test.tsx`
Expected: FAIL — component not found.

- [ ] **Step 4: Implement the client component**

Create `src/ui/notifications/NotificationsClient.tsx`:
```tsx
'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

type Status = 'idle' | 'enabled' | 'denied' | 'working';

export function NotificationsClient({
  vapidPublicKey,
  initiallyEnabled,
}: {
  vapidPublicKey: string | null;
  initiallyEnabled: boolean;
}) {
  const t = useTranslations('Notifications');
  const [status, setStatus] = useState<Status>(initiallyEnabled ? 'enabled' : 'idle');
  const [supported, setSupported] = useState(true);
  const [needsIosInstall, setNeedsIosInstall] = useState(false);

  useEffect(() => {
    const ok =
      typeof window !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      'Notification' in window;
    setSupported(ok);
    if (typeof navigator !== 'undefined') {
      const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
      const standalone =
        window.matchMedia?.('(display-mode: standalone)').matches ||
        (navigator as unknown as { standalone?: boolean }).standalone === true;
      setNeedsIosInstall(isIos && !standalone);
    }
  }, []);

  async function enable() {
    if (!vapidPublicKey) return;
    setStatus('working');
    try {
      const reg = await navigator.serviceWorker.ready;
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setStatus('denied');
        return;
      }
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      });
      const res = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sub.toJSON()),
      });
      setStatus(res.ok ? 'enabled' : 'idle');
    } catch {
      setStatus('idle');
    }
  }

  async function disable() {
    setStatus('working');
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await fetch('/api/push/unsubscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        await sub.unsubscribe();
      }
    } catch {
      /* ignore */
    }
    setStatus('idle');
  }

  return (
    <div className="mx-auto max-w-md px-4 py-6">
      <h1 className="mb-2 text-lg font-semibold text-neutral-100">{t('title')}</h1>
      <p className="mb-4 text-sm text-neutral-400">{t('description')}</p>

      {!vapidPublicKey ? (
        <p className="text-sm text-amber-400">{t('notConfigured')}</p>
      ) : !supported ? (
        <p className="text-sm text-amber-400">{t('unsupported')}</p>
      ) : needsIosInstall ? (
        <p className="text-sm text-neutral-300">{t('iosInstallHint')}</p>
      ) : status === 'denied' ? (
        <p className="text-sm text-amber-400">{t('denied')}</p>
      ) : status === 'enabled' ? (
        <div className="space-y-3">
          <p className="text-sm text-emerald-400">{t('enabled')}</p>
          <button
            type="button"
            onClick={disable}
            className="rounded-md border border-neutral-700 px-4 py-2 text-sm text-neutral-200 hover:border-neutral-500"
          >
            {t('disable')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={enable}
          disabled={status === 'working'}
          className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
        >
          {t('enable')}
        </button>
      )}
    </div>
  );
}
```

- [ ] **Step 5: Implement the server page**

Create `src/app/(app)/notifications/page.tsx`:
```tsx
import { requireOnboarded } from '@/server/auth-gate';
import { userHasPushSubscription } from '@/server/db/queries';
import { getVapidPublicKey } from '@/server/notifications/webpush';
import { NotificationsClient } from '@/ui/notifications/NotificationsClient';

export default async function NotificationsPage() {
  const { userId } = await requireOnboarded();
  const enabled = await userHasPushSubscription(userId);
  return (
    <NotificationsClient vapidPublicKey={getVapidPublicKey()} initiallyEnabled={enabled} />
  );
}
```

- [ ] **Step 6: Link it from the account menu**

In `src/ui/account/AccountMenu.tsx`, add `Bell` to the lucide import:
```ts
import { Info, MessageSquare, FileText, Bell, LogOut, Trash2 } from 'lucide-react';
```
Add a menu item right after the Terms `<Link>` block (before the logout `<form>`):
```tsx
          <Link
            href="/notifications"
            role="menuitem"
            onClick={() => setOpen(false)}
            className={itemClass}
          >
            <Bell className="size-4 text-neutral-400" aria-hidden /> {t('notifications')}
          </Link>
```

- [ ] **Step 7: Run the test to verify it passes**

Run: `pnpm test tests/ui/NotificationsClient.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 8: Verify types + lint**

Run: `pnpm exec tsc --noEmit && pnpm lint`
Expected: clean.

- [ ] **Step 9: Commit**

```bash
git add "src/app/(app)/notifications/" src/ui/notifications/ src/ui/account/AccountMenu.tsx messages/pl.json tests/ui/NotificationsClient.test.tsx
git commit -m "feat(notifications): opt-in settings page + account-menu link

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 11: e2e + deploy docs

**Files:**
- Create: `e2e/notifications.spec.ts`
- Modify: `docs/deploy.md`

**Interfaces:** uses `devLogin(page, label)` from the existing e2e helpers; the `LLM_MOCK`/`AUTH_DEV_LOGIN` stack (`scripts/e2e.ts`).

- [ ] **Step 1: Write the e2e spec**

Create `e2e/notifications.spec.ts` (model the import/helpers on `e2e/walkthrough.spec.ts`):
```ts
import { test, expect } from '@playwright/test';
import { devLogin } from './helpers'; // match the actual helper path used by walkthrough.spec.ts

test('notifications settings page renders and subscribe endpoint stores a subscription', async ({ page, request, baseURL }) => {
  await devLogin(page, 'notif');

  // The settings page renders (VAPID may be unset in e2e → not-configured copy is fine;
  // assert the page heading is present regardless).
  await page.goto('/notifications');
  await expect(page.getByRole('heading', { name: 'Powiadomienia' })).toBeVisible();

  // The subscribe API accepts a (fake) subscription for the logged-in user.
  const res = await request.post(`${baseURL}/api/push/subscribe`, {
    data: {
      endpoint: 'https://push.example/e2e-endpoint',
      keys: { p256dh: 'BPe2e', auth: 'AUTHe2e' },
    },
  });
  expect(res.ok()).toBeTruthy();

  // The dev trigger runs a sweep without error (no subscription delivery asserted — real
  // push to a device is a manual acceptance check).
  const trig = await request.post(`${baseURL}/api/dev/notify`, {
    data: { kind: 'missed_report_evening', missedDate: '2020-01-01' },
  });
  expect(trig.ok()).toBeTruthy();
});
```
Note: confirm the real `devLogin` import path/signature against `e2e/walkthrough.spec.ts` and adjust. If `request` shares the page's auth cookies, the POST is authenticated; if not, perform the subscribe via `page.evaluate(fetch(...))` instead so it carries the session cookie.

- [ ] **Step 2: Run the e2e**

Run: `pnpm test:e2e e2e/notifications.spec.ts`
Expected: PASS. (If the first run flakes on cold `next dev` route compilation, rerun once — documented behavior.)

- [ ] **Step 3: Document the env in `docs/deploy.md`**

Add `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` to the deploy doc's env/secrets section, with a one-time setup note:
```markdown
### Push notifications (VAPID)

Generate a keypair once and store it in the prod host `.env` (mode 0600):

    npx web-push generate-vapid-keys

- `VAPID_PUBLIC_KEY` — sent to browsers (not secret).
- `VAPID_PRIVATE_KEY` — server-only secret.
- `VAPID_SUBJECT` — `mailto:` contact, e.g. `mailto:you@example.com`.

After setting them, recreate the app container so it picks them up:

    docker compose -f compose.prod.yml up -d app

Notifications are inert until all three are set; the settings page shows a
"not configured" message in that state.
```

- [ ] **Step 4: Commit**

```bash
git add e2e/notifications.spec.ts docs/deploy.md
git commit -m "test(notifications): e2e for settings + subscribe; document VAPID env

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 12: Full verification + code review

**Files:** none (verification only).

- [ ] **Step 1: Run the full unit suite**

Run: `pnpm test`
Expected: all green (baseline was 1217; this adds the new notification tests).

- [ ] **Step 2: Types + lint + build**

Run: `pnpm exec tsc --noEmit && pnpm lint && pnpm build`
Expected: clean.

- [ ] **Step 3: Run e2e**

Run: `pnpm test:e2e`
Expected: green (rerun once if the first run flakes on cold compile).

- [ ] **Step 4: Code review**

Run `/code-review` (medium effort) on the branch diff and `/security-review` (this adds an authenticated subscribe endpoint, a dev-gated trigger, and outbound push with a private key — worth a security pass). Address critical/major findings, then re-run tests.

- [ ] **Step 5: Manual acceptance (documented, not automated)**

On a real phone: install the PWA (iPhone: Add to Home Screen → open from icon), open `/notifications`, enable. Then trigger a nag (POST `/api/dev/notify` for a date with an unreported planned training, or wait for 20:00) and confirm the notification lands on the lock screen and tapping it opens `/today`. This requires `VAPID_*` set in the running environment.

---

## Self-review (plan vs. spec)

- **Spec coverage:** §4.1 delivery → Tasks 1, 3; §4.2 storage+API → Tasks 2, 4; §4.3 predicate → Task 2 (`findUnreportedTraining`); §4.4 scheduler+sender → Tasks 6, 7, 8; §4.5 dedup → Task 2 + 7; §4.6 opt-in UI → Task 10; §4.7 copy → Task 5; §5 security → Task 12 security-review; §6 testing → Tasks 1–11 + dev trigger (Task 9); §7 rollout → Task 11 docs. All covered.
- **Placeholders:** none — every code/test step shows full content.
- **Type consistency:** `NagKind` (copy.ts) is reused as `SweepKind` (sweep.ts); `SweepRun`/`SweepState` consistent across Tasks 6–9; query helper names match between Task 2 (produces) and Task 7 (consumes); `PushTarget`/`NagPayload`/`SendResult` from Task 1 are consumed unchanged in Task 7.
- **Note on spec §4.7 mock location:** the plan corrects the spec — the mock branch goes in `gemini-mock.ts` (the `generateAgentStream` mock path), not `providers/mock.ts`.
