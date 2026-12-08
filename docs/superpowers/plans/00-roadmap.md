# Fitness AI — Roadmap

> **⚠️ DEMOTED — historical record, NOT a live status board (as of 2026-06-23).**
> This file tracked the original **P1–P5** build (May 2026). It is **no longer maintained as the
> source of truth for phase status** and is known to be stale: it reports several already-shipped
> items as "deferred" (rate limiting, per-user + app-wide cost caps, ToS/terms, account deletion,
> push notifications, the `/admin/usage` cost dashboard) and is silent on the entire June feature
> wave. **For current status, trust the code + the per-feature specs under
> `docs/superpowers/specs/`.** Current forward planning lives in the going-public phasing
> (an internal launch-readiness review, not included, + `2026-06-22-alpha-hardening-design.md`), which
> has effectively replaced the "P5" framing. Genuinely-open items this file still flags correctly:
> §7.6 plan-mutation validators, external uptime alerting, tested off-box backups, 18+/privacy.
> Kept for the P1–P4 historical record and the deferral rationale; do not treat its "deferred" /
> "in progress" labels as current.

## How to use this file

- **Before starting a new phase plan,** re-read this file and the prior phase's "Items deferred to later phases" section. Each deferral must either land in the new phase or be explicitly re-deferred (with reason) here.
- **A phase is "done"** when its **Exit criteria** are met AND any deferrals it inherited from earlier phases are resolved (addressed, re-deferred, or rejected with explicit rationale).
- **The spec** (`docs/superpowers/specs/2026-05-20-fitness-ai-design.md`) is the source of truth for *what* the original system is (its own status markers also lag June work); this roadmap *was* the source of truth for *when* through P5 — see the demotion banner above; it is now historical.

## Phase summary

| Phase | Status | Scope (one-liner) | Plan |
|-------|--------|-------------------|------|
| P1 | ✓ done (2026-05-20, tag `p1-foundation`) | Foundation + chat shell with echo tool | `2026-05-20-fitness-ai-p1-foundation.md` |
| P2 | ✓ done (2026-05-21, tag `p2-memory-tools` + `f6ecf0a`) | Memory + 17 real tools + Workbook & KB views | `2026-05-21-fitness-ai-p2-memory-tools.md` |
| P3 | ✓ done (2026-05-21, tag `p3-today-async-research`) | Today view + async job runner + session logging + web research tools | `2026-05-21-fitness-ai-p3-async-today-research.md` |
| P4 | ✓ done (2026-05-23, tag `p4-plan-charts-close`) | Plan week-grid + Charts page + close-day flow | `2026-05-22-fitness-ai-p4-plan-charts-close.md` |
| P5 | superseded by going-public phasing | Deployed to prod host + **cost-safety shipped** (ceiling/kill-switch/rate-limit/quotas) + `/admin/usage` dashboard. Still open: §7.6 validators, uptime alerting, tested backups | `2026-06-22-alpha-hardening-design.md` |
| Multi-goal | ✓ landed (in `main`) | Sequential multi-goal: lifecycle, header switcher, draft, cross-goal knowledge dossier | spec `2026-06-19-multi-goal-design.md` |
| Going-public | in progress (alpha → beta) | Cost-safety ✓ shipped; access/health/legal blockers open | spec `2026-06-22-alpha-hardening-design.md` |
| v2+ (stale row) | ~~deferred from v1~~ — several **already shipped** (push, ToS, account deletion, rate limiting, cost caps); remaining: Health Connect, **concurrent** multi-active goals, social, etc. | — | — |

---

## P1 — Foundation + chat shell ✓

**Status:** done — tag `p1-foundation`, commit `e17720d`, 2026-05-20.
**Plan:** `docs/superpowers/plans/2026-05-20-fitness-ai-p1-foundation.md`.

