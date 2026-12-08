# Onboarding UX test harness — design spec

A browser-driven, LLM-judged UX test harness for the fitness-ai trainer. Smart agents
(Claude Opus subagents) drive a **real browser** through real onboarding/chat scenarios against
the **real trainer LLM**, then reason about whether the experience is frictionless and not
"dumb". Complements the existing [trainer-model evaluation playbook](../trainer-model-eval-playbook.md)
(scripted, head-to-head, metric-first); this harness is experiential, end-to-end, and UX-first.

Operational companion (driver protocol + scenarios + verdict schema):
[`onboarding-ux-test-playbook.md`](../onboarding-ux-test-playbook.md).

## Purpose & non-goals

**Purpose**

- Verify the **onboarding / first-session** experience is golden — the single highest concern.
- Verify **message-delivery correctness** end-to-end: each trainer reply arrives **exactly once**
  (no missing, duplicate, or empty bubble; no stuck "thinking" spinner). This guards the recent
  chat-reply contract refactor (replies now arrive via the `send_user_message` tool; forms are a
  tool param; `message_delta` / `liveSegment` were removed).
- Exercise newer features through the real UI: StructuredForm round-trip, photo upload, plan
  management (constraint change, close-day, difficulty feedback), plan correctness.
- Judge **consistency**: run each scenario multiple times and report run-to-run variance, so we
  separate recurring defects from one-off model noise.

**Non-goals**

