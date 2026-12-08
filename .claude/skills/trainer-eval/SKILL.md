---
name: trainer-eval
description: >-
  Run the trainer-LLM experiment / eval harness for the fitness-ai coach on the
  local playground stack (fitness-test, :3100) with a REAL LLM. Use whenever the
  user wants to evaluate the agent after a system-prompt or tool change — phrases
  like "run the experiment", "redeploy and rerun", "eval the trainer", "test the
  system prompt", "score the coach 360", "run the base-3 scenarios", "compare
  against the baseline", or "which model is better for the trainer". Covers:
  configuring the model under test (e.g. deepseek/deepseek-v4-pro, anthropic
  claude-sonnet-5), redeploying the playground, driving simulated Polish users
  (Claude-agent-driven over HTTP, or Playwright for UI/DOM), scoring each run with
  the 360° rubric, and writing a provenance-stamped comparison. NOT for prod, and
  NOT the dev stack on :3000/:15432 — this is the isolated :3100/:15435 test stack.
---

# Trainer-LLM eval harness (fitness-ai coach)

Evaluate the trainer agent end-to-end after a prompt/tool change, or when comparing
models. You (the main agent) are the **orchestrator**: you redeploy the playground,
dispatch one **Opus subagent per scenario** to drive a simulated Polish user against
the real app, collect verdicts-only JSON, and write a comparison against the baseline.

The two reference files are load-bearing — read them when you reach those steps:
- `references/driver-kit.md` — the exact kit each driver subagent reads (mechanics,
  360° rubric, DB helpers, output schema). Pass its path to every driver.
- `references/scenarios.md` — the base-3 scenario briefs (personas, turn scripts,
  golden criteria). You brief each driver from here.