**Delivered:**
- Next.js 16 (App Router) + React 19 + Tailwind v4 + shadcn/ui (Base UI) scaffold.
- Postgres 16 via Drizzle ORM; migrations runner; 7 P1 tables (`user`, `account`, `session`, `verificationToken`, `chat_messages`, `agent_audit`, `llm_calls`).
- NextAuth.js v5 with Google provider and database sessions.
- Polish-only UI via `next-intl`; bottom nav with 6 tabs; stub pages.
- `/chat` page with SSE-streamed agent loop; `@google/genai` SDK direct; Gemini 3.5 Flash with `thinkingLevel='medium'`; cost recording to `llm_calls`.
- Structured-form rendering (Polish), optional per-question notes, fenced ```` ```form ``` ```` extraction.
- Single `echo` tool to prove the tool-calling loop.
- Time/locale convention: `[Teraz: YYYY-MM-DD HH:MM Wd Europe/Warsaw]` injected on each user message; historical messages prefixed with `[YYYY-MM-DD HH:MM Wd]`.
- `AUTH_DEV_LOGIN=true` and `LLM_MOCK=true` flags for e2e testing without OAuth or Gemini.
- Playwright walkthrough with 6 tests covering login, chat streaming, tool-use chip, structured form, nav, history persistence.

**Exit criteria — met:**
- ✓ `pnpm test` green (12/12)
- ✓ `pnpm test:e2e` green (6/6)
- ✓ `pnpm exec tsc --noEmit` clean
- ✓ `pnpm build` succeeds; all 11 routes present
- ✓ Tag `p1-foundation` pushed

**Known hygiene debt (see "Cross-phase hygiene" below):**
- Next.js 16 deprecation warning: `middleware.ts` → `proxy.ts`.
- `.gitignore` lacks `!.env.example` exception.
- `dotenv` doesn't auto-load `.env.local` for `scripts/migrate.ts`.
- Lint warning: unused `eslint-disable` in `src/server/db/client.ts`.
- Gemini 3.5 Flash pricing in `src/server/llm/gemini.ts` — verify against ai.google.dev/pricing on first real-call.

---

## P2 — Memory + tools ✓

**Status:** done — tag `p2-memory-tools` at commit `0241c52`, 2026-05-21. Post-tag bug fix `f6ecf0a` (thoughtSignature preservation, required for Gemini 3.x with thinking enabled — discovered during the real-Gemini smoke).
**Plan:** `docs/superpowers/plans/2026-05-21-fitness-ai-p2-memory-tools.md`.

**Smoke verification (Playwright + real Gemini 3.5 Flash, 2026-05-21):** Drove a single user through onboarding in 2 chat turns; agent autonomously fired 12 tool calls (`update_user_profile` × 2, `create_goal`, `kb_write`, `workbook_rewrite`, `chart_define` × 2, `add_plan_item` × 5). `/workbook` rendered the seeded markdown (proper Polish sections). `/kb` listed the agent-written `calisthenics/oac-metodyka.md`. DB confirmed 2 charts + 5 plan items. Cost: $0.33 for the whole smoke (per-turn $0.026–$0.038, 15 LLM calls).

**Scope:**
- Drizzle schemas for the remaining v1 tables: `goals`, `user_profile`, `goal_profile`, `goal_workbook`, `plan_items`, `charts`. Partial unique index enforces at most one active goal per user.
- Zod shapes for `UserProfile`, `GoalProfile`, `PlannedPayload`, `ActualPayload`, `ChartSpec`.
- KB filesystem layer at `/data/users/{uid}/kb/**.md` with YAML frontmatter parsing, walk, read, write, delete; path-traversal-safe.
- Chart data resolver (server-side function) — supports 6 metrics: `max_weight`, `top_set_weight`, `reps_at_top_set`, `total_volume`, `session_count`, `avg_rpe`. Buckets: `session | day | week | month`.
- Context builder upgrade: structured preamble (`[USER_PROFILE]`, `[ACTIVE_GOAL]`, `[ACTIVE_GOAL_PROFILE]`, `[GOAL_WORKBOOK]`, `[CURRENT_WEEK_PLAN]`, `[RECENT_SESSIONS]`, `[CHART_DEFINITIONS]`, `[KB_INDEX]`).
- 17 agent tools wired to real state:
  - Profile / goal: `update_user_profile`, `update_goal_profile`, `create_goal`.
  - Workbook: `workbook_rewrite`, `workbook_edit`.
  - Plan: `add_plan_item`, `update_plan_item`, `delete_plan_item`, `get_plan_item`, `list_plan_items`, `get_recent_sessions`.
  - Charts: `chart_define`, `chart_update`, `chart_delete`, `get_chart_data`.
  - KB: `kb_read`, `kb_write`, `kb_delete`.
