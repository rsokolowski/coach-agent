# Trainer LLM provider switch — design

Status: design (pre-implementation)
Date: 2026-06-17
Author: project author (with Claude collaboration)

## 1. Motivation

The trainer loop is hardcoded to Google Gemini via `@google/genai`. The photo-describer
decoupling ([2026-06-16-photo-describer-decoupling-design.md](2026-06-16-photo-describer-decoupling-design.md))
deliberately made the trainer **text-only** and named the remaining blocker to a model
swap: *"the lack of any provider abstraction."* This design builds that abstraction.

Goals driving it (from brainstorming): **avoid vendor lock-in / resilience** (fail over
if Gemini degrades, hikes prices, or rate-limits), **cost reduction** (DeepSeek V4 Pro is
~$0.44/$0.87 per Mtok vs Gemini 3.5 Flash $1.50/$9.00), and **experiment & compare**
(run the same prompts/tools across models). The user already uses **OpenRouter** in other
projects, so non-Gemini access goes through OpenRouter (one OpenAI-compatible gateway,
one key, any model by slug) rather than coupling to each vendor's API.

## 2. Goals and non-goals

### Goals
- The **trainer loop** (`runAgent` in `loop.ts`) runs on either Gemini-direct or any
  OpenRouter model, selected by env. Default `gemini` → zero behavior change.
- `loop.ts`, `context.ts`, and `types.ts` stop importing `@google/genai`. The agent works
  against a **provider-neutral** conversation + streaming model.
- App capability is fully preserved on non-Gemini providers — including web search, which
  today rides on Gemini's built-in grounding (replaced by a tool; see §6).
- Cost is recorded accurately for every provider; the per-user daily budget guard keeps
  working unchanged across providers.
- Switching providers/models is a one-line env change; the mock + e2e keep working.

### Non-goals
- **Vision swap.** Photo/video description (`photos/describe.ts`, `exercises/research.ts`)
  stays on Gemini. The trainer is text-only, so it doesn't need a multimodal alternative.
- **Switching the internal tool-LLM calls** (`research` Pro escalation, `web_fetch`
  extraction). They remain Gemini-direct; orthogonal model roles.
- **Per-user / per-run provider selection.** Single global env var for v1 (n=1 / single
  VM). Per-user selection is a later decision if the small group wants different models.
- **Mid-conversation provider switching.** Provider is fixed per agent run; see §3.
- **Purging `@google/genai` from the 20 tool files.** Their schemas keep using `Type.*`;
  a converter bridges them (§5). A full Zod-derived migration is a possible later cleanup.

### Consequence to accept (decided)
In trainer-loop-only scope, **Gemini stays a hard dependency** even when the trainer is an
OpenRouter model: vision uses it, and the new `web_search` tool calls Gemini grounding
under the hood (§6). `GEMINI_API_KEY` remains required. This is the intended trade: the
expensive, high-volume *trainer brain* becomes swappable; cheap low-volume side-roles stay
on Gemini. (Full Gemini independence would need a 3rd-party search API + a multimodal
alternative — out of scope; the path is noted in §13.)

## 3. The boundary — a neutral provider interface

One new module, `src/server/llm/provider.ts`, defines provider-agnostic types and the
interface every adapter implements. Nothing above the adapter layer knows the wire format.

```ts
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export type LlmTextPart = { type: 'text'; text: string };
export type LlmToolCall = { id: string; name: string; args: Record<string, unknown> };

export type LlmMessage =
  | { role: 'user'; parts: LlmTextPart[] }            // preamble, user turns, tool-result turns
  | { role: 'assistant'; text: string; toolCalls: LlmToolCall[]; providerState?: unknown }
  | { role: 'tool'; toolCallId: string; name: string; result: unknown };

export type NeutralTool = { name: string; description: string; parameters: object }; // JSON Schema

export type LlmStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }                          // currently dropped by the loop
  | { type: 'citation'; uri: string; title?: string }
  | { type: 'usage'; inTokens: number; outTokens: number; cachedInTokens: number; costUsd?: number }
  | { type: 'turn'; assistant: Extract<LlmMessage, { role: 'assistant' }> }; // FINAL event

export interface LlmProvider {
  readonly name: string;     // 'gemini' | 'openrouter' | 'mock' — for logging/selection
  readonly modelId: string;  // concrete model id, recorded in llm_calls.model (§9)
  streamTurn(req: {
    system: string;
    messages: LlmMessage[];
    tools: NeutralTool[];
    thinking: ThinkingLevel;
  }): AsyncIterable<LlmStreamEvent>;
}
```

