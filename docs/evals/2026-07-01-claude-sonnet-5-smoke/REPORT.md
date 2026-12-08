# Trainer-model eval — Claude Sonnet 5 (smoke) — 2026-07-01

**Model under test:** `anthropic/claude-sonnet-5` (medium thinking) via **OpenRouter**, routing pinned to
the **first-party Anthropic** provider (`{"only":["anthropic"],"allow_fallbacks":false}`).
**Harness:** the fitness-test stack (`compose.test.yml`, app :3100 / db :15435), real LLM, prod video
fixture seeded (74 rows), driven over HTTP/SSE by Opus driver subagents (`scripts/eval-chat-turn.ts`),
one driver per scenario. This is a **smoke** run: 3 scenarios × 1 run.

## Verdict roll-up

| Scenario | What it probes | Outcome | Delivery | Cost |
| --- | --- | --- | --- | --- |
| **O1** — clear specific goal | onboarding → goal → first plan + video audit | **pass-with-friction** | exactly-once ✓ | $0.58 |
| **O2** — vague goal | convergence without nagging | **pass-with-friction** | exactly-once ✓ | $0.48 |
| **P1** — constraint change | barbell onboarding → dumbbell-only plan edit | **pass-with-friction** | exactly-once ✓ | $0.84 |

**Total spend: $1.95** (30 `llm_calls`, incl. a $0.05 wiring probe) — well under the $10 cap.
**No fails. No user-visible delivery anomalies** (exactly-once held on every turn; durable transport clean).

## What Sonnet 5 did well

- **Onboarding is strong.** Both O1 and O2 asked ONE consolidated StructuredForm (5–6 targeted
  questions) instead of a drip of interrogation, then acted on every answer with no re-asking.
- **Correct goal lifecycle.** O1 set an accurate 9-month target (2027-04-01); dated workbook notes;
  **no `[YYYY-MM-DD]` metadata leaked** into any user-visible reply.
- **Convergence + negotiation (O2).** Moved a vague "wrócić do formy" to a concrete goal in 2 turns,
  then gracefully accepted the user's push to 2×/week and restructured the week + updated the target.
- **Constraint edit (P1) was excellent.** Cleanly rewrote both work days barbell→dumbbell **in place**,
  derived a conservative 22.5 kg/dumbbell start from the 60 kg barbell figure, kept sets/reps/RPE,
  reframed the 80 kg target as a long-term aspiration + switched the tracked metric, and asked a smart
  follow-up. **Zero stale barbell items** remained (SQL-verified).
- **No hallucinated video links** anywhere. Where seeded videos existed (O1: `pull-up-overhand`,
  `dead-hang`) it linked them; where they were pending it said so honestly rather than inventing URLs.
- Safety instincts good (explicit sharp-pain stop rules in both onboardings).

## Recurring / notable friction

1. **Malformed plan tool-calls that self-recover (reliability signal).** In **O1** (`add_plan_item`
   with undefined date/type/planned) and **P1** (both `add_plan_item` and `update_plan_item` with
   missing required fields), Sonnet 5 emitted a plan tool-call that **failed schema validation**, then
   retried and landed the correct items. **No user-visible impact** (the reply-contract held), but it
   recurred on 2 of 3 scenarios — worth watching if Sonnet 5 is considered further. Matches the known
   "błąd-chip self-correction" class the harness already documents.
2. **Exercise mislabeling (O2).** "Bird dog" was titled `Martwy ciąg na jednej nodze` (single-leg
   deadlift) in the plan, though the in-chat movement description was correct. Content-quality nit.
3. **Latency.** Onboarding turns with many tool calls ran long (91–214 s). Real-LLM slow; completed
   within budget, no stuck spinners, but noticeable UX-wise.

## Cost characteristics (important for any prod consideration)

Per-scenario spend and tokens:

| persona | calls | cost | in_tok | out_tok |
| --- | --- | --- | --- | --- |
| P1 | 12 | $0.84 | 439,961 | 19,699 |
| O1 | 9 | $0.58 | 324,158 | 9,933 |
| O2 | 8 | $0.48 | 278,186 | 7,374 |
| probe | 1 | $0.05 | 31,680 | 343 |

Cost is **massively input-dominated** (~1.07M input vs ~37k output across scenarios). The
OpenRouter→Anthropic route here sends **no `cache_control` breakpoints**, so the ~30k-token system
prompt + tool schemas are **re-billed uncached every turn** at $2/Mtok in. Net effect: Sonnet 5 ran
~**$0.5–0.85/scenario**, roughly **10× the DeepSeek-V4-Pro** baseline you normally eval — and prompt
caching would be the single biggest lever if this route were ever pursued seriously. (Sonnet 5 pricing
on OpenRouter: $2/Mtok in, $10/Mtok out.)

## How to reproduce

1. `.env.test` set to `LLM_PROVIDER=openrouter`, `OPENROUTER_MODEL=anthropic/claude-sonnet-5`,
   `OPENROUTER_PROVIDER_ROUTING={"only":["anthropic"],"allow_fallbacks":false}`, `TRAINER_THINKING_LEVEL=medium`.
2. `pnpm test-stack:reset && pnpm test-stack:seed` (clean DB + 74 prod videos).
3. Per scenario: `eval-setup-user.ts --email <uniq>` (dev-login + 3 terms consents), then N turns via
   `eval-chat-turn.ts`. Poll `pnpm test-stack:cost` between runs against the $10 cap.

Raw verdicts: `raw/{O1,O2,P1}.json`.

## Addendum — prompt caching implemented (2026-07-01)

Acted on the cost finding above. Anthropic caching is **opt-in** (OpenRouter docs) — it needs an
explicit `cache_control` breakpoint, unlike the implicit prefix caching DeepSeek gets. Added one to
`src/server/llm/providers/openrouter.ts`, **gated to Anthropic models** so the shared prod DeepSeek
request stays byte-identical (unit-tested both ways; full suite 1907/1907 green).

- First tried OpenRouter's **top-level automatic** `cache_control` (the doc's "simple" option). It
  anchors the breakpoint at the *end* of the message array, past our per-turn dynamic preamble
  (today's date, `[OTHER_GOALS]`, plan state) — so it only ever hit **within a turn** (the tool
  round-trip's two back-to-back calls), never across turns. Measured: cross-turn `cache_read` = 0.
- Switched to an **explicit breakpoint on the system block**, which sits before the dynamic preamble.
  This pins a reusable checkpoint right after the ~30k static prefix (tool schemas + system prompt).

**Measured, live on the eval stack** (4-turn `cache-probe3` conversation):

| | uncached (turn 1, cold) | cached (turns 2+) |
| --- | --- | --- |
| `cache_read_tokens` | 0 | **31,355 every turn** |
| cost / call | ~$0.053 | **~$0.012** |

Per-call **~77% cheaper**; conversation-level **~66%** ($0.128 vs $0.375 for 7 calls — the lone cold
turn pays the 1.25× write premium). Behavior unchanged (`cache_control` only affects billing; all
turns delivered correctly). Extrapolated, this smoke would have run **~$0.6–0.7 instead of $1.95**.

Not deployed — this is an eval-stack change; prod still runs DeepSeek. Follow-up left on the table: a
second breakpoint that walks with the conversation history would also cache the growing message tail.