- System prompt rewrite: real tool catalog + context-layer description + onboarding flow.
- Chat history scoped per active goal; chat route writes `goal_id` on new rows.
- Page-level onboarding gate via `requireOnboarded()`; users without a profile or active goal are redirected to `/chat`.
- Workbook view (`/workbook`) renders the active goal's markdown via `react-markdown`.
- KB views (`/kb`, `/kb/[...path]`) — file tree + single-file render.
- LLM_MOCK extensions for `profil`, `cel`, `notatnik`, `kb` keyword patterns.
- e2e walkthrough adds 3 tests covering profile update, workbook write, kb write.

**Exit criteria — met:**
- ✓ All P2 plan tasks (24) committed (42 commits between `p1-foundation` and `p2-memory-tools`).
- ✓ `pnpm test` (95/95), `pnpm test:e2e` (9/9), `pnpm exec tsc --noEmit` clean, `pnpm lint` (0 errors, 3 pre-existing warnings), `pnpm build` succeeds.
- ✓ Real-Gemini smoke walkthrough passed (see "Smoke verification" above).
- ✓ Tag `p2-memory-tools` pushed.

**Items deferred — must be addressed before closing the receiving phase:**

| Item | → Phase | Reason for deferral |
|------|---------|---------------------|
| `web_search` tool | P3 | Needs provider decision (Tavily / SerpAPI / Gemini grounding). Bundle with async tools since research is most useful in session_review jobs. |
| `web_fetch` tool | P3 | Same provider decision. |
| `agent_jobs`, `agent_job_events` tables | P3 | Async runner is P3's core; tables come with it. |
| In-process async job runner | P3 | Core P3 deliverable. |
| `/api/sessions` route | P3 | Session logging is the user-facing trigger for `session_review` jobs. |
| `/api/jobs/:id/stream` SSE tail | P3 | Lets UI watch a running job. |
| `/api/day/close` route | P4 | Close-day is P4 (depends on Today logging existing first). |
| `/api/charts/:id/data` HTTP route | P4 | Resolver function ships in P2; the HTTP route lands with the Charts UI page. |
| `/today` UI page | P3 | Session-logging UI. |
| `/plan` UI page (week grid) | P4 | Plan visualisation depends on having logged sessions to differentiate planned/done. |
| `/charts` UI page (Recharts) | P4 | Needs `/api/charts/:id/data` route. |
| Close-day flow (sticky "Zamknij dzień" card → close-day agent run) | P4 | Depends on Today (P3) + Charts (P4). |
| Proactive chat messages (agent writes `source='proactive'` rows) | P4 | Triggered by `session_review` jobs (P3) once those exist. |
| Plan-mutation validators (§7.6: volume jump < 25%, weight progression < 15%, sessions/week ≤ availability + 1) | P5 | Safety layer; doesn't block earlier value delivery. |
| LLM cost dashboard (`/internal/costs`) | P5 | Superseded by `/admin/usage` (admin-gated usage + cost panel; `docs/superpowers/specs/2026-06-22-admin-usage-panel-design.md`). |
| Synthetic check + observability | P5 | Operational concern. |
| Production `compose.yml` + deploy flow | P5 | Operational concern. |
| Chart metric coverage gap: `max_duration_sec`, `total_distance_m`, `avg_pace_sec_per_km`, `custom_jsonpath` | P5 (or first running-goal phase) | First goal is calisthenics; no immediate need. Resolver throws "not yet implemented" error to the agent. |
| Multi-region timezone (sourced from `user_profile.timezone`) | v2+ | v1 is Polish-only; hardcoded `Europe/Warsaw`. |

---

## P3 — Today + async review ✓