**Key design move — opaque `providerState`.** When the model emits tool calls, the adapter
ends the stream with a single `turn` event carrying the fully-assembled assistant message,
including `providerState`: a blob the adapter stashes and **replays verbatim** on the next
`streamTurn`. For Gemini that's the raw `Part[]` (with thought-signatures, which Gemini 3.x
requires echoed back); for OpenRouter it's `{ content, tool_calls }`. The loop never
reconstructs provider-native state — it just pushes the assistant message it was handed,
appends tool-result messages, and re-invokes.

**Why mid-run only.** Chat history *across user turns* is rebuilt from plain text every
turn (`context.ts` builds from `recentMessages`, not from stored raw parts). So
`providerState` lives only **within one turn's tool loop**. Switching providers between
turns is therefore always safe — no foreign provider state is ever replayed.

## 4. Loop & context become provider-neutral

- **`loop.ts`** drops the `@google/genai` import. It calls `getProvider()` (§8) →
  `provider.streamTurn({ system, messages, tools, thinking })`, and consumes neutral
  events: `text` → emit `message_delta` + accumulate; `citation` → collect; `usage` →
  record cost (§9); `turn` → the assembled assistant message. After the stream: if
  `assistant.toolCalls` is empty → extract form + emit `final`; else push the assistant
  message, execute each tool call (unchanged: audit + `tool_use`/`tool_result` events),
  push one `{role:'tool'}` message per call, and loop. `MAX_ITERATIONS`, the budget guard,
  and the `AgentEvent` output contract to the UI are **unchanged**.
- **`context.ts`** `buildInitialContents` → `buildInitialMessages` returning
  `LlmMessage[]`. Same logic — structured preamble as a `user` message, history role
  mapping (`assistant`↔`model` collapses to neutral `assistant`/`user`), the time-prefix
  conventions, and photo-description **text** parts — emitting neutral types instead of
  `Content[]`/`Part[]`. `buildSystemInstruction` is unchanged (returns the system string).

## 5. Tool schemas — neutralization (low-risk path)

`ToolDef.parameters` is authored today as a Gemini `Schema` (`Type.OBJECT`, …) in 20
tested tool files. Rather than churn all of them:

- Add `toJsonSchema(schema)` in `provider.ts` (or a small `schema.ts`): recursively maps
  the Gemini `Type` enum → lowercase JSON-Schema `type`, carrying `properties`, `items`,
  `required`, `description`, `enum`, `nullable` (the subset the tools actually use).
- The **Gemini adapter** passes `ToolDef.parameters` through as-is.
- The **OpenRouter adapter** runs each through `toJsonSchema` into
  `tools[].function.parameters`.
- A unit test reflects **every registered tool** through `toJsonSchema` and asserts the
  output is valid JSON Schema (catches an unmapped construct the day a tool adds one).

`ToolDef` and the tool files are otherwise untouched. (Later cleanup, noted not done: every
tool already has a Zod schema; deriving JSON Schema from Zod would delete the hand-written
Gemini schemas and remove `@google/genai` from tool files entirely. YAGNI for v1.)

## 6. `web_search` tool — replaces grounding for all providers (decided)

Today the trainer's only web search is Gemini's built-in grounding
(`loop.ts`: `{ googleSearch: {} }` + `toolConfig.includeServerSideToolInvocations`, with
citations read from `groundingMetadata`). OpenRouter models can't use it. **Decision: drop
native grounding entirely and give every provider web search via one explicit tool** — so
behavior is identical across providers (fair A/B), citations are consistent, and the Gemini
adapter loses its grounding special-casing.