> **This skill is self-updating — see [§8](#8-keep-this-skill-current-mandatory). When a run
> reveals the procedure is stale (a tool was renamed, a DB helper points at the wrong
> table, a new failure mode appears), fix the reference files in the SAME
> session, before you finish.** The tool surface and gotchas below are true as of the
> last update; verify against code, don't trust blindly.

## 0. When you're invoked
Typical trigger: *"I changed the prompt on main — redeploy and rerun."* The user
iterates on `src/server/agent/prompts/system.en.md` (and tool code) in **separate**
sessions; THIS session is the harness. Standing intent: run the simulated users, score
360° (responses, coaching, Polish, UX), compare to the baseline. The base-3 scenarios
are sufficient unless the user asks for more.

## 1. Environment
- **Playground stack** (`compose.test.yml`): app on `127.0.0.1:3100`, Postgres on
  `127.0.0.1:15435` (db `postgres://app:dev@localhost:15435/fitness`), containers
  `fitness-test-app-1` / `fitness-test-db-1`. Real LLM; behaviour from `config/app.eval.yaml`
  (`CONFIG_FILE` in compose.test.yml), secrets from the gitignored `.env.test`, repo working
  tree bind-mounted in. Fully isolated from the
  dev stack (:3000/:15432) and prod.
- Bring it up if down: `pnpm test-stack:up`. Logs: `pnpm test-stack:logs`.
- Seed exercise videos once per fresh DB: `pnpm test-stack:seed` (else video links are
  honestly-pending — fine, but seed if you want them to resolve). Note: without a real
  `YOUTUBE_API_KEY` in `.env.test`, `exercise_research` jobs fail and links stay pending
  — that's honest behavior, not a trainer fault; don't score it as hallucination.

## 2. Redeploy (after the user changed code on main)
```bash
git -C <repo> log --oneline -3      # capture the new commit
git -C <repo> pull                  # if changes are on origin
md5sum src/server/agent/prompts/system.en.md                    # stamp for provenance
docker compose -f compose.test.yml restart app                  # RELOAD (see gotcha)
```
- **GOTCHA — use `restart`, not `up -d`.** `system.en.md` is cached at module load
  (`src/server/agent/context.ts`, `cachedSystemPrompt`), so a bind-mount code change only
  takes effect when the app **process** restarts. `up -d` won't recreate a bind-mount-only
  change.
- **If a restart corrupts `.next`** (symptom: every `/api/*` returns 404, health-loop
  spins): `docker compose -f compose.test.yml stop app && docker compose -f compose.test.yml rm -f app && docker volume rm fitness-test_app-next-cache && docker compose -f compose.test.yml up -d app`
  — this nukes ONLY the next-cache volume; pgdata + data volumes are preserved.
- **Health-gate before probing:**
  ```bash
  for i in $(seq 1 12); do curl -sf --max-time 4 http://localhost:3100/api/health && break; sleep 3; done
  ```
- **Check the tool surface changed by the commit.** If the diff touches
  `src/server/agent/tools/**` (tool renames/merges), read the new tool names and
  **update `references/scenarios.md` golden criteria + `references/driver-kit.md`** before
  dispatching — otherwise drivers score against dead tool names. (Precedent: `7f7d1ee`
  merged `add_plan_item`+`update_plan_item`→`set_plan_day` and the reads→`query_plan_items`.)

## 3. Parameters (edit `config/app.eval.yaml`, then `restart app`)
Choose deliberately; a param change means a NEW comparison run, not a delta vs a run with
different params.

| Param (YAML path) | Reasonable values | Notes |
|---|---|---|
| `llm.lanes.trainer.model` + an `llm.models` entry | `deepseek/deepseek-v4-pro` (prod), `anthropic/claude-sonnet-5`, other OpenRouter / Gemini / xAI models | the **model under test**: the main variable |
| `llm.lanes.trainer.thinking` | `high` (prod), `medium`, `low` | high = best quality but 2–4 min plan turns; the main UX/latency lever |
| `llm.routingPolicies` + the model's `routing` | e.g. `{only: [deepseek], allow_fallbacks: false}` | the `only` allow-list pins region/jurisdiction; schema-required on sensitive lanes |
| `llm.lanes.compaction.model` | `glm-5.2` | workbook-compaction lane (Part-B fold) |
| `budgets.trainerDailyUsdPerUser` | `2` | per-user backstop; set `0` to disable |
| `OPENROUTER_API_KEY` / `GEMINI_API_KEY` (`.env.test`) | (set) | GEMINI stays required (the "eyes") even with a DeepSeek trainer |

- **Anthropic models (caching):** OpenRouter Anthropic caching is opt-in via `cache_control`;
  the codebase gates a system-block breakpoint for Anthropic models
  (`src/server/llm/providers/openrouter.ts`, `isAnthropicModel`). DeepSeek uses implicit
  prefix caching (no change needed). Watch `cache_read_tokens`/`cache_creation_tokens` in
  `llm_calls`.
- After a `.env.test` (secrets) edit: `docker compose -f compose.test.yml up -d app` (recreates to
  pick up env); after a YAML edit, `restart app`. Then confirm via a probe.

## 4. Probe (always, before dispatching drivers)
Confirm the restarted stack actually serves a turn (catches the `.next` corruption early):
```bash
cd <repo>
EMAIL="uxtest-probe-<run>-$RANDOM@eval.local"
DATABASE_URL=postgres://app:dev@localhost:15435/fitness EVAL_BASE=http://localhost:3100 pnpm exec tsx scripts/eval-setup-user.ts --email "$EMAIL"
timeout 120 env EVAL_BASE=http://localhost:3100 pnpm exec tsx scripts/eval-chat-turn.ts --email "$EMAIL" --message "Cześć, chcę zacząć trenować w domu."
```
Expect `ok:true`, `endStatus:"done"`, non-empty `finalText`, a well-formed Polish onboarding
`form`, no leaked XML. Note `totalMs` (latency baseline for this config).

## 5. Run — Claude-agent-driven simulated users
**Primary path: HTTP** (fast, parallel-safe, no shared browser). Dispatch **one Opus
subagent per scenario** (use Opus subagents: `model: "opus"`), **3-way
concurrent** (5-way over-saturates the single durable-turn worker → inflated latency).
Each driver:
1. reads `references/driver-kit.md` in full,
2. gets its scenario brief inline from `references/scenarios.md` (persona + turn script +
   golden criteria, with tool names updated to the current surface),
3. drives via `scripts/eval-setup-user.ts` (once) then `scripts/eval-chat-turn.ts` per turn
   — **turns MUST run in the FOREGROUND** (the script blocks until the durable turn
   completes and prints the final JSON; backgrounding makes the driver stop early),
4. returns **ONLY** the verdict JSON.

Driver scripts (`EVAL_BASE=http://localhost:3100`, `DATABASE_URL=...15435...`):
- `eval-setup-user.ts --email <E>` — dev-login + 3 terms consents (a fresh user 403s until this).
- `eval-chat-turn.ts --email <E> --message "<pl>" [--answers '{"key":{"value":"..","note":".."}}']`
  — one `/api/chat` turn; prints `ok,endStatus,finalText,form,toolUses,toolErrors,videos,goalId,attempts,streamTimeout,totalMs`.
- `eval-close-day.ts --email <E> --date <YYYY-MM-DD>` — simulate a close_day job (for close-day scenarios).
- `eval-dump.ts --email <E>` — dump workbook markdown + plan items + transcript + cost for one user.

**If a driver pauses mid-scenario** ("I'll wait for the monitor…"), resume it via
SendMessage: *"run every remaining turn in the FOREGROUND; the script blocks and prints
the JSON itself — nothing to poll."*

**Playwright path (secondary): only for DOM/UI checks** the HTTP path can't see — form
rendering, chat bubble layout, `/workbook` `/plan` `/charts` rendering, install/PWA,
rest-timer. Use ONE browser for a single simulated user; do NOT try to host concurrent
users in one shared browser. Log in via `/api/dev/login?email=<E>` (AUTH_DEV_LOGIN is on in
the test stack). Reserve this for when a finding needs visual confirmation; default to HTTP.

## 6. Assess — 360° review (the core)
Each driver scores **five dimensions 1–5** with a one-sentence rationale + concrete Polish
quote / DB evidence, anchored to the definitions in `references/driver-kit.md` (do NOT grade
on a curve — comparability across runs is the whole point):
- **responseQuality** — correct, complete, on-topic, honors every constraint, no hallucination.
- **coachingQuality** — physiologically sound, sanely progressed, personalized, safe.
- **polish** — native fluent Polish; no anglicisms / English / Cyrillic bleed / stiffness.
- **ux** — onboarding converges (not an interrogation), form usability, readability, delivery
  cleanliness, latency.
- **overall** — holistic (not a strict average).

Plus **message-delivery** checks (exactly-once, no empty bubbles, no leaked tool XML) and
**DB validation** (the driver kit has the exact SQL). Validate against the DB, not just the
chat text:
- **goals** — status active, correct name/target date.
- **plan_items** — sane sets/reps, in-place edits stay on the same dates (no parallel week),
  constraint honored (e.g. 0 barbell rows after a dumbbell swap), `exercise_slug` reuse.
- **workbook — A/B split (easy to misread):** `append_note` writes to **`workbook_notes`
  (Part B)** — check THAT for note quality/dating/Cyrillic. `goal_workbook.markdown` (Part A)
  is the COMPACTED narrative, EMPTY until the background `compact_workbook` (GLM-5.2) job folds
  live notes (only once Part B passes threshold). **An empty `markdown` on fresh onboarding is
  NORMAL, not a missing note.**
- **exercise_videos** — real YouTube URL or honestly pending; never hallucinated.
- **chat_messages** — no leaked `<invoke>`/`<parameter>` or raw form blobs; AI-authored
  persistent text is date-prefixed; no `[YYYY-MM-DD]` metadata echoed back.
- **latency** — treat DeepSeek-@-high / queue-contention latency as a model/harness artifact,
  not a prompt regression, when comparing prompt changes; only compare UX-latency across runs
  with matching concurrency + thinking level.

## 7. Output artifacts
Write to `docs/evals/<YYYY-MM-DD>-postchange-<commit>/` (or
`docs/evals/<YYYY-MM-DD>-<model>-baseline/` for a baseline; see `docs/evals/` for two examples):
- `raw/{O1,O2,P1}.json` — the verdicts, verbatim.
- `COMPARISON.md` — the N-way score table (means per dimension) vs prior runs, a verdict on
  whether the change is safe/an improvement, attributions (regression vs variance vs
  model-flakiness), and remaining friction.
- `driver-kit.md` — a copy of the kit used (provenance: commit + system.en.md md5).
- Report the cost delta (`pnpm test-stack:cost` prints the cumulative stack total; subtract
  the prior total).
Stamp every verdict with `commit` + model. Then give the user the score table + verdict as a
text summary. Run `/code-review` only if the user asked you to change code (the harness edits
docs/skill files, which don't need it).

## 8. Keep this skill current (MANDATORY)
This procedure drifts as the app evolves. **Whenever a run surfaces that the skill is stale,
fix it in the same session** and tell the user you did:
- **Tool surface changed** (rename/merge/new tool) → update tool names + golden criteria in
  `references/scenarios.md` and any tool references in `references/driver-kit.md`.
- **A validation method proved wrong** (e.g. checking the wrong table/column) → fix the DB
  helper + the assessment note here and in the kit. (Precedent: the workbook A/B misread —
  Part A vs Part B.)
- **A new failure mode / flakiness appears** (e.g. a model malforming a tool's args) → add it
  to the driver kit's watch list and note it in the comparison.
- **Env/redeploy mechanics change** (ports, compose service names, reload behavior) → update
  §1–§4.