**Status:** done — tag `p3-today-async-research` at commit `9cbe630`, 2026-05-21. 27 commits between `p2-memory-tools` and the P3 tag.
**Plan:** `docs/superpowers/plans/2026-05-21-fitness-ai-p3-async-today-research.md`.

**Delivered:**
- 2 new tables (`agent_jobs`, `agent_job_events`) + `chat_messages.read_at` column. Migration `0002_demonic_scrambler`.
- In-process job runner with per-user concurrency via Postgres advisory lock (`pg_try_advisory_xact_lock(hashtext(user_id))`) + `FOR UPDATE SKIP LOCKED`. Started from `src/instrumentation.ts` on server boot. Recovery sweep resets stuck `running` jobs > 5 min old.
- `POST /api/sessions` (logs `plan_items.actual` + enqueues `session_review`), `GET /api/jobs/:id/stream` (SSE live+replay), and a dev-only `/api/dev/seed-plan-item` helper for e2e testing.
- `/today` UI: real list of today's `plan_items` ordered by `ordinal_in_day`; `PlanItemCard` (collapse/expand); `SessionLogger` (prefilled set rows from `target`, "+ dodaj set", RPE input, mood emoji picker, duration, user notes) → POST to `/api/sessions` → `router.refresh()`.
- 3 new tools:
  - `web_fetch(url, prompt)` — fetches URL, runs Mozilla Readability + Turndown, then Flash extracts per-prompt. ~1¢/call.
  - `research(question, context?)` — escalates to Gemini 3.1 Pro Preview (`gemini-3.1-pro-preview`, `thinkingLevel='high'`), 40k char context cap, separate Pro pricing in `llm_calls`.
  - `proactive_chat_message(content)` — refuses to fire in chat context; inserts `chat_messages` row with `source='proactive'`.
- Gemini grounding (web_search) wired at the request-config level (`tools: [..., { googleSearch: {} }]`); `groundingMetadata.groundingChunks[*].web.uri` captured and emitted on the `final` event; rendered in chat as a `Źródła:` footer with numbered links (`CitationsFooter` component).
- Citations persisted in `chat_messages.metadata.citations`; hydrated on chat page load.
- Czat tab unread-proactive badge: `countUnreadProactive` runs in `(app)/layout.tsx`; badge shows on `BottomNav`; `markProactiveRead` clears unread on `/chat` page load.
- System prompt sections added: `# Invocation contexts`, `Research:` + `Communication (background jobs only):` tool blocks, `# Research workflow` (with mandatory `kb_write` after every `research()` call).
- `cache_read_tokens` instrumented in `recordLlmCall` (`usageMetadata.cachedContentTokenCount`); cached portion priced at `cachedInput` rate. P5 cost dashboard will have real data.
- LLM_MOCK extended with `logował sesję` / `zbadaj` / `pobierz strone` / `grunt` patterns for e2e + manual smoke.
- e2e: 1 new test covering the full log-session → session_review → proactive-badge flow (10/10 walkthrough now).

**Exit criteria — met:**
- ✓ All 23 P3 plan tasks committed.
- ✓ `pnpm test` (123/123), `pnpm test:e2e` (10/10), `pnpm exec tsc --noEmit` clean, `pnpm lint` (0 errors, 7 pre-existing warnings), `pnpm build` succeeds.
- ✓ Tag `p3-today-async-research` pushed.

**Real-Gemini smoke verification (Playwright, 2026-05-22):** Full P3 critical user journey drove cleanly end-to-end against real Gemini 3.5 Flash. Onboarded a fresh user via chat → agent autonomously fired 12 tools across 2 turns (`update_user_profile` × 2, `create_goal`, `workbook_rewrite` × 3, `workbook_edit`, `chart_define`, `add_plan_item` × 4); shifted the first plan_item to today via SQL; logged the session via `/today` with mood + duration + notes; server enqueued session_review; runner picked it up in ~1s; agent ran ~34s, called `workbook_rewrite` + `proactive_chat_message`; Czat tab badge appeared on `/today` (server-side count); `/chat` rendered the proactive message with amber border + "📣 Wiadomość od trenera" label and the substantive multi-paragraph Polish update from the coach; navigating away cleared the badge; `/workbook` showed the agent's full updated content with all conventional sections. **Cost: $0.32 for 16 LLM calls (201k input + 10k output). `cache_read_tokens` instrumentation working — 5 of 16 calls show non-zero cache hits (58k cached input total, ~50% per-turn cost reduction on cached chains).**