- New `src/server/agent/tools/web-search.ts`, registered in `tools/index.ts` (available to
  all providers). Input `{ query: string, max_results?: number }`.
- `execute` calls Gemini `generateContent` with `{ googleSearch: {} }` + minimal thinking
  (the same grounding, now invoked explicitly), returns `{ summary, citations: [{uri,title}] }`,
  and records its own cost. Appends to `agent_audit` per the mutation/tool rule.
- The loop collects citations **from `web_search` tool results** and attaches them to the
  final `AgentEvent` — replacing the old `groundingMetadata` path. UI citation rendering is
  unchanged.
- `prompts/system.en.md`: add `web_search` to the Tools section and instruct the agent to
  call it explicitly (instead of relying on implicit grounding). This is the one prompt
  change. (`web_fetch` already references "after web_search", so the framing fits.)
- The Gemini adapter no longer adds `googleSearch`/`toolConfig`.

## 7. Provider adapters

### `src/server/llm/providers/gemini.ts`
Wraps today's `@google/genai` code (moved out of `loop.ts`/`gemini.ts`):
- Neutral → request: `system` → `systemInstruction`; messages → `Content[]`. An
  `assistant` message with `providerState` replays the raw `Part[]` verbatim (preserves
  thought-signatures); consecutive `tool` messages coalesce into one `user` content of
  `functionResponse` parts. `thinking` → `thinkingConfig.thinkingLevel` (existing
  `THINKING_LEVEL_MAP`). Tools → `functionDeclarations` (schemas pass through).
- Stream chunks → neutral events: `part.text` → `text`; `part.thought` → `thinking`
  (loop drops it); `functionCall` parts accumulate; `usageMetadata` → `usage`; final
  `turn` event with `{ text, toolCalls, providerState: accumulatedModelParts }`.
- Cost: existing `PRICE_PER_MTOK` (now in `cost.ts`, §9).

