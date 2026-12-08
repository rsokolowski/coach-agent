# Trainer provider switch — real-LLM validation results

Date: 2026-06-17
Scope: validate the provider-neutral trainer loop against **real** OpenRouter models
(Grok 4.3, DeepSeek V4 Pro) via a local deploy (`next dev` → a dedicated eval Postgres),
driving a realistic Polish onboarding + chat workflow over the real `/api/chat` SSE route.

Harness: `scripts/eval-providers.ts` (dev-login → accept terms → 6-turn scenario → records
per-turn first-token/total latency, tool calls, citations, and `llm_calls` cost; 4-min
per-turn timeout caps runaway turns). Driven once per provider/effort; the app is restarted
with the corresponding `LLM_PROVIDER`/`OPENROUTER_MODEL`/`TRAINER_THINKING_LEVEL`.

## Headline

The provider abstraction works end-to-end on both models: tool-calling (incl. multi-tool
turns), Polish coaching, `web_search`, providerState replay across iterations, and — after
the cost fix below — cost recording. **DeepSeek V4 Pro is the stronger OpenRouter trainer**;
Grok 4.3 works for chat but runs away on plan-creation. Gemini remains the safe default.

## Runs

| Turn | Grok 4.3 @medium | Grok 4.3 @low | DeepSeek V4 Pro @high |
|---|---|---|---|
| onboarding-goal | 60.6s (cold) | 2.8s | 16.7s — `create_goal` |
| onboarding-profile | 9.7s — profile+goal | 6.9s — profile+goal | 14.1s — `update_user_profile` |
| plan-week | **FAIL** 75min→terminated (48× add_plan_item) | **FAIL** 51.7s max-iter (25×) | 9.7s OK — declined to plan blind, asked for equipment |
| web-search | 147s OK | 18.6s OK | 26.7s OK (2216-char summary) |
| plan-read | **FAIL** max-iter (74× add_plan_item) | 10.4s OK | 10.3s OK — `list_plan_items` (correct read tool) |
| workbook | 5.2s OK | 3.7s OK | 8.6s OK |
| recorded cost | $0.013* | $0.274 | $0.028 |

\* pre-fix: real OpenRouter cost was ~$2.15 (1.1M in / 307k out) but recorded as $0 — see the bug below.

Total real spend across all runs ≈ **$2.45**, well under the $10 cap.

## Findings

1. **[FIXED] OpenRouter cost recorded as $0.** OpenRouter's *streamed* `usage.cost` arrives
   as `0`; `recordLlmCall` used `costUsd ?? estimate`, and `0 ?? estimate === 0`, so it
   recorded 0 and skipped the token estimate — breaking spend tracking + the budget guard
   for OpenRouter. Fixed (`94fd04a`): estimate when reported cost ≤ 0; adapter warns and
   passes `undefined` rather than a zero cost. Verified: grok-low logged $0.26, deepseek
   $0.016.

2. **[MODEL QUIRK] Grok 4.3 runs away on plan-creation.** At both medium and low effort,
   "zaplanuj pierwszy tydzień" makes Grok emit `add_plan_item` 25+ times without ever
   producing a final message → it hits the `MAX_ITERATIONS=25` guard (turn fails with
   "max iterations reached"; at medium it also burned 75 min before an OpenRouter
   `ETIMEDOUT`). It also mis-used `add_plan_item` for a *read* ("show me the plan") at
   medium. This is Grok-specific (Gemini and DeepSeek don't do it) and faithfully executed
   by the loop — i.e. a prompt-tuning / model-suitability matter, **not** an abstraction
   bug. Mitigation options (future, out of scope here): prompt-tune plan creation for Grok,
   or add a per-turn same-tool repeat cap to the loop. The existing `MAX_ITERATIONS` guard
   correctly bounds it.

3. **[MINOR] `web_search` returns 0 citations.** The tool calls Gemini grounding and gets a
   good Polish summary, but `groundingMetadata.groundingChunks` comes back empty for these
   queries (consistent across all three runs), so the citations footer stays empty — a
   degradation vs the old built-in grounding. The extraction code is correct; Gemini's
   grounding is apparently answering without returning structured chunks. Follow-up:
   investigate whether a different config/field surfaces the sources, or accept summary-only.

4. **DeepSeek V4 Pro is excellent for this app**: all 6 turns succeeded, correct tool
   semantics (read vs write), strong domain reasoning (computed target date; estimated 1RM),
   sensible conservative coaching (declined to plan without equipment info), cheapest spend.

## Recommendation

- Ship the switch with `LLM_PROVIDER=gemini` default (zero behavior change).
- DeepSeek V4 Pro (`deepseek/deepseek-v4-pro`) is the recommended OpenRouter trainer.
- Grok 4.3 is usable for chat but needs plan-creation prompt-tuning before relying on it.
- Treat finding #3 (web_search citations) as a small follow-up.