**Bugs found and fixed during real-Gemini smoke** (in addition to the T22 e2e bugs below):
3. **Gemini 3.x rejects mixing `googleSearch` grounding with function-calling tools unless `toolConfig.includeServerSideToolInvocations: true`** is set in the request config. Surfaced as `INVALID_ARGUMENT: Please enable tool_config.include_server_side_tool_invocations to use Built-in tools with Function calling.` Fixed in commit `d324f1e` (`src/server/agent/loop.ts`) with regression test. Same class of issue as the P2 `thoughtSignature` bug (`f6ecf0a`) — Gemini 3.x has stricter tool-combination requirements than earlier SDK typings expose. Both fixes are load-bearing for any real Gemini call.

**Bugs found and fixed during T22 e2e** (worth knowing for future similar work):
1. `claimNextJob` raw-SQL `RETURNING *` returns snake_case columns from node-postgres — `job.goalId` was undefined in the runner. Fixed with explicit column aliasing in the raw SQL.
2. LLM_MOCK keyword precedence — `logował sesję` was matched AFTER `notatnik`/`kb`; since the session-review prompt contains both ("Notatki użytkownika", "kb_write"), the wrong branch fired and no proactive_chat_message was ever emitted. Fixed by moving the `logował sesję` branch above the more general keywords.

**Operational note (dev-mode only):** During the smoke, the `loop.ts` hot-reload after the `d324f1e` fix updated the chat route's `runAgent` correctly but the job runner's import was still cached at instrumentation boot. The first post-fix session_review failed with the pre-fix error; a container restart resolved it. Production deploys (image-based) are unaffected — only matters if you do partial reloads in dev.

**Decisions made during P3 (memorialised for P4):**
- `web_search`: Gemini grounding (config-level, not a tool function). No external provider needed. **Superseded 2026-06-17** by the trainer-LLM-provider-switch (spec/plan dated 2026-06-17): grounding is now wrapped in an explicit `web_search` tool available to every provider, alongside a provider-neutral trainer loop + Gemini/OpenRouter adapters (`LLM_PROVIDER` env, default `gemini`). This implements the provider abstraction the photo-describer-decoupling design flagged as the remaining model-swap blocker.
- `web_fetch`: Custom `@mozilla/readability` + `turndown` + Flash-extractor stack.
- Concurrency: `pg_try_advisory_xact_lock(hashtext(user_id))` — 1 concurrent run per user.
- Proactive messages: dedicated tool, refuses in chat context.
- Research cap: NO per-run cap; tool description + system prompt enforce KB-persist mandate so Pro time is reusable.

---

## P4 — Plan, Charts, close-day ✓

**Status:** done — tag `p4-plan-charts-close` at commit `1d7defc` (force-moved after 6 polish commits addressed the final-review findings), 2026-05-23. 39 commits between `p3-today-async-research` and the final P4 tag.
**Plan:** `docs/superpowers/plans/2026-05-22-fitness-ai-p4-plan-charts-close.md`.

**Delivered:**
- `/plan` week-grid: 6 weeks × 7 days (2 weeks back + current + 3 ahead), per-type icons, day count badge, current-day pill, click-to-open `PlanDayDrawer` showing day's items via the new `PlanItemReadonly` card.
- `/charts` view: vertical stack of Recharts line charts; empty-state banner explaining the AI will populate charts later; per-chart "Zapytaj AI" button linking to `/chat?prefill=<encoded prompt>`.
- `GET /api/charts/:id/data` route — auth-gated thin wrapper around `resolveChartData()` (from P2).
- `/chat` accepts `?prefill=` query param and pre-populates the input (does NOT auto-send) — `ChatPanel.initialPrefill` prop.
- Close-day flow:
  - `CloseDayCard` (sticky at the bottom of `/today`, virtual — no DB row).
  - `POST /api/day/close` enqueues an `agent_jobs` row of type `close_day`.
  - `CloseDayDrawer` mounts `JobEventStream`, which subscribes to `/api/jobs/:id/stream` (built in P3) and renders live `message_delta`/`tool_use`/`tool_result`/`final` events.