### `src/server/llm/providers/openrouter.ts`
Uses the `openai` npm SDK: `new OpenAI({ baseURL: OPENROUTER_BASE_URL, apiKey:
OPENROUTER_API_KEY, defaultHeaders: { 'HTTP-Referer', 'X-Title' } })`.
- Neutral → request: `system` → `{ role:'system' }`; `user` parts joined to a content
  string; `assistant` with `providerState` replays `{ content, tool_calls }`; `tool` →
  `{ role:'tool', tool_call_id, content: JSON.stringify(result) }`. Tools → OpenAI function
  tools (params via `toJsonSchema`). `thinking` → unified `reasoning: { effort: <level>,
  exclude: true }` passed in the request body (`exclude: true` since the trainer UI doesn't
  surface thoughts and we don't replay reasoning across turns). **Never** also send the
  legacy `reasoning_effort` (→ 400).
- Stream (`stream: true`): accumulate `choices[].delta.content` → `text` events;
  `choices[].delta.tool_calls[]` index-accumulate (name + `arguments` JSON fragments) into
  `LlmToolCall`s (parse `arguments` once complete); `delta.reasoning_details` → `thinking`
  (dropped). The **final chunk's `usage`** → `usage` event with the real `costUsd`. Final
  `turn` event with `{ text, toolCalls, providerState: { content, tool_calls } }`.
- Cost: record `usage.cost` directly (§9).

## 8. Selection & config — `src/server/llm/registry.ts`

`getProvider()` reads `LLM_PROVIDER` (default `gemini`), constructs the adapter, validates
its key is present, and fails fast with a clear message. `LLM_MOCK=true` returns the mock
provider regardless of `LLM_PROVIDER` (§10).

| Role | Env | Default |
|---|---|---|
| Provider switch | `LLM_PROVIDER` = `gemini` \| `openrouter` | `gemini` |
| Gemini | `GEMINI_API_KEY`, `GEMINI_MODEL` | existing |
| OpenRouter | `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_BASE_URL` | base `https://openrouter.ai/api/v1` |
| Attribution (optional) | `OPENROUTER_APP_URL`, `OPENROUTER_APP_TITLE` | unset |
| Reasoning | `TRAINER_THINKING_LEVEL` (falls back to `GEMINI_THINKING_LEVEL`) | `medium` |

`OPENROUTER_MODEL` examples: `x-ai/grok-4.3`, `deepseek/deepseek-v4-pro`. Switching models
= changing that one string. `GEMINI_API_KEY` stays required regardless (vision +
`web_search`). One `openai` dependency is added (no native postinstall → no
`onlyBuiltDependencies` entry needed).

## 9. Cost accounting

Move `PRICE_PER_MTOK` + `estimateCostUsd` + `recordLlmCall` out of `gemini.ts` into a
provider-neutral `src/server/llm/cost.ts`. `recordLlmCall` gains an optional `costUsd`
override — when provided (the OpenRouter path) it is recorded as-is and estimation is
skipped; otherwise cost is computed from `PRICE_PER_MTOK` as today. The `llm_calls` schema
is unchanged (`model` is text).

- **Gemini adapter**: usage from `usageMetadata`; cost via `estimateCostUsd` +
  `PRICE_PER_MTOK` (as today).
- **OpenRouter adapter**: usage ships in the **final SSE chunk automatically** (no request
  param — `usage:{include:true}` / `stream_options.include_usage` are deprecated no-ops).
  Read `usage.cost` (authoritative USD), `usage.prompt_tokens` → inTokens,
  `usage.completion_tokens` → outTokens (includes reasoning tokens, same as Gemini bills
  thinking), `usage.prompt_tokens_details.cached_tokens` → cachedInTokens. **Record the
  real `usage.cost`** — no price table for OpenRouter models. Defensive fallback: if `cost`
  is absent, log a warning and record `0` (token counts still stored).
- `llm_calls.model` stores the concrete model id (`gemini-3.5-flash`,
  `deepseek/deepseek-v4-pro`, …) so spend is attributable per model.
- The per-user daily budget guard (`budget.ts`) reads `llm_calls.cost_usd` and works across
  providers with **no change**.

## 10. Mock & testing

- **Mock provider** `src/server/llm/providers/mock.ts` implements `LlmProvider`, porting
  `gemini-mock.ts`'s keyword logic to emit **neutral events** (text events + a final `turn`
  with `toolCalls`). The recognised patterns (`echo`, `form`, `thinking`, `zamykasz dzień`,
  `porownaj zdjecia`, comeback/reconcile, …) are preserved. Selected when `LLM_MOCK=true`.
  This actually simplifies the mock (no nested `candidates/parts`). The describer keeps its
  own mock branch in the existing path (vision is unchanged).
