# Native xAI (Grok) trainer provider — design

Date: 2026-07-10. Status: approved (interactive brainstorm 2026-07-09/10).

## Why

The trainer brain currently reaches Grok models only through OpenRouter. That path works
(implicit prefix caching and tool use were validated live on `x-ai/grok-4.3`, 2026-07-08)
but drops one capability: Grok returns **encrypted reasoning content** that should be
echoed back across tool-loop iterations for best agentic continuity, and our OpenRouter
adapter sends `reasoning: { exclude: true }` and never round-trips it. A dedicated
first-party client — analogous to the Gemini provider — closes that gap and removes the
middleman for a candidate trainer model (`grok-4.5`: $2/M in, $6/M out, $0.50/M cached,
500k context; EU-geoblocked until ~mid-July 2026).

## Scope

- Trainer provider only (`LLM_PROVIDER=xai`), selectable on all three registry lanes.
  Gemini stays the "eyes" (photo-describe, research, clip vision). No UI changes, no
  migration, ships dark — prod stays on DeepSeek/OpenRouter.

## Architecture

New `src/server/llm/providers/xai.ts` implementing the existing `LlmProvider` contract
(`streamTurn` async generator yielding `text | thinking | usage | turn` events), wired
into `src/server/llm/registry.ts` as a third provider next to `gemini` and `openrouter`.

It calls xAI's **Responses API** (`POST {baseURL}/responses`) via the already-present
`openai` npm SDK (`client.responses.create`, streaming) pointed at
`XAI_BASE_URL ?? https://api.x.ai/v1`. No new dependency.

Why Responses API, not chat completions: xAI marks chat completions *legacy*, and only
the Responses API returns encrypted reasoning (`include: ["reasoning.encrypted_content"]`)
for stateless replay.

### Statelessness and privacy (load-bearing)

- **`store: false` on every request.** The Responses API defaults to `store: true`
  (30-day server-side persistence at xAI) — unacceptable for health data. We never use
  `previous_response_id`; full history is replayed each turn like every other provider,
  which also keeps durable turns and the loop unchanged.
- `include: ["reasoning.encrypted_content"]` on every request so the encrypted reasoning
  items come back despite `store: false`.

### Message translation

- `toXaiInput(system, messages)`: system instruction as the `instructions` field (or a
  system input item — whichever the API accepts for cache-stable prefixes; verify live),
  user messages as `{role:'user'}` input items, tool results as `function_call_output`
  items keyed by `call_id`.
- **Assistant turns replay their `providerState` verbatim**: the provider stores the
  response's raw output items (reasoning items with `encrypted_content`, message items,
  `function_call` items) in `providerState` and re-submits them unchanged as input items
  on the next round-trip. This is the whole point of the provider — reasoning continuity.
  **Scope: intra-turn.** The replay covers tool-loop iterations within one `runAgent`
  invocation, where `providerState` lives in the in-memory message array. Across separate
  user turns, chat history is rebuilt as flattened text without `providerState` — true for
  every provider, by architecture (context.ts builds plain assistant messages). Not a bug
  to fix: cross-turn encrypted reasoning would require persisting provider-specific state
  to `chat_messages`.
- Fallback: an assistant message without xai `providerState` (e.g. history written by a
  different provider after a model switch) degrades to a plain assistant message item
  from `text` + reconstructed function calls, mirroring how openrouter.ts handles it.

### Streaming

Accumulate SSE events:
- `response.output_text.delta` → yield `{type:'text'}`.
- reasoning-summary deltas (`response.reasoning_summary_text.delta` or equivalent) →
  yield `{type:'thinking'}` (loop currently drops these; harmless).
- function-call argument deltas accumulate per output item; on completion parse with the
  same malformed-args semantics as openrouter.ts (`argsMalformed` flag, empty-args warn,
  no personal data in logs).
- `response.completed` carries usage: map `input_tokens` → `inTokens`, `output_tokens`
  → `outTokens`, `input_tokens_details.cached_tokens` → `cachedInTokens`. No `costUsd`
  (xAI doesn't return cost) → cost.ts estimates from the pricing table.
- Thread `req.signal` into the SDK call (TURN_MAX_MS watchdog; the openrouter
  empty-bubble incident must not repeat).
- Final `{type:'turn'}` with `providerState` = raw output items + collected text.

### Thinking level

`ThinkingLevel` → xAI `reasoning_effort` (a `reasoning: { effort }` request field —
verify exact shape live): `minimal|low → low`, `medium → medium`, `high|xhigh → high`.
Grok reasoning cannot be disabled.

## Registry & env

- `LLM_PROVIDER=xai` accepted by `buildProvider`; error message's valid-values list
  updated.
- `XAI_API_KEY` required (requireEnv). Model envs mirror the openrouter pattern:
  `XAI_MODEL` (sensitive/default lane, required), `XAI_MODEL_COMPACTION` (required by
  the compaction lane, no fallback), `XAI_MODEL_NONPERSONAL` via
  `LLM_PROVIDER_NONPERSONAL=xai`. `isCompactionEnabled()` extended accordingly.
- `XAI_BASE_URL` optional (default `https://api.x.ai/v1`); enables the EU regional
  endpoint `eu-west-1.api.x.ai` later. No provider-routing pin — single first-party
  vendor; data-protection posture is `store: false` + the xAI DPA (sub-processors doc
  update is out of scope until this is actually used in prod).
- `.env.example` gains the XAI_* block.

## Cost

`PRICE_PER_MTOK` in cost.ts gains `'x-ai/grok-4.5': { input: 2.00, output: 6.00,
cachedInput: 0.50 }` and the existing `x-ai/grok-4.3` row's `cachedInput: 0` is corrected
to xAI's real cache-read rate (0.25× input). Spend gates (`assertLlmAllowed`) work
unchanged — they read `llm_calls`, which `recordLlmCall` fills from the usage event.

## Testing & validation

- **Unit tests** (`tests/server/llm/providers/xai.test.ts`), mocking the `openai` module
  at the boundary (canonical loop.test.ts pattern; no network): input translation
  (system, user, tool results, providerState replay incl. encrypted reasoning,
  no-providerState fallback), streaming accumulation (text, multi-tool-call, malformed
  args), usage mapping incl. cached tokens, `store:false` + `include` always present,
  thinking-level mapping, abort-signal threading, registry selection + requireEnv errors.
- **Live smoke script** (`scripts/xai-smoke.ts`, run manually, needs `XAI_API_KEY`):
  against `grok-4.3` (grok-4.5 is EU-blocked): (1) two-request cache-hit check on a
  shared prefix, (2) tool round-trip with a tool result and encrypted-reasoning replay,
  (3) reasoning_effort accepted. Not part of `pnpm test`.
- Existing suites (`pnpm test`, `tsc`, `lint`, `pnpm test:e2e`) must stay green; e2e is
  unaffected (LLM_MOCK short-circuits before the registry reaches xai).

## Rollout

Ships dark. Later enablement is an env-only change (prod host `.env`: `LLM_PROVIDER=xai`,
`XAI_API_KEY`, `XAI_MODEL=grok-4.5` once EU-available). Note the compaction lane follows
`LLM_PROVIDER`, so a prod switch also requires `XAI_MODEL_COMPACTION` (there is no
per-lane provider override for compaction today; adding one is out of scope). Before any
prod switch: trainer-eval baseline comparison per the established harness.