- `close_day` job handler (`src/server/jobs/handlers/close-day.ts`) + `buildCloseDayPrompt` (`src/server/jobs/prompts.ts`); runner dispatches on `job.type === 'close_day'`.
- System prompt: fleshed-out `close_day` invocation-context section with the day-by-day adaptive-planning philosophy ("dense for tomorrow, sparse beyond — coach adapts, not a 6-week template").
- LLM_MOCK extended with `zamykasz dzień` keyword pattern emitting `workbook_edit` + `add_plan_item` + `proactive_chat_message`.

**Polish commits after the initial tag (final-review fixes, included under the moved tag):**
- `eb20a6a` — extract YMD date helpers to `src/lib/ymd.ts` (deduped between `/plan/page.tsx` and `PlanWeekGrid.tsx`).
- `a9fae7f` — standardise API error shape across `/api/charts/:id/data`, `/api/day/close`, `/api/sessions` to `{ error: string, code?: string, details?: unknown }` via new `src/lib/api-errors.ts` `jsonError()` helper.
- `902425d` — extract `listPlanItemsForDay(goalId, date)` query helper into `queries.ts`; new `tests/server/db/queries.test.ts` mocks `eq`/`and` to assert BOTH filters are applied (closes the cross-tenant leak risk gap where the prior close-day handler test would still pass if the date or goalId filter were ever removed).
- `96350d7` — extract shared `src/ui/common/Modal.tsx` primitive (Esc, click-outside, scroll-lock, autofocus); `PlanDayDrawer` and `CloseDayDrawer` now ~30 lines each instead of 60.
- `c06cc96` — `--bottom-nav-clearance: 5rem` CSS var on `:root`; `pb-[var(--bottom-nav-clearance)]` and `bottom-[var(--bottom-nav-clearance)]` replace magic numbers. CloseDayCard alert() replaced with inline rose-styled error pill that parses the new standardised JSON error shape.
- `1d7defc` — `JobEventStream` chip state changed from `Chip[]` to `Map<string, Chip>` keyed by `tool_use_id`; tool_result inspects `result` for `error` key and writes `'OK'` vs `'błąd'` summary. New test covers interleaved tool calls with one error.

**Exit criteria — met:**
- ✓ All 23 P4 plan tasks + 6 polish commits.
- ✓ `pnpm test` 161/161 (was 144 — +17 new tests for ymd, queries, JobEventStream interleave).
- ✓ `pnpm exec tsc --noEmit` clean.
- ✓ `pnpm lint` 0 errors (7 pre-existing warnings, none introduced by P4).
- ✓ `pnpm build` succeeds; 18 routes.
- ✓ `pnpm test:e2e` 13/13.
- ✓ Tag `p4-plan-charts-close` force-moved to `1d7defc` (local only; not pushed).

**Real-Gemini smoke verification (Playwright + Gemini 3.5 Flash, 2026-05-23):** Full CUJ drove cleanly end-to-end against real Gemini. Onboarded a fresh user via chat → agent autonomously fired 10 tools across 2 turns (`update_user_profile` × 2, `create_goal`, `workbook_rewrite`, `chart_define`, `add_plan_item` × 5). Structured form with 5 questions rendered correctly. `/plan` grid showed 4 cells with items, today highlighted with the dziś pill, aria-label `"Sob 23, dziś, 1 pozycja"` correct. Day-cell click opened the readonly drawer with the agent's real plan. `/charts` rendered the agent-defined chart with "Brak danych" (no sessions yet) + correctly URL-encoded "Zapytaj AI" prefill link. `/today` showed 3 blocks, 5 exercises, 12 prefilled set rows, sticky `★ Zamknij dzień` card. Logged the session via SessionLogger → POST to `/api/sessions` succeeded, `session_review` job enqueued silently in background. Clicked close-day → drawer opened with `JobEventStream`, real Gemini close-day ran in ~41s, agent emitted 4 tools in drawer chips (`workbook_edit`, `add_plan_item` × 2 for Sun + Mon, `proactive_chat_message`) all marked "OK" (new keyed-by-tool_use_id tracking working). Final streamed text was a multi-paragraph Polish summary of the day + tomorrow + Monday outline. Status pill "Zamknięto" rendered on SSE `end` event. Czat tab badge showed `2` (session_review's silent proactive + close_day's proactive). `/chat` rendered both amber-bordered "📣 Wiadomość od trenera" messages with substantive coaching content. Navigating away cleared the badge. **Cost: $0.39 for 19 LLM calls (229k input + 7.6k output, 16k cached — implicit-caching savings confirmed).** Both jobs `done` cleanly in `agent_jobs` (session_review 21s, close_day 41s, no errors).