- **Tests** (project rule #9 — no real network/DB):
  - `openrouter.ts` adapter against a **mocked `openai` client**: neutral→request
    translation, streamed `tool_calls` index-accumulation, multi-tool turn, reasoning-drop,
    usage/cost mapping, `providerState` replay.
  - `toJsonSchema` over every registered tool (§5).
  - `gemini.ts` adapter: existing loop tests adapt to the provider boundary (still mock at
    the module boundary); assert behavior unchanged + no `@google/genai` import in `loop.ts`.
  - Mock provider keeps `loop.test.ts` and e2e green.
- **Real-provider validation** is a **manual smoke test per provider** (set env, run a chat
  turn that exercises a tool + web_search), consistent with how every prior phase was
  verified. No real OpenRouter call in CI/tests.

## 11. Verified provider facts (OpenRouter, June 2026)

Sources fetched during design:
- Models / pricing / params: [openrouter.ai/x-ai/grok-4.3](https://openrouter.ai/x-ai/grok-4.3),
  [openrouter.ai/deepseek/deepseek-v4-pro](https://openrouter.ai/deepseek/deepseek-v4-pro)
- Usage & cost: [Usage Accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting)
- Reasoning: [Reasoning Tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)

| | Grok 4.3 | DeepSeek V4 Pro |
|---|---|---|
| Slug | `x-ai/grok-4.3` | `deepseek/deepseek-v4-pro` |
| Price in / out (per Mtok) | $1.25 / $2.50 | $0.435 / $0.87 |
| Reasoning effort | none/low/medium/high (default low) | high / xhigh |
| Tools / tool_choice | yes | yes (+ structured outputs) |
| Context | 1M (tiered >200k) | 1M |

- **Connection**: `https://openrouter.ai/api/v1`, Bearer key, official `openai` SDK works
  via `baseURL` + `apiKey`; optional `HTTP-Referer` / `X-Title` attribution headers.
- **Reasoning param**: unified `reasoning: { effort?, max_tokens?, exclude?, enabled? }`;
  effort values `xhigh|high|medium|low|minimal|none`; reasoning text streams in
  `choices[].delta.reasoning_details`. Don't also send `reasoning_effort` (→ 400). Effort
  semantics vary per model; OpenRouter maps/clamps our level per model (we don't
  special-case). Our `ThinkingLevel` maps name-for-name onto `effort`.
- **Usage**: always in the final SSE chunk; fields `cost`, `cost_details.upstream_inference_cost`,
  `prompt_tokens`, `completion_tokens`, `total_tokens`,
  `completion_tokens_details.reasoning_tokens`, `prompt_tokens_details.cached_tokens`,
  `prompt_tokens_details.cache_write_tokens`.
- **Legacy note**: DeepSeek's `deepseek-chat` / `deepseek-reasoner` endpoints retire
  2026-07-24; V4 (`deepseek-v4-pro` / `deepseek-v4-flash`) is current.

(Pin pricing as last-verified 2026-06-17; OpenRouter reports real per-call cost regardless,
so the table is informational for the OpenRouter path — only the Gemini table feeds cost
math.)

## 12. Rollout

- Default `LLM_PROVIDER=gemini` → prod behavior unchanged on deploy. The provider swap is
  inert until the env says otherwise.
- Add the new env to `.env.example` and the deploy runbook (`docs/deploy.md`).
- Switch is opt-in: set `LLM_PROVIDER=openrouter` + `OPENROUTER_API_KEY` +
  `OPENROUTER_MODEL`, smoke-test a real turn, then rely on it.
- Update the roadmap (`docs/superpowers/plans/00-roadmap.md`): this removes the
  "no provider abstraction" blocker flagged by the photo-describer spec.

## 13. Risks

- **Coaching quality / tool reliability on a new model.** The 20-tool Polish coaching loop
  was tuned on Gemini. A new model may call tools worse or write weaker Polish. Mitigation:
  gemini stays the default; switching is per-deploy and reversible by one env var; validate
  by smoke test before relying on a model.
- **Reasoning-replay assumption.** We `exclude` reasoning and don't replay it across the
  tool loop (providerState carries only `content` + `tool_calls`). True for Grok/DeepSeek;
  if a future model needs reasoning echoed back for correct tool chaining, revisit the
  OpenRouter adapter's `providerState`.
- **`toJsonSchema` coverage.** A tool using a Gemini `Schema` construct the converter
  doesn't map would break only on the OpenRouter path. The all-tools reflection test guards
  this; the Gemini path is unaffected.
- **OpenRouter as a new dependency.** For non-Gemini, OpenRouter becomes the hop that can
  fail. Acceptable: it's a thin multi-provider gateway with its own routing/failover, and
  flipping `LLM_PROVIDER=gemini` is the instant fallback.
- **Cost trust.** We record OpenRouter's reported `usage.cost` rather than computing it.
  Acceptable (it's the authoritative charge); the `0`-fallback + warning catches a missing
  field without crashing the turn.

## 14. Out of scope (restated)

Vision/video provider swap; switching the internal `research`/`web_fetch` tool-LLM calls;
per-user / per-run provider selection; mid-conversation switching; full Gemini independence
(would need a 3rd-party `web_search` backend + a multimodal alternative); Zod-derived tool
schemas. Each is a separate, later decision this design deliberately leaves open.