- Not a provider head-to-head (that's the trainer-model eval playbook). Here the model is fixed:
  the prod trainer (DeepSeek V4 Pro @ thinking=high).
- Not a deterministic assertion suite (that's `pnpm test` / `pnpm test:e2e` with the mock LLM).
  This harness deliberately runs the **real** slow trainer and judges qualitatively.
- Not load/perf testing. Runs are sequential and small-N.
- No production data or prod stack is touched. Fresh isolated users on a local stack only.

## Architecture

A dedicated isolated local stack, **"fitness-test"**, kept separate from both the play stack
(:3000) and any eval DB.

| Component | Value |
| --- | --- |
| App URL | `http://localhost:3100` |
| Postgres | `127.0.0.1:15433` (separate DB; not the dev :15432 or prod) |
| Trainer LLM | **real** DeepSeek V4 Pro via OpenRouter, `TRAINER_THINKING_LEVEL=high` |
| Vision / web_search | Gemini-direct under the hood (needs `GEMINI_API_KEY`) regardless of trainer provider |
| Auth | `AUTH_DEV_LOGIN=true` — fresh unique user per run isolates state |
| Mock LLM | `LLM_MOCK=false` (this is the whole point — real trainer) |
| Exercise videos | prod-seeded from `tests/fixtures/exercise_videos.jsonl` via `scripts/seed-test-videos.ts` |
| Per-user cost backstop | `TRAINER_DAILY_BUDGET_USD=2` |

**Env outline** (`.env` for the fitness-test stack — never reads `.env.local`):

```
DATABASE_URL=postgres://app:dev@localhost:15433/fitness
AUTH_DEV_LOGIN=true
LLM_MOCK=false
LLM_PROVIDER=openrouter
OPENROUTER_API_KEY=...           # real key
OPENROUTER_MODEL=deepseek/deepseek-v4-pro
TRAINER_THINKING_LEVEL=high
TRAINER_DAILY_BUDGET_USD=2
GEMINI_API_KEY=...               # vision + web_search path
```

**Bring-up sketch**

1. Start the test Postgres on :15433 (its own container/volume), run `pnpm db:migrate` against it.
2. Seed exercise videos: `scripts/seed-test-videos.ts` loads `tests/fixtures/exercise_videos.jsonl`
   into `exercise_videos` so the trainer links **real** seeded YouTube URLs rather than triggering
   live research on every run (faster, cheaper, deterministic video links to audit).
3. Boot the app on :3100 (`next dev -p 3100`, env as above). First boot cold-compiles routes — see
   Risks.
4. Drivers log in per run via `GET /api/dev/login?email=<unique>` then navigate to `/chat`.

The seeded videos + dev-login + isolated DB mean every run starts from a clean, reproducible state
with a believable video catalog, while the trainer itself is fully real.

## Execution model

- **Sequential.** One **shared** Playwright MCP browser session, driven by one driver at a time.
  No parallelism — the real trainer is slow and the cost cap is global; serial keeps cost
  observable and the browser uncontended.
- **One Opus subagent per (scenario, run).** Each driver logs in as a fresh unique user, executes
  its scenario as a real user in Polish, performs message-delivery checks after every turn, reasons
  about friction / "dumb" behavior, and returns a **verdict JSON** (schema in the playbook). The
  driver returns *only* the verdict — no DOM dumps, no snapshots.
- **The main agent orchestrates**: dispatches drivers one at a time, polls the cost guard between
  runs, and aggregates verdicts into a consistency report.

Driver model is pinned to Opus (judgment quality matters more than speed; per project subagent
preference).

## Two phases

**Phase 1 — "Settle" (1 run / scenario).** Shake out the harness (stack bring-up, login, selectors,
wait budgets, video seeding) and sharpen each scenario (clear opening messages, branch hints,
golden criteria). Fix scenario/driver issues here, not during the consistency pass. Output: a
working harness and tightened scenario definitions.

**Phase 2 — "Consistency" (N runs / scenario).** Re-run each scenario N times to judge run-to-run
consistency. Proposed N by tier (adjustable to fit the cost cap):

| Tier | Focus | Runs / scenario |
| --- | --- | --- |
| Tier 1 | Onboarding & first session (golden path) | x4 |
| Tier 2 | Chat quality & newer features | x3 |
| Tier 3 | Plan management | x2 |

Tier 1 gets the most runs because onboarding is the top concern and the hardest-judged.

## Cost guard

**Hard cap: $10 total**, enforced at the harness level.

- Between runs the orchestrator polls cumulative LLM cost via **`pnpm test-stack:cost`** (sums
  `SELECT SUM(cost_usd) FROM llm_calls` on the :15433 DB). If projected next-run cost would exceed
  $10, **stop dispatching** and report what completed.
- Backstop: per-user `TRAINER_DAILY_BUDGET_USD=2` blocks any single run's trainer loop before it
  can run away (`src/server/llm/budget.ts`; the loop returns the Polish budget message when over —
  a driver that hits it should record it as a friction point, not a trainer "dumb" behavior).

The hard cap is the orchestrator's responsibility; the per-user cap only protects one run.

## Verdict schema

Each run returns a single structured verdict JSON. The full schema, field semantics, and the
message-delivery and feature-check sub-objects are defined in the playbook
([`onboarding-ux-test-playbook.md`](../onboarding-ux-test-playbook.md) §"Verdict schema"). It
records: `outcome` (pass / pass-with-friction / fail), turn count, a `messageDelivery` block,
`frictionPoints[]`, `dumbBehaviors[]`, per-feature `featureChecks` (forms / photo / planCorrectness),
golden criteria met/missed, a short English transcript summary, and notable Polish quotes.

## Aggregation & reporting

The orchestrator aggregates all verdicts into a single report:

- **Per-scenario consistency**: pass rate across runs (e.g. 3/4), recurring issues (seen in ≥2 runs)
  vs one-off issues, and run-to-run variance (does the same opening produce wildly different
  experiences?).
- **Message-delivery roll-up**: any delivery anomaly anywhere is high-priority and called out
  explicitly with the run and turn it occurred on (directly tests the reply-contract refactor).
- **Overall prioritized findings** mapped to code areas, e.g.:
  - reply contract / delivery → `src/server/agent/loop.ts`, `src/app/api/chat/route.ts`,
    `src/ui/chat/useChatStream.ts`, `src/ui/chat/Message.tsx`
  - onboarding conversation quality / over-asking → `src/server/agent/prompts/system.en.md`,
    `src/server/agent/context.ts`
  - form round-trip → `src/server/agent/form.ts`, `src/ui/chat/StructuredForm.tsx`, `formAnswers.ts`
  - plan correctness / video links → plan tools under `src/server/agent/tools/`,
    `src/server/exercises/`, `src/server/video/`
  - date prefixing leaking into replies → `src/server/agent/context.ts` + system prompt
- A ship/keep verdict and a concrete fix list, ordered by severity × frequency.

## Risks

- **Trainer vision support.** DeepSeek V4 Pro may be **text-only**. If so, the photo scenario (C1)
  upload may be ignored or error. That is itself a **finding**, not a harness bug — the driver
  records exactly what happens (`featureChecks.photo`), and the report notes whether image
  understanding is even available on the prod trainer. (Vision/web_search route through Gemini-direct
  for some paths, but the chat turn's image is handled by the trainer model — verify.)
- **Cold-compile flake.** The first `next dev` run on :3100 cold-compiles routes; the first turn can
  be much slower and a tight wait budget may false-fail. Mitigation: a warm-up navigation before the
  first scored run, generous waits, and re-running a single flaky run before treating it as a defect.
  (Same class of flake noted for `pnpm test:e2e` in CLAUDE.md.)
- **Real-trainer non-determinism.** Outputs vary run to run by design; that's why we judge
  consistency over N runs rather than asserting exact text.
- **Slow turns + cost.** Each high-thinking turn is 10–40s+ and costs real money; the sequential
  model + $10 cap + per-user backstop bound the blast radius.