**Items deferred — must be addressed before closing P5:**

| Item | → Phase | Reason for deferral |
|------|---------|---------------------|
| ~~`add_plan_item` ordinal collisions are silent (two items at `(date, ordinal=0)`); no UNIQUE constraint.~~ **RESOLVED 2026-06-15** by the one-session-per-day revision: dropped `ordinal_in_day`, added UNIQUE `(goal_id, planned_date)`, and `add_plan_item` now upserts on the day. Also removed the `session_review` job (close_day is the sole finalizer/coach voice), which fixed the sibling duplicate-trainer-message bug. See spec "Design revisions". | — | Done. |
| Polish-style nice-to-haves left from per-task reviews (key duplication between `Plan` / `Today` i18n namespaces; status enum literal-vs-string drift in `PlanItemReadonly`'s `statusKey`; `aria-busy`/`aria-live` on CloseDayCard's pending state). | P5 polish | Cosmetic; tracked here so we don't forget. |

---

## P5 — Safety + ops

**Status:** in progress — deployment artifacts + allowlist auth + health endpoint done; safety validators and cost dashboard still pending.

**Done so far (deployment hardening):**
- Production stack: multi-stage standalone `Dockerfile` (per spec §10.2) + `compose.prod.yml` (built on the prod host, `/data` bind mount, named `pg-data` volume, single `.env` mode 0600, `AUTH_DEV_LOGIN`/`LLM_MOCK` pinned `false`, memory limits, healthchecks).
- Deploy runbook at `docs/deploy.md` (per spec §10.8): architecture, prod host layout, first deploy (Google OAuth client, prod host prep, rsync, build, Cloudflare tunnel hostname), update deploy, whitelist management, backups, logs/troubleshooting. Public at `https://coach.example.com` via a Cloudflare tunnel → `127.0.0.1:3000`.
- `/api/health` endpoint (`select 1` against Postgres; `{"status":"ok"}` / 503 `{"status":"db_unreachable"}`). Wired as the app container's compose healthcheck.
- Email-allowlist auth (`src/server/allowlist.ts` + `src/middleware.ts`): mtime-cached file at `/data/allowed-emails.txt`, gates Google sign-in, removal also kills active sessions on next request, fail-closed in production. `AUTH_ALLOWED_EMAILS_FILE` env var.
- SSE heartbeats: chat (`/api/chat`) and job (`/api/jobs/:id/stream`) streams send a `: hb` comment every 15s to survive Cloudflare's ~100s idle timeout; job streams self-close at 5 min.

**Remaining scope:**
- Plan-mutation validators (spec §7.6 — v1 set):
  - Volume jump per exercise vs last 2 weeks < 25%.
  - Weight progression per exercise per week < 15%.
  - Sessions per week ≤ stated availability + 1.
  - Run server-side after `add_plan_item` / `update_plan_item`; on failure, return `tool_result` error so the agent can revise.
