# Trainer LLM provider switch — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the trainer agent loop run on either Gemini-direct or any OpenRouter model (Grok 4.3, DeepSeek V4 Pro, …) selected by env, behind a provider-neutral interface, with no loss of app capability.

**Architecture:** A neutral `LlmProvider` interface (`provider.ts`) abstracts the LLM. `loop.ts`/`context.ts`/`types.ts` go provider-neutral and drop `@google/genai`. Three adapters implement the interface: `gemini.ts` (wraps today's SDK code), `openrouter.ts` (`openai` SDK → OpenRouter), `mock.ts` (offline). A `registry` picks the active provider from env. Gemini's built-in web grounding is replaced by an explicit `web_search` tool available to all providers.

**Tech Stack:** TypeScript (strict, `noUncheckedIndexedAccess`), `@google/genai` (Gemini adapter + vision + internal tool calls only), `openai` npm SDK (OpenRouter adapter), Vitest 4, Drizzle/Postgres.

**Design source:** `docs/superpowers/specs/2026-06-17-llm-provider-switch-design.md`. Read it first.

## Global Constraints

- TypeScript strict + `noUncheckedIndexedAccess`; imports use the `@/...` alias.
- No real LLM or DB in unit tests — mock at the module boundary (`vi.mock(...)`). (CLAUDE.md rule #9)
- Server-only code under `src/server/`; never imported into `src/ui/` or pages without the `'use client'`/route boundary.
- Localization split: English meta (code, status enums, tool names), Polish content (user-visible text). (rule #5)
- Every mutation tool appends to `agent_audit`. (rule #3)
- `thinkingLevel` enum, not numeric budget. (rule #6)
- The agent loop is a single async generator; do not fork it. (rule #2)
- No new heavy abstractions (LangChain/Vercel AI SDK); `openai` is a direct provider SDK and is allowed. (rule #8)
- Default `LLM_PROVIDER=gemini` → zero behavior change. The swap must be inert until env says otherwise.
- Commit after each task with a scoped prefix (`llm:`, `agent:`, `test:`, `chore:`). End commit messages with the `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>` trailer.
- Run `pnpm test` and `pnpm exec tsc --noEmit` green before marking a task done.

## File Structure

**Create:**
- `src/server/llm/provider.ts` — neutral types (`ThinkingLevel`, `LlmMessage`, `LlmToolCall`, `NeutralTool`, `ToolParameters`, `LlmStreamEvent`, `LlmProvider`) + `toJsonSchema()`.
- `src/server/llm/cost.ts` — `PRICE_PER_MTOK`, `estimateCostUsd`, `recordLlmCall` (moved from `gemini.ts`, + optional `costUsd` override).
- `src/server/llm/providers/gemini.ts` — Gemini adapter.
- `src/server/llm/providers/openrouter.ts` — OpenRouter adapter (`openai` SDK).
- `src/server/llm/providers/mock.ts` — mock provider (neutral events).
- `src/server/llm/registry.ts` — `getProvider()`.
- `src/server/agent/tools/web-search.ts` — new tool.
- `scripts/eval-providers.ts` — real-LLM eval harness.
- Test files alongside under `tests/server/llm/...` and `tests/server/agent/...`.

**Modify:**
- `src/server/agent/types.ts` — `ToolDef.parameters: ToolParameters`; drop `@google/genai` import.
- `src/server/agent/tools/index.ts` — `neutralTools(): NeutralTool[]` replaces `geminiTools()`; drop `@google/genai` import.
- `src/server/agent/context.ts` — `buildInitialMessages(): Promise<LlmMessage[]>` replaces `buildInitialContents`; drop `@google/genai`.
- `src/server/agent/loop.ts` — provider-neutral; drop `@google/genai`; citations from `web_search` results.
- `src/server/llm/gemini.ts` — keep the genai client + model ids + `generateAgentStream` (vision/internal-tool path); re-export moved cost fns or update importers.
- `src/server/llm/gemini-mock.ts` — add a `web_search` branch; keep describer/internal branches.
- `src/server/agent/prompts/system.en.md` — document `web_search`; drop implicit-grounding wording.
- `.env.example` — new env vars.
- `docs/deploy.md`, `docs/superpowers/plans/00-roadmap.md` — env + roadmap note.

---

### Task 1: Neutral provider types + `toJsonSchema`

**Files:**
- Create: `src/server/llm/provider.ts`
- Test: `tests/server/llm/provider.test.ts`

**Interfaces:**
- Produces:
  - `ThinkingLevel = 'minimal'|'low'|'medium'|'high'`
  - `ToolParameters` — structural Gemini-like schema: `{ type: string; description?: string; properties?: Record<string,ToolParameters>; items?: ToolParameters; required?: string[]; enum?: string[]; nullable?: boolean }`
  - `LlmTextPart = { type:'text'; text:string }`
  - `LlmToolCall = { id:string; name:string; args:Record<string,unknown> }`
  - `LlmMessage` (union: `user`/`assistant`/`tool` per spec §3)
  - `LlmAssistantMessage = Extract<LlmMessage,{role:'assistant'}>`
  - `NeutralTool = { name:string; description:string; parameters:ToolParameters }`
  - `LlmStreamEvent` (union: `text`/`thinking`/`citation`/`usage`/`turn` per spec §3; `usage` has optional `costUsd`)
  - `LlmProvider` interface with `name`, `modelId`, `streamTurn(req)`
  - `toJsonSchema(p: ToolParameters): Record<string,unknown>` — recursively lowercases `type`, recurses `properties`/`items`, carries `description`/`required`/`enum`; maps `nullable:true` → `type:[t,'null']`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { toJsonSchema, type ToolParameters } from '@/server/llm/provider';

describe('toJsonSchema', () => {
  it('lowercases types and recurses into properties, items, enum, required', () => {
    const gem: ToolParameters = {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING', description: 'a name' },
        tags: { type: 'ARRAY', items: { type: 'STRING' } },
        kind: { type: 'STRING', enum: ['a', 'b'] },
      },
      required: ['name'],
    };
    expect(toJsonSchema(gem)).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', description: 'a name' },
        tags: { type: 'array', items: { type: 'string' } },
        kind: { type: 'string', enum: ['a', 'b'] },
      },
      required: ['name'],
    });
  });

  it('maps nullable to a null union', () => {
    expect(toJsonSchema({ type: 'STRING', nullable: true })).toEqual({ type: ['string', 'null'] });
  });
});
```

- [ ] **Step 2: Run test, verify it fails** — `pnpm test tests/server/llm/provider.test.ts` → FAIL (module/exports missing).
- [ ] **Step 3: Implement `provider.ts`** — the types above + `toJsonSchema`. `toJsonSchema` lowercases `type` (`String(p.type).toLowerCase()`), recurses `properties` (object map) and `items`, copies `description`/`required`/`enum` when present, and for `nullable:true` emits `type:[lc,'null']` instead of a scalar. Keep it a pure function, no imports.
- [ ] **Step 4: Run test, verify it passes.**
- [ ] **Step 5: `pnpm exec tsc --noEmit`** → clean.
- [ ] **Step 6: Commit** — `git commit -m "llm: add neutral provider types + toJsonSchema"`.

---

### Task 2: `cost.ts` — move cost helpers, add `costUsd` override

**Files:**
- Create: `src/server/llm/cost.ts`
- Modify: `src/server/llm/gemini.ts` (remove moved fns; keep client/model ids/`generateAgentStream`), `src/server/photos/describe.ts`, `src/server/agent/tools/research.ts`, `src/server/agent/tools/web-fetch.ts`, `src/server/exercises/research.ts` (update `recordLlmCall`/`estimateCostUsd` imports to `@/server/llm/cost`)
- Test: `tests/server/llm/cost.test.ts`

**Interfaces:**
- Produces: `PRICE_PER_MTOK`, `estimateCostUsd(model,inTok,outTok,cachedInTok?)`, `recordLlmCall(args: { userId; model; inTokens; outTokens; cachedInTokens?; costUsd? })`. When `costUsd` is provided it is recorded verbatim; otherwise computed via `estimateCostUsd`.
- Consumes: `db`, `llmCalls` (Task uses existing schema unchanged).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const insertValues = vi.fn().mockResolvedValue(undefined);
vi.mock('@/server/db/client', () => ({ db: { insert: () => ({ values: insertValues }) } }));
vi.mock('@/server/db/schema', () => ({ llmCalls: {} }));

import { estimateCostUsd, recordLlmCall } from '@/server/llm/cost';

beforeEach(() => insertValues.mockClear());

describe('cost', () => {
  it('estimates gemini-3.5-flash cost', () => {
    expect(estimateCostUsd('gemini-3.5-flash', 1_000_000, 0, 0)).toBeCloseTo(1.5, 5);
  });
  it('records the explicit costUsd override verbatim when provided', async () => {
    await recordLlmCall({ userId: 'u', model: 'x-ai/grok-4.3', inTokens: 100, outTokens: 50, costUsd: 0.0123 });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ costUsd: '0.0123' }));
  });
  it('computes cost when no override is given', async () => {
    await recordLlmCall({ userId: 'u', model: 'gemini-3.5-flash', inTokens: 1_000_000, outTokens: 0 });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ costUsd: '1.5000' }));
  });
});
```

- [ ] **Step 2: Run test, verify it fails.**
- [ ] **Step 3: Implement `cost.ts`** — move `PRICE_PER_MTOK` (keep the comment + Gemini rows; add informational rows `'x-ai/grok-4.3': { input:1.25, output:2.50, cachedInput:0 }`, `'deepseek/deepseek-v4-pro': { input:0.435, output:0.87, cachedInput:0 }`), `estimateCostUsd`, and `recordLlmCall` from `gemini.ts`. Add optional `costUsd` to `recordLlmCall`: `const cost = args.costUsd ?? estimateCostUsd(...)`. Keep `.toFixed(4)` formatting; when override is given, format it the same way (`cost.toFixed(4)`).
- [ ] **Step 4: Update `gemini.ts`** — delete the moved fns; `import { recordLlmCall } from '@/server/llm/cost'` is no longer needed there. Update the four other importers to `@/server/llm/cost`.
- [ ] **Step 5: Run test + `pnpm test` (whole suite) + `pnpm exec tsc --noEmit`** → green (existing tests that imported from `gemini.ts` may need their import path fixed — fix them).
- [ ] **Step 6: Commit** — `git commit -m "llm: extract cost.ts with optional costUsd override"`.

---

### Task 3: `types.ts` + `tools/index.ts` go neutral

**Files:**
- Modify: `src/server/agent/types.ts`, `src/server/agent/tools/index.ts`
- Test: `tests/server/agent/tools/neutral-tools.test.ts`

**Interfaces:**
- Produces: `ToolDef.parameters: ToolParameters`; `neutralTools(): NeutralTool[]` from `tools/index.ts`. `allTools`/`toolByName` unchanged.
- Consumes: `ToolParameters`, `NeutralTool` (Task 1).

**Note:** The 20 tool files keep authoring `parameters` with `Type.OBJECT` from `@google/genai`. `Type.OBJECT`'s value is the string `'OBJECT'`, assignable to `ToolParameters.type: string`, so no tool-file edits are needed. Verify with `tsc`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { neutralTools, allTools } from '@/server/agent/tools';
import { toJsonSchema } from '@/server/llm/provider';

describe('neutralTools', () => {
  it('exposes every tool as a NeutralTool with convertible params', () => {
    const tools = neutralTools();
    expect(tools.length).toBe(allTools.length);
    for (const t of tools) {
      expect(typeof t.name).toBe('string');
      expect(typeof t.description).toBe('string');
      const js = toJsonSchema(t.parameters);
      expect(js.type).toBe('object'); // every tool's root schema is an object
    }
  });
});
```

- [ ] **Step 2: Run test, verify it fails.**
- [ ] **Step 3: Edit `types.ts`** — replace `import type { Schema } from '@google/genai'` with `import type { ToolParameters } from '@/server/llm/provider'`; change `parameters: Schema` → `parameters: ToolParameters`.
- [ ] **Step 4: Edit `tools/index.ts`** — remove `import type { Tool } from '@google/genai'`; replace `geminiTools()` with:

```ts
import type { NeutralTool } from '@/server/llm/provider';
export function neutralTools(): NeutralTool[] {
  return allTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
}
```

- [ ] **Step 5: Run test + `pnpm exec tsc --noEmit`** → clean (every tool's `Type.*` schema must satisfy `ToolParameters`; if `tsc` flags a construct, widen `ToolParameters` minimally to cover it).
- [ ] **Step 6: Commit** — `git commit -m "agent: neutral ToolDef.parameters + neutralTools()"`.

---

### Task 4: Gemini adapter

**Files:**
- Create: `src/server/llm/providers/gemini.ts`
- Test: `tests/server/llm/providers/gemini.test.ts`

**Interfaces:**
- Produces: `class GeminiProvider implements LlmProvider` (or a factory `geminiProvider(modelId): LlmProvider`). `streamTurn` yields `LlmStreamEvent`s.
- Consumes: `generateAgentStream` (`@/server/llm/gemini`), `recordLlmCall`/`estimateCostUsd` (`@/server/llm/cost`), neutral types (Task 1), `THINKING_LEVEL_MAP` (move the map here from `loop.ts`).

**Translation rules (spec §7):**
- `system` → `config.systemInstruction`. Messages → `Content[]`: `user` → `{role:'user', parts:[{text}...]}`; `assistant` with `providerState` → replay `providerState as Part[]` verbatim (`{role:'model', parts}`); consecutive `tool` messages coalesce into one `{role:'user', parts:[{functionResponse:{id:toolCallId,name,response:{result}}}]}`.
- `tools` → `[{ functionDeclarations: tools.map(t => ({name,description,parameters:t.parameters})) }]`. **No** `googleSearch`/`toolConfig`.
- `thinking` → `config.thinkingConfig.thinkingLevel = THINKING_LEVEL_MAP[thinking]`.
- Stream chunk parts: accumulate into `accumulatedModelParts`; `part.thought` → `{type:'thinking',delta:part.text}`; `part.text` → `{type:'text',delta}`; `part.functionCall` → collect into `LlmToolCall[]`. `usageMetadata` → `{type:'usage', inTokens, outTokens, cachedInTokens}` (no `costUsd` → loop computes). After stream: emit `{type:'turn', assistant:{ text, toolCalls, providerState: accumulatedModelParts }}`.
- `name='gemini'`, `modelId` from constructor (defaults `MODEL_ID`).

- [ ] **Step 1: Write the failing test** — mock `@/server/llm/gemini`'s `generateAgentStream` to return an async iterable of two canned chunks (one text part, one with a `functionCall` + `usageMetadata`). Assert the adapter yields a `text` event, then a `usage` event, then a `turn` event whose `assistant.toolCalls[0].name` matches and `providerState` is the raw parts array.

```ts
import { describe, it, expect, vi } from 'vitest';
vi.mock('@/server/llm/gemini', () => ({
  generateAgentStream: vi.fn(async () => ({
    async *[Symbol.asyncIterator]() {
      yield { candidates: [{ content: { parts: [{ text: 'Cześć' }] } }] };
      yield { candidates: [{ content: { parts: [{ functionCall: { id: 'c1', name: 'echo', args: { message: 'x' } } }] } }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, cachedContentTokenCount: 0 } };
    },
  })),
  MODEL_ID: 'gemini-3.5-flash',
  THINKING_LEVEL: 'medium',
}));
import { geminiProvider } from '@/server/llm/providers/gemini';
// iterate streamTurn(...) collecting events; assert text/usage/turn as above.
```

- [ ] **Step 2: Run test, verify it fails.**
- [ ] **Step 3: Implement the adapter** per translation rules. Move `THINKING_LEVEL_MAP` (and the `SdkThinkingLevel` import) out of `loop.ts` into this file.
- [ ] **Step 4: Run test + `tsc`.**
- [ ] **Step 5: Commit** — `git commit -m "llm: add Gemini provider adapter"`.

---

### Task 5: OpenRouter adapter

**Files:**
- Create: `src/server/llm/providers/openrouter.ts`
- Modify: `package.json` (add `openai`), `pnpm-workspace.yaml` (only if pnpm requires a build-script approval — `openai` has none, so likely skip)
- Test: `tests/server/llm/providers/openrouter.test.ts`

**Interfaces:**
- Produces: `openrouterProvider(opts: { apiKey; baseURL; modelId; appUrl?; appTitle? }): LlmProvider`.
- Consumes: `openai` SDK, neutral types, `recordLlmCall` is done by the loop (adapter only emits the `usage` event incl. `costUsd`).

**Translation rules (spec §7, §11):**
- Client: `new OpenAI({ apiKey, baseURL, defaultHeaders: { 'HTTP-Referer': appUrl, 'X-Title': appTitle } })` (omit headers when unset).
- Messages → OpenAI `messages`: `{role:'system',content:system}` first; `user` → `{role:'user', content: parts.map(p=>p.text).join('\n')}`; `assistant` with `providerState` → replay `{ role:'assistant', content: ps.content ?? '', tool_calls: ps.tool_calls }`; `tool` → `{ role:'tool', tool_call_id: toolCallId, content: JSON.stringify(result) }`.
- `tools` → `tools.map(t => ({ type:'function', function:{ name:t.name, description:t.description, parameters: toJsonSchema(t.parameters) } }))`.
- Request: `{ model: modelId, messages, tools, stream:true, reasoning: { effort: thinking, exclude: true } }` passed via the SDK. Pass `reasoning` through `body`/extra params (the SDK may not type it — cast or use the `extra_body`-equivalent). **Do not** also send `reasoning_effort`.
- Stream: accumulate `choice.delta.content` → `text`; `choice.delta.tool_calls[]` by `index` (concatenate `.function.name` and `.function.arguments` fragments; `JSON.parse(arguments)` when the stream ends, tolerate empty → `{}`); `choice.delta.reasoning_details`/`reasoning` → `thinking` (dropped by loop). Final chunk `usage` → `{type:'usage', inTokens:usage.prompt_tokens, outTokens:usage.completion_tokens, cachedInTokens: usage.prompt_tokens_details?.cached_tokens ?? 0, costUsd: usage.cost }`. After stream: `{type:'turn', assistant:{ text, toolCalls, providerState: { content: text, tool_calls: rawToolCalls } }}` where `rawToolCalls` are the assembled OpenAI tool_call objects (`{id,type:'function',function:{name,arguments}}`).
- `name='openrouter'`, `modelId` from opts.

- [ ] **Step 1: Add dep** — `pnpm add openai` (in the worktree). Verify `pnpm exec tsc --noEmit` still resolves.
- [ ] **Step 2: Write the failing test** — mock the `openai` module so `chat.completions.create` returns an async iterable of streamed chunks: a content delta, two `tool_calls` delta fragments (same `index`, split `arguments`), and a final chunk carrying `usage` with `cost`. Assert: a `text` event; a `usage` event with `costUsd` and mapped tokens; a `turn` event whose `assistant.toolCalls[0].args` is the parsed object and whose `providerState.tool_calls` is present.

```ts
import { describe, it, expect, vi } from 'vitest';
const create = vi.fn(async () => ({
  async *[Symbol.asyncIterator]() {
    yield { choices: [{ delta: { content: 'Hej' } }] };
    yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'echo', arguments: '{"mes' } }] } }] };
    yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'sage":"x"}' } }] } }] };
    yield { choices: [{ delta: {} }], usage: { prompt_tokens: 12, completion_tokens: 5, cost: 0.002, prompt_tokens_details: { cached_tokens: 3 } } };
  },
}));
vi.mock('openai', () => ({ default: class { chat = { completions: { create } }; constructor(_: unknown) {} } }));
import { openrouterProvider } from '@/server/llm/providers/openrouter';
// iterate streamTurn; assert text, usage(costUsd=0.002, cachedInTokens=3), turn(toolCalls[0].args={message:'x'})
```

- [ ] **Step 3: Run test, verify it fails.**
- [ ] **Step 4: Implement the adapter** per rules. Handle the index-based tool-call accumulation carefully (a `Map<number, {id,name,argChunks[]}>`).
- [ ] **Step 5: Run test + `tsc`.**
- [ ] **Step 6: Commit** — `git commit -m "llm: add OpenRouter provider adapter"`.

---

### Task 6: Mock provider

**Files:**
- Create: `src/server/llm/providers/mock.ts`
- Modify: `src/server/llm/gemini-mock.ts` (keep for the describer/internal path; the trainer keyword logic is ported — you may import & reuse `pickChunks` shape or re-derive). Prefer: port the keyword→toolcall logic into `mock.ts` operating on `LlmMessage[]`.
- Test: `tests/server/llm/providers/mock.test.ts`

**Interfaces:**
- Produces: `mockProvider(modelId?): LlmProvider`. Reads the last user message text; for recognised keywords emits the same canned tool calls/text the old `gemini-mock` did, as neutral events (text deltas + final `turn`).
- Consumes: neutral types.

**Recognised patterns (port from `gemini-mock.ts` `pickChunks`):** `echo`, `form`, `thinking`, `profil`, `cel/goal`, `notatnik`, `kb`, `zbadaj`, `pobierz strone`, `wrócił do aplikacji`, `nie trenowałem`, `zamykasz dzień`, the photo-description ack, and (NEW) a `web_search`/`szukaj w sieci` branch emitting a `web_search` tool call. Keep delays via `LLM_MOCK_DELAY_MS`.

- [ ] **Step 1: Write the failing test** — `mockProvider()` given messages whose last user text contains `echo` yields a `turn` with `toolCalls[0].name==='echo'`; given `thinking` yields a `thinking` event then a `text` event then a `turn` with no tool calls.
- [ ] **Step 2: Run test, verify it fails.**
- [ ] **Step 3: Implement `mock.ts`.** Mirror `pickChunks` semantics (including `hasToolResult` detection: if any `tool` message exists in the input, emit the terminal text `turn`). Emit text via `text` events (respecting `LLM_MOCK_DELAY_MS`), tool calls via the final `turn`.
- [ ] **Step 4: Run test + `tsc`.**
- [ ] **Step 5: Commit** — `git commit -m "llm: add mock provider (neutral events)"`.

---

### Task 7: Provider registry

**Files:**
- Create: `src/server/llm/registry.ts`
- Test: `tests/server/llm/registry.test.ts`

**Interfaces:**
- Produces: `getProvider(): LlmProvider`. Logic: if `LLM_MOCK==='true'` → `mockProvider(modelId)`. Else switch `LLM_PROVIDER` (default `'gemini'`): `'gemini'` → `geminiProvider(GEMINI_MODEL)`; `'openrouter'` → validate `OPENROUTER_API_KEY` (throw clear error if missing) → `openrouterProvider({ apiKey, baseURL: OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1', modelId: OPENROUTER_MODEL ?? throw, appUrl, appTitle })`. Also `getTrainerThinkingLevel(): ThinkingLevel` reading `TRAINER_THINKING_LEVEL ?? GEMINI_THINKING_LEVEL ?? 'medium'`.
- Consumes: the three adapters.

- [ ] **Step 1: Write the failing test** — with `LLM_MOCK='true'` → `name==='mock'`; with `LLM_PROVIDER='openrouter'` and no key → throws; with key+model → `name==='openrouter'`; default → `name==='gemini'`. (Set/restore `process.env` per case.)
- [ ] **Step 2: Run test, verify it fails.**
- [ ] **Step 3: Implement `registry.ts`.**
- [ ] **Step 4: Run test + `tsc`.**
- [ ] **Step 5: Commit** — `git commit -m "llm: add provider registry"`.

---

### Task 8: `context.ts` → neutral messages

**Files:**
- Modify: `src/server/agent/context.ts`
- Test: `tests/server/agent/context.test.ts` (adapt existing)

**Interfaces:**
- Produces: `buildInitialMessages(input): Promise<LlmMessage[]>` (was `buildInitialContents` returning `Content[]`). `buildSystemInstruction` unchanged. `photoDescriptionParts` returns `LlmTextPart[]`.
- Consumes: neutral types.

- [ ] **Step 1: Update the existing context tests** — the time-prefix assertions (`[Teraz: ...]`, `[YYYY-MM-DD HH:MM Wd]`) now read from `LlmMessage` shapes: preamble = `messages[0]` (`role:'user'`, `parts[0].text`); the final user message is the last element; history roles map `assistant`→`assistant`(neutral). Update accessors from `Content.parts` to `LlmMessage.parts`. Keep every existing behavioral assertion (don't weaken the time-format tests).
- [ ] **Step 2: Run tests, verify they fail** (signature/shape changed).
- [ ] **Step 3: Implement** — replace `import type { Content, Part }` with neutral types; `Content`→`LlmMessage`, `Part`→`LlmTextPart`; `role:'model'` stays `'assistant'` in neutral form (map at adapter, not here); return `LlmMessage[]`. Keep all preamble/section logic identical.
- [ ] **Step 4: Run tests + `tsc`** → green.
- [ ] **Step 5: Commit** — `git commit -m "agent: context builds neutral LlmMessage[]"`.

---

### Task 9: `loop.ts` → provider-neutral + citations-from-tools

**Files:**
- Modify: `src/server/agent/loop.ts`
- Test: `tests/server/agent/loop.test.ts` (adapt existing)

**Interfaces:**
- Consumes: `getProvider`, `getTrainerThinkingLevel` (Task 7), `neutralTools` (Task 3), `buildInitialMessages` (Task 8), neutral events (Task 1), `recordLlmCall` (Task 2).
- Produces: unchanged `AgentEvent` stream.

**Logic:** Build `messages = await buildInitialMessages(input)`; `const provider = getProvider()`. Loop: `for await (const ev of provider.streamTurn({ system, messages, tools: neutralTools(), thinking: getTrainerThinkingLevel() }))` — `text`→`yield {type:'message_delta',text:ev.delta}` + accumulate; `thinking`→ignore; `citation`→push (still supported, e.g. if an adapter emits any); `usage`→`recordLlmCall({ userId, model: provider.modelId, inTokens, outTokens, cachedInTokens, costUsd })`; `turn`→capture assistant. After stream: if `assistant.toolCalls.length===0` → extract form + `final` (with collected citations). Else push `assistant` (as `LlmMessage`), execute each tool call (audit + `tool_use`/`tool_result` as today); **if a tool result has a `citations` array, merge into the run citations**; push one `{role:'tool', toolCallId, name, result}` per call; loop. Remove `@google/genai`, `THINKING_LEVEL_MAP` (moved to gemini adapter), the `googleSearch`/`toolConfig`/`groundingMetadata` code.

- [ ] **Step 1: Adapt `loop.test.ts`** — replace the `generateAgentStream` mock with a `getProvider` mock returning a fake provider whose `streamTurn` yields canned neutral events (text + usage + turn-with-toolcall, then on the second call a terminal text turn). Keep: budget-guard test (mock `isTrainerOverBudget`), tool execution + audit assertions, `final`/form extraction. Add: a fake `web_search`-style tool result carrying `citations` → assert the `final` event includes them.
- [ ] **Step 2: Run tests, verify they fail.**
- [ ] **Step 3: Implement the loop rewrite.**
- [ ] **Step 4: Run tests + `tsc`** → green.
- [ ] **Step 5: Commit** — `git commit -m "agent: provider-neutral loop; citations from tools"`.

---

### Task 10: `web_search` tool (+ mock branch, prompt, drop grounding)

**Files:**
- Create: `src/server/agent/tools/web-search.ts`
- Modify: `src/server/agent/tools/index.ts` (register), `src/server/agent/prompts/system.en.md`, `src/server/llm/gemini-mock.ts` (web_search branch — used by the eval/mock-provider path)
- Test: `tests/server/agent/tools/web-search.test.ts`

**Interfaces:**
- Produces: `webSearchTool: ToolDef` named `web_search`, params `{ query: string (required), max_results?: number }`. `execute` calls `genai.models.generateContent({ model: MODEL_ID, contents:[{role:'user',parts:[{text:query}]}], config:{ tools:[{googleSearch:{}}], thinkingConfig:{thinkingLevel:'low'} } })`, reads `resp.text` + `resp.candidates[0].groundingMetadata.groundingChunks[].web` → `citations`, records cost (`recordLlmCall` model=MODEL_ID), returns `{ summary, citations: [{uri,title}] }`. Appends to `agent_audit` is handled by the loop's generic audit (every tool call is audited there), so no extra audit code needed.

- [ ] **Step 1: Write the failing test** — mock `@/server/llm/gemini` `genai.models.generateContent` to return `{ text:'wynik', candidates:[{groundingMetadata:{groundingChunks:[{web:{uri:'https://x',title:'X'}}]}}], usageMetadata:{} }`; mock `recordLlmCall`. Assert `execute({query:'q'}, ctx)` → `{ summary:'wynik', citations:[{uri:'https://x',title:'X'}] }`.
- [ ] **Step 2: Run test, verify it fails.**
- [ ] **Step 3: Implement `web-search.ts`** (zod input `{query, max_results?}`; `Type.OBJECT` schema like sibling tools).
- [ ] **Step 4: Register** in `tools/index.ts` (`webSearchTool`). Add the system-prompt Tools entry (Polish-facing behavior, English instruction) telling the agent to call `web_search` for current info; remove any wording that implies the model searches implicitly.
- [ ] **Step 5: Add a `gemini-mock.ts` web_search branch** — a request whose grounding tool/sentinel is present returns canned `{text, groundingChunks}` so the eval/mock path doesn't hit the network; and add a `mock.ts` keyword (`szukaj`/`web_search`) that emits the tool call (done in Task 6 if sequenced after — otherwise add here).
- [ ] **Step 6: Run tests + `pnpm test` + `tsc`** → green.
- [ ] **Step 7: Commit** — `git commit -m "agent: add web_search tool; drop native grounding"`.

---

### Task 11: Config, env docs, full suite + e2e

**Files:**
- Modify: `.env.example` (add `LLM_PROVIDER`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_BASE_URL`, `OPENROUTER_APP_URL`, `OPENROUTER_APP_TITLE`, `TRAINER_THINKING_LEVEL`), `docs/deploy.md`, `docs/superpowers/plans/00-roadmap.md`
- Verify: `pnpm test`, `pnpm exec tsc --noEmit`, `pnpm lint`, `pnpm build`, `pnpm test:e2e`

- [ ] **Step 1: Update `.env.example`** (use `git add -f` per the `.env*` gitignore gotcha) with commented defaults; note `GEMINI_API_KEY` stays required (vision + web_search).
- [ ] **Step 2: Update `docs/deploy.md`** — a short "switching the trainer provider" subsection. Update `00-roadmap.md` to mark the provider-abstraction blocker resolved.
- [ ] **Step 3: Run `pnpm test` + `pnpm exec tsc --noEmit` + `pnpm lint`** → all green.
- [ ] **Step 4: Run `pnpm test:e2e`** → green (mock provider drives it; if the old `grunt`/grounding e2e assertion exists, update it to the `web_search` tool path or remove it).
- [ ] **Step 5: Commit** — `git commit -m "chore: provider switch env + docs; green suite"`.

---

### Task 12: Real-LLM eval harness

**Files:**
- Create: `scripts/eval-providers.ts`
- Test: manual (this is a script; no unit test)

**Interfaces:**
- A standalone script (run with `pnpm tsx scripts/eval-providers.ts` or the project's script runner) that, for each provider config in a list (`gemini` baseline, `openrouter:x-ai/grok-4.3`, `openrouter:deepseek/deepseek-v4-pro`):
  1. Connects to a Postgres (reuse the dev DB via `DATABASE_URL`, or spin an ephemeral one like `scripts/e2e.ts` does — prefer ephemeral for isolation).
  2. Creates a throwaway user.
  3. Runs a scripted **onboarding** conversation + 2–3 **coaching scenarios** (defined as an array of user messages) through `runAgent`, consuming the event stream.
  4. Records per-turn wall-clock latency (first-token + total), tool calls made, and reads `llm_calls` rows (tokens + cost) for that user.
  5. Prints a per-provider transcript + a latency/cost summary table.
- Loads `.env.local` (`OPENROUTER_API_KEY`) — note the `dotenv` gotcha: explicitly load `.env.local`.

- [ ] **Step 1: Write `scripts/eval-providers.ts`** with the scenario list (Polish onboarding: goal statement, profile answers; then scenarios: "zaplanuj dzisiejszy trening", a question that should trigger `web_search`, "podsumuj mój tydzień"). Set `process.env.LLM_PROVIDER`/`OPENROUTER_MODEL` per run before calling `getProvider()` (or pass overrides). Force `LLM_MOCK=false`.
- [ ] **Step 2: Run it against the mock first** (`LLM_MOCK=true`) to validate the harness wiring without spending tokens.
- [ ] **Step 3: Run it for real** against `x-ai/grok-4.3` and `deepseek/deepseek-v4-pro` (and `gemini` baseline). Capture the latency/cost table + transcripts.
- [ ] **Step 4: Commit** — `git commit -m "chore: add real-LLM provider eval harness"`.

---

## Self-Review

**Spec coverage:** §3 neutral interface → T1; §4 loop/context → T8,T9; §5 schemas → T1,T3; §6 web_search/drop grounding → T9,T10; §7 adapters → T4,T5; §8 registry/config → T7,T11; §9 cost → T2,T5,T9; §10 mock/testing → T6,T9,T11; §11 facts → baked into T2,T5; §12 rollout → T11; eval (user ask) → T12. No gaps.

**Placeholders:** none — every code/test step shows code or exact commands.

**Type consistency:** `LlmMessage`/`LlmStreamEvent`/`NeutralTool`/`ToolParameters` defined in T1 and consumed unchanged in T3–T9; `recordLlmCall({...,costUsd?})` defined T2, used T9; `buildInitialMessages` defined T8, used T9; `neutralTools()` defined T3, used T9; `getProvider`/`getTrainerThinkingLevel` defined T7, used T9.
