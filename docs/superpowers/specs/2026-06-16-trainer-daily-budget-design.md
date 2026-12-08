# Trainer daily LLM budget + cost-table audit

Date: 2026-06-16
Status: design (approved decisions captured below)

## Motivation

The app is single-user but the trainer LLM (Gemini 3.5 Flash) is materially priced
(input $1.50 / output $9.00 per Mtok). A runaway loop, an over-eager user, or a bug
could spend real money fast. We want a cheap, robust **per-user daily spend cap** as a
safety backstop — not a UX feature the user is expected to bump into.

While here, audit the `PRICE_PER_MTOK` table in `gemini.ts` against current Google
pricing, since the budget is only as accurate as the cost estimates feeding it.

## Decisions

- **Window: rolling 24h.** Sum the user's spend over the trailing 24h on every trainer
  invocation (`ts > now() - interval '24 hours'`). No timezone math. The cap is a
  protection backstop; the user is not expected to hit it, so a fixed daily reset point
  is not worth the extra complexity.
- **Scope: all of the user's LLM spend.** Sum every `llm_calls` row for the user
  (trainer loop + photo describer + exercise research). Simplest query, conservatively
  protective, no schema change. Describer/research are cheap and bounded, so they barely
  move the number; counting them is the safe direction.
- **Behavior when over: friendly Polish coach message, block the turn.** `runAgent`
  skips the LLM entirely and yields a `final` event with a short Polish message
  explaining the daily cost limit was reached.
- **Config: `TRAINER_DAILY_BUDGET_USD` env var, default `3`.** Setting it to `0`
  disables the gate (kill switch). Read per call (cheap; keeps the value hot-reloadable
  and unit-testable). Blank/invalid/negative → default; `0` → disabled.

## Cost-table audit (researched 2026-06-16)

Verified against ai.google.dev/gemini-api/docs/pricing, cross-checked with a 2026
third-party aggregator. Paid-tier, per 1M tokens:

| Model | Field | Was | Now | Note |
|---|---|---|---|---|
| `gemini-3.5-flash` | in / out / cached | 1.50 / 9.00 / 0.15 | 1.50 / 9.00 / 0.15 | correct, no change |
| `gemini-2.5-flash` | — | 0.30 / 2.50 / 0.075 | **removed** | dropped from the list (unused) |
| `gemini-3.1-flash-lite` | in / out / cached | — | **0.25 / 1.50 / 0.025** | added |
| `gemini-3.1-pro-preview` | in / out / cached | 2.50 / 15.00 / 0.625 | **2.00 / 12.00 / 0.20** | replace 2.5-Pro placeholder |

Gemini 3.1 Pro has tiered pricing: the values above are the ≤200k-prompt tier; >200k
costs 4.00 / 18.00 / 0.40. Our trainer/research prompts are well under 200k, so the flat
≤200k rate is correct. Keep `estimateCostUsd` flat; document the tier in a comment
(no tier-switching logic — YAGNI). Update the "VERIFY periodically" comment with the
2026-06-16 verification date and drop the "placeholder/TBD" note for Pro.

## Implementation sketch

1. **`gemini.ts`** — correct `PRICE_PER_MTOK` (2.5-flash cached, 3.1-pro all three),
   refresh the verification comment.
2. **`queries.ts`** — `getUserLlmSpendSince(userId, since: Date): Promise<number>` —
   `SELECT COALESCE(SUM(cost_usd), 0) FROM llm_calls WHERE user_id = $1 AND ts > $2`.
   Returns a JS number (USD).
3. **`src/server/llm/budget.ts`** (new) — `TRAINER_DAILY_BUDGET_USD` parsing +
   `isTrainerOverBudget(userId): Promise<boolean>` (returns `false` when budget is 0 /
   disabled; otherwise compares spend over the last 24h to the cap). Keep the threshold
   logic and the window here so it's unit-testable in isolation.
4. **`loop.ts`** — at the very top of `runAgent`, before building context/LLM calls:
   if `isTrainerOverBudget(userId)`, `log.warn` and `yield { type: 'final', text: <PL msg> }`
   then `return`. The Polish message text lives in the loop (agent-authored content is
   Polish per the localization split; it is not a UI string in `pl.json`).

## Behavior across the three callers

- **Chat route** — the budget `final` is persisted as a normal assistant message; the
  user's just-sent message stays in history. Clean conversational trail.
- **Reconcile (comeback opener)** — yields a `final` with text; the route persists it as
  a `comeback_opener`. Rare; harmless. (Acceptable; not special-cased.)
- **close_day job** — the runner records the `final` as a job event; the existing
  deterministic day-summary backstop writes a fallback summary, so the day still closes
  without LLM commentary. No new code needed there.

## Testing

- Unit: `budget.ts` — over/under threshold, `0` disables, default applied when unset.
- Unit: `loop.test.ts` — mock `isTrainerOverBudget` true → loop yields the budget `final`
  and never calls `generateAgentStream`; false → normal flow (existing tests still pass).
- Unit: `gemini.ts` cost — spot-check `estimateCostUsd` for the corrected Pro/2.5 numbers.
- No real DB/LLM (project rule #9). Existing e2e uses fresh users with ~0 spend, so the
  $3 default never trips — e2e unaffected.

## Non-goals

- Per-iteration / mid-turn interruption (per-request check is sufficient at current load).
- A `kind` column on `llm_calls` to attribute spend by source.
- Calendar-day reset, monthly caps, per-goal caps, admin overrides, UI surfacing of
  remaining budget. (Productization gates per spec §10.6 — out of scope here.)