- ~~LLM cost monitoring page `/internal/costs` (auth-gated): daily/weekly/monthly + per-user from `llm_calls`. Catches runaway loops early.~~ **Done, superseded by `/admin/usage`** — an admin-gated (`ADMIN_EMAILS`) per-user usage + cost panel over a 30-day window, with per-day → per-activity (`llm_calls.source`) drill-down. Spec: `docs/superpowers/specs/2026-06-22-admin-usage-panel-design.md`.
- Synthetic health check: daily hit of `/api/health` + a canary chat turn; alerts via Discord/Telegram webhook.
- Chart metric coverage gaps from P2: implement `max_duration_sec`, `total_distance_m`, `avg_pace_sec_per_km`, `custom_jsonpath`.

**Anticipated exit criteria:**
- v1 ready for personal daily use without supervision (validators catch obvious mis-prescriptions, costs are visible, app survives a VM restart).
- All P5-column deferrals from P2 + P3 + P4 addressed or explicitly re-deferred to v2+ here.
- Tag `p5-safety-ops` and tag `v1` (or `v1.0`) pushed.

---

## v2+ — Out of v1 entirely

Items deliberately scoped out of v1. Tracked here so future-us doesn't think they're missing — they're not, they're deferred.

| Item | Reason |
|------|--------|
| Health Connect / wearable ingestion | v1 is manual logging only. Health Connect Android-side requires sideloaded bridge or vendor OAuth (Strava/Whoop/Oura). Out of v1 scope. |
| Multiple concurrent active goals + cross-goal training-load reconciliation | Adds complexity to context-builder, plan-mutation safety, and UX. Personal use is one-goal-at-a-time for v1. |
| Push notifications / "good morning" cron briefs | Requires a notification provider (FCM/APNs) and a scheduler. Not on the critical path for personal use. |
| Form check via video / pose estimation | Distinct ML stack; not core to coaching-via-text. |
| Sharing / social features | Single-user app for v1. |
| Background scheduled research jobs | Research only happens during user-triggered agent runs in v1. |
| Workbook versioning UI | Markdown text column is fine for v1; if it churns badly we'll add. |
| Output safety classifier (Haiku-class) | Single user we trust; productisation gate. |
| Input filter classifier (red-flag user messages) | Same as above — turn on for productisation. |
| Rate limiting, monthly cost cap per user | Productisation gate (before opening to > 5 users). |
| GDPR export + account deletion | Productisation gate. |
| ToS / privacy page | Productisation gate. |
| Vault / Doppler for secrets | Single VM `.env` mode 0600 is enough for personal. |
| Prometheus / Grafana | Pino-to-stdout + the canary check is enough for v1. |

---

## Cross-phase hygiene / debt

Small items not worth a phase of their own; pick up opportunistically when touching the area.

| Item | Touched by |
|------|-----------|
| Rename `src/middleware.ts` → `src/proxy.ts` (Next 16 deprecation; cosmetic warning) | Anytime middleware logic changes |
| Add `!.env.example` exception to `.gitignore` | Anytime `.env.example` changes |
| Patch `scripts/migrate.ts` to load `.env.local` (not just `.env`) explicitly | Anytime migration runner changes |
| Fix lint warning: unused `eslint-disable` in `src/server/db/client.ts:9` | Anytime `client.ts` changes |
| Verify Gemini 3.5 Flash pricing in `src/server/llm/gemini.ts:34` vs ai.google.dev/pricing | After first real-call (P2 smoke or P3) |
| Strip `echo` tool from registered tools once mocked tests stop needing it | When LLM_MOCK is retired or e2e is rewritten to mock at a different layer |
| ~~Instrument `cache_read_tokens` from `usageMetadata.cachedContentTokenCount` in `recordLlmCall`~~ ✓ done in P3-T5 (commit `b7f4128`) | — |
| Verify Pro Preview pricing in `src/server/llm/gemini.ts` `PRICE_PER_MTOK['gemini-3.1-pro-preview']` against ai.google.dev/pricing (placeholder using 2.5-Pro tier numbers) | After first real Pro call; before P5 cost dashboard |
| **Dev caveat:** toggling `LLM_MOCK` in `.env.local` requires `docker compose -f compose.dev.yml up -d --force-recreate app`. `docker compose restart` does NOT re-read the env file — the container keeps its boot-time env. Observed during the P4 real-Gemini smoke (the first attempt still hit the mock). | Document in the dev README or any runbook we write for P5. |
