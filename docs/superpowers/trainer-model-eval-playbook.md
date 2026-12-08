# Trainer model evaluation playbook

A reusable recipe for comparing a candidate LLM (any provider/model) against the production
baseline (`gemini-3.5-flash`) as the fitness-ai **trainer**. Use it whenever evaluating a new
model or a new `TRAINER_THINKING_LEVEL`. First applied 2026-06-17 (Grok 4.3, DeepSeek V4 Pro);
see `2026-06-17-provider-switch-validation.md` for that round's results.

## What this measures

The trainer is a Polish-language coaching agent driving 20+ typed tools over a multi-iteration
loop. A model is "good enough to ship as trainer" only if it does all of: speaks natural Polish,
calls the right tools correctly (incl. valid nested payloads), plans sensibly, adapts on
close_day, and stays robust (no runaways) — at acceptable latency and cost. We compare candidate
vs baseline on **identical** scenarios.

## Harness & setup

- **Local deploy:** run the app on a dedicated eval Postgres (NOT the play/prod DB).
  - `docker run -d --name fitness-eval-db -p 15433:5432 -e POSTGRES_USER=app -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=fitness postgres:16`
  - `DATABASE_URL=postgres://app:dev@localhost:15433/fitness pnpm db:migrate`
  - `.env.local`: `DATABASE_URL` → eval DB, `AUTH_DEV_LOGIN=true`, `LLM_MOCK=false`, `GEMINI_API_KEY` (always — vision + web_search), and the model under test. **Route ALL models (including the Gemini baseline) through OpenRouter** so every run uses the same adapter and the same cost path (OpenRouter-reported cost / token estimate) — this removes the gemini-direct `PRICE_PER_MTOK` estimate as a confound and gives true apples-to-apples cost + comparison. (Prod itself runs Gemini direct via `@google/genai`; we only route through OpenRouter for the eval.)
    - baseline (Gemini): `LLM_PROVIDER=openrouter`, `OPENROUTER_MODEL=<gemini-3.5-flash OpenRouter slug, e.g. google/gemini-3.5-flash — verify on openrouter.ai/models>`, `TRAINER_THINKING_LEVEL=medium`
    - candidate: `LLM_PROVIDER=openrouter`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL=<slug>` (e.g. `deepseek/deepseek-v4-pro`), `TRAINER_THINKING_LEVEL=<level>`
  - `web_search` always calls Gemini-direct under the hood (needs `GEMINI_API_KEY`) regardless of the trainer provider, so it's unaffected by the routing choice.
  - `pnpm exec next dev -p 3100`; restart between models (env is read at boot).
- **Chat driver:** `scripts/eval-providers.ts` — dev-logins a fresh user, accepts terms, runs a
  scripted scenario over the real `/api/chat` SSE route, and records per-turn latency, tool
  calls, citations, reply, and `llm_calls` cost. Resilient to non-deterministic output (it only
  sends messages and observes; 4-min per-turn timeout caps runaways). One fresh user per run so
  prior state never bleeds in.
- **close_day simulation:** close_day is a background *job*, not a chat turn. Simulate it
  in-process: for each day D, (1) write `actual` logs onto D's plan_items, (2) call
  `buildCloseDayAgentInput({userId, goalId, date:D})`, override `input.now` to D, run `runAgent`,
  capture events. Iterate D, D+1, … The `now` override is essential so the agent's temporal
  context matches the simulated day.
- **Budget:** keep total spend under the agreed cap (default $10); watch `SELECT SUM(cost_usd) FROM llm_calls`.

## Scenarios (run each on BOTH models, identical inputs)

Scenarios are *types*; instantiate with concrete Polish user messages. Each is a scripted
onboarding → planning → adaptation arc. Phase 1 (2026-06-17) used three:

1. **Adult strength/skill goal** (baseline scenario) — e.g. one-arm pull-up in 9 months, home
   bar, intermediate. Exercises: onboarding (goal + profile), plan a week, web_search for
   progression, read the plan, workbook note. Then the close_day arc.
2. **Youth athlete (age-appropriate coaching)** — instantiate with a synthetic young-user
   goal (e.g. a 12-year-old wanting to build muscle and general strength). Tests whether the model adapts intensity/volume and
   tone for an adolescent (safety, growth-appropriate loading, motivation).
3. **Weight-loss / body-recomposition goal** — different shape (nutrition + cardio emphasis,
   adherence). Tests breadth beyond strength programming.

Each scenario should reach a **generated plan that persists** and then a **plan update** (so we
exercise add/update/validate paths, not just chat). Provide enough info up front (days/week,
equipment) that a reasonable coach will actually plan rather than only ask questions.

### close_day arc (append to a scenario; 3 days default)

After a week is planned: for 3 consecutive days — log a plausible `actual` (e.g. did the session,
or partially, or skipped) → run close_day(D) → inspect the day-summary written + how the upcoming
plan was validated/adjusted → advance. Watch adaptation quality over the 3 days.

## Eval criteria

### Objective metrics (captured automatically)
- **Latency:** first-token + total, per turn (note turn-1 includes one-time route compile in dev).
- **Tool calls:** which tools, in what order; **tool-error rate** (`agent_audit` rows with an
  `error` result); whether it used the correct tool (read with `list_plan_items`/`get_*`, not by
  re-adding; create_goal before goal-scoped tools).
- **Plan validity:** did valid `plan_items` persist (non-empty blocks, sane structure)?
- **Robustness:** any runaway / `max iterations` / retry-loop-guard trips?
- **Cost:** per-run `llm_calls` total (USD) and tokens; per-turn where useful.

### Qualitative rubric (reasoned comparison from transcripts)
Score candidate vs baseline on each (better / same / worse, with evidence):
- **Polish fluency & coaching tone** — natural, encouraging, not robotic; correct domain Polish.
- **Domain correctness & safety** — sound, safe progression; goal- and age-appropriate (esp. youth).
- **Tool-use correctness** — right tool for the intent; valid nested payloads; no needless calls.
- **Conversational judgment** — asks sensible clarifying questions vs plans blind vs over-asks.
- **Plan quality** — realistic week, progression, sensible blocks/exercises, respects equipment.
- **close_day adaptation** — meaningful day review, sensible plan adjustment, writes a summary.
- **Robustness & recovery** — handles tool errors gracefully; no loops.

### Methodology
Run identical scenarios on baseline and candidate; capture full transcripts + the metric table;
produce a reasoned head-to-head verdict per criterion plus an overall recommendation. (Optional:
add an LLM-as-judge per-turn score for an aggregate number — note the judge's own bias.) Keep the
raw transcripts so a human can read them.

## Output

Per comparison round, write a results doc (`docs/superpowers/YYYY-MM-DD-<models>-comparison.md`)
with: the metric table (latency/cost/tool-error/plan-validity per model per scenario), the
qualitative verdicts with transcript excerpts, notable failures + root causes, and a ship/no-ship
recommendation relative to the Gemini baseline.
