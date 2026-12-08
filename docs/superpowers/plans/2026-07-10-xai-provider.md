# Native xAI (Grok) Trainer Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A third trainer LLM provider (`LLM_PROVIDER=xai`) that talks directly to xAI's Responses API with `store: false`, implicit prompt caching, tool calling, and encrypted-reasoning round-trip across tool-loop iterations.

**Architecture:** New `src/server/llm/providers/xai.ts` implements the existing `LlmProvider` contract using the already-present `openai` npm SDK (`client.responses.create`, streaming) pointed at `https://api.x.ai/v1`. Assistant turns persist the raw Responses-API output items (including reasoning items with `encrypted_content`) in `providerState` and replay them verbatim next round-trip. Registry gains an `xai` case with `XAI_*` env vars mirroring the `OPENROUTER_*` pattern.

**Tech Stack:** TypeScript strict, `openai` SDK v6 (Responses API), Vitest (module-boundary mocks, no network), tsx for the manual smoke script.

**Spec:** `docs/superpowers/specs/2026-07-10-xai-provider-design.md` — read it first.

## Global Constraints

- No new npm dependencies — reuse `openai` (^6.42.0) and `tsx` (^4.22.2).
- `store: false` and `include: ['reasoning.encrypted_content']` MUST be present on every Responses API request (health-data privacy; the API defaults to `store: true` = 30-day retention at xAI).
- Never use `previous_response_id` — the provider is stateless; full history replays each turn.
- No personal data (message text, tool arguments) in log lines — log lengths/counts only, matching `openrouter.ts`.
- Imports use the `@/...` alias. Server-only code stays under `src/server/`.
- No emoji in code or commits. Commit prefixes: `llm:`, `test:`, `docs:`, `chore:`.
- All tests are host-side with `vi.mock` at module boundaries — no real network, no Postgres.
- Run tests from the repo root with `pnpm vitest run <file>` (vitest has `globals: false`; import from 'vitest').
- Prod is untouched: nothing in this plan changes behavior unless `LLM_PROVIDER=xai` is set.

---

### Task 1: Shared tool-call argument parser (`parseToolArgs`)

The xai provider needs the exact malformed-args semantics `openrouter.ts` already has (empty string = argless-call quirk, warn; parse failure = real call with lost payload, warn + `malformed: true`; only lengths logged). Extract it to a shared module so both providers use one implementation.

**Files:**
- Create: `src/server/llm/tool-args.ts`
- Create: `tests/server/llm/tool-args.test.ts`
- Modify: `src/server/llm/providers/openrouter.ts` (delete its private `parseArgs`, import the shared one)

**Interfaces:**
- Produces: `parseToolArgs(raw: string, tool: string, model: string): { args: Record<string, unknown>; malformed: boolean }` — imported by Task 2's provider.

- [ ] **Step 1: Write the failing test**

Create `tests/server/llm/tool-args.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

const warn = vi.fn();
vi.mock('@/server/log', () => ({
  log: { warn: (...args: unknown[]) => warn(...args) },
}));

import { parseToolArgs } from '@/server/llm/tool-args';

beforeEach(() => warn.mockReset());

describe('parseToolArgs', () => {
  it('parses valid JSON object arguments', () => {
    expect(parseToolArgs('{"a":1}', 'echo', 'm')).toEqual({ args: { a: 1 }, malformed: false });
    expect(warn).not.toHaveBeenCalled();
  });

  it('treats an empty string as argless (warns, not malformed)', () => {
    expect(parseToolArgs('', 'echo', 'm')).toEqual({ args: {}, malformed: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({ model: 'm', tool: 'echo' });
  });

  it('flags unparseable arguments as malformed and logs only the length', () => {
    expect(parseToolArgs('{"a":', 'echo', 'm')).toEqual({ args: {}, malformed: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({ model: 'm', tool: 'echo', rawLength: 5 });
  });

  it('collapses a non-object JSON payload (e.g. a string) to {}', () => {
    expect(parseToolArgs('"hi"', 'echo', 'm')).toEqual({ args: {}, malformed: false });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/server/llm/tool-args.test.ts`
Expected: FAIL — cannot resolve `@/server/llm/tool-args`.

- [ ] **Step 3: Create the module and swap openrouter.ts to it**

Create `src/server/llm/tool-args.ts` (the body is `parseArgs` moved verbatim from `src/server/llm/providers/openrouter.ts:92-104`, renamed):

```typescript
import { log } from '@/server/log';

// Both an empty and a malformed arguments string collapse to args {}, but they are DIFFERENT
// upstream defects and each is logged: raw '' is the known argless-call quirk (the loop's
// empty-args caps bound it); a parse failure is a REAL call whose payload was lost
// (truncated stream / accumulation bug) and is flagged `malformed` so the loop never treats
// it as a skippable duplicate. Only the length of malformed args is logged — the content is
// user personal data (plan/training details) and must stay out of the log sink.
export function parseToolArgs(
  raw: string,
  tool: string,
  model: string,
): { args: Record<string, unknown>; malformed: boolean } {
  if (!raw) {
    log.warn({ model, tool }, 'tool call streamed with no arguments');
    return { args: {}, malformed: false };
  }
  try {
    const parsed = JSON.parse(raw);
    return { args: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}, malformed: false };
  } catch {
    log.warn({ model, tool, rawLength: raw.length }, 'tool call arguments are not valid JSON; treating as empty');
    return { args: {}, malformed: true };
  }
}
```

In `src/server/llm/providers/openrouter.ts`: delete the private `parseArgs` function (lines 86-104, including its comment block), add `import { parseToolArgs } from '@/server/llm/tool-args';`, and change the one call site (`parseArgs(c.args, c.name, modelId)` inside the `toolCalls` map at ~line 211) to `parseToolArgs(c.args, c.name, modelId)`.

- [ ] **Step 4: Run tests to verify they pass (new + existing openrouter suite)**

Run: `pnpm vitest run tests/server/llm/tool-args.test.ts tests/server/llm/providers/openrouter.test.ts`
Expected: both PASS (the openrouter suite's malformed/empty-args cases prove the extraction didn't change behavior).

- [ ] **Step 5: Commit**

```bash
git add src/server/llm/tool-args.ts tests/server/llm/tool-args.test.ts src/server/llm/providers/openrouter.ts
git commit -m "llm: extract shared parseToolArgs from openrouter provider"
```

---

### Task 2: xAI provider module

The core deliverable: `xaiProvider` implementing `LlmProvider` over xAI's Responses API.

**Files:**
- Create: `src/server/llm/providers/xai.ts`
- Create: `tests/server/llm/providers/xai.test.ts`

**Interfaces:**
- Consumes: `parseToolArgs` from Task 1; `LlmProvider`, `LlmMessage`, `LlmStreamEvent`, `NeutralTool`, `ThinkingLevel`, `toJsonSchema` from `@/server/llm/provider`.
- Produces: `xaiProvider(opts: { apiKey: string; baseURL: string; modelId: string }): LlmProvider` with `name === 'xai'` — consumed by Task 3's registry.
- providerState shape (persisted on assistant turns, replayed verbatim): `{ output: RawOutputItem[] }` where `RawOutputItem` is the raw Responses-API output item (`type: 'reasoning' | 'message' | 'function_call' | ...`).

Background you need (xAI Responses API, OpenAI-compatible shape — the openai SDK's `client.responses.create({..., stream: true})` yields these events):
- `{ type: 'response.output_text.delta', delta: string }` — assistant text chunk.
- `{ type: 'response.reasoning_summary_text.delta', delta: string }` — reasoning summary chunk.
- `{ type: 'response.completed', response: { output: RawOutputItem[], usage: { input_tokens, output_tokens, input_tokens_details?: { cached_tokens } } } }` — terminal; carries the FULL output-item list (reasoning items with `encrypted_content`, message items, `function_call` items with `call_id`/`name`/`arguments`) and usage.
- `{ type: 'response.failed', response: { error?: { message } } }` and `{ type: 'response.incomplete', response: { incomplete_details?: { reason } } }` — terminal failures; throw.
- Input items: `{ role: 'user'|'assistant'|'system', content: string }` messages, `{ type: 'function_call_output', call_id, output: string }` tool results, and raw output items replayed as-is.
- Tools are FLAT (not nested under `function`): `{ type: 'function', name, description, parameters }`.
- xAI has no cost field in usage → the usage event leaves `costUsd` undefined (cost.ts estimates from its rate table).

- [ ] **Step 1: Write the failing tests**

Create `tests/server/llm/providers/xai.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LlmStreamEvent } from '@/server/llm/provider';

const create = vi.fn();
const ctor = vi.fn();
const warn = vi.fn();

vi.mock('openai', () => ({
  default: class {
    responses = { create: (...args: unknown[]) => create(...args) };
    constructor(opts: unknown) {
      ctor(opts);
    }
  },
}));

vi.mock('@/server/log', () => ({
  log: { warn: (...args: unknown[]) => warn(...args) },
}));

import { xaiProvider } from '@/server/llm/providers/xai';

beforeEach(() => {
  create.mockReset();
  ctor.mockReset();
  warn.mockReset();
});

async function collect(it: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const out: LlmStreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

function makeProvider() {
  return xaiProvider({ apiKey: 'xai-test', baseURL: 'https://api.x.ai/v1', modelId: 'grok-4.5' });
}

function mockStream(events: unknown[]) {
  create.mockImplementationOnce(async () => ({
    async *[Symbol.asyncIterator]() {
      for (const e of events) yield e;
    },
  }));
}

const COMPLETED = (output: unknown[], usage?: unknown) => ({
  type: 'response.completed',
  response: {
    output,
    usage: usage ?? { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 4 } },
  },
});

describe('xaiProvider', () => {
  it('configures the client with the xAI baseURL and key', () => {
    makeProvider();
    expect(ctor).toHaveBeenCalledWith({ apiKey: 'xai-test', baseURL: 'https://api.x.ai/v1' });
  });

  it('always sends store:false and include reasoning.encrypted_content (privacy invariant)', async () => {
    mockStream([COMPLETED([])]);
    await collect(makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }));
    const body = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.store).toBe(false);
    expect(body.include).toEqual(['reasoning.encrypted_content']);
    expect(body.stream).toBe(true);
    expect(body.previous_response_id).toBeUndefined();
  });

  it('maps thinking levels to xAI reasoning effort (minimal/low->low, medium->medium, high/xhigh->high)', async () => {
    for (const [thinking, effort] of [
      ['minimal', 'low'],
      ['low', 'low'],
      ['medium', 'medium'],
      ['high', 'high'],
      ['xhigh', 'high'],
    ] as const) {
      mockStream([COMPLETED([])]);
      await collect(makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking }));
      const body = create.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(body.reasoning, thinking).toEqual({ effort });
    }
  });

  it('sends the system prompt as instructions and translates user/tool messages to input items', async () => {
    mockStream([COMPLETED([])]);
    await collect(
      makeProvider().streamTurn({
        system: 'sys prompt',
        messages: [
          { role: 'user', parts: [{ type: 'text', text: 'hi' }, { type: 'text', text: 'there' }] },
          {
            role: 'assistant',
            text: 'calling',
            toolCalls: [{ id: 'c1', name: 'echo', args: { m: 1 } }],
            providerState: {
              output: [
                { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC', summary: [] },
                { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'echo', arguments: '{"m":1}' },
              ],
            },
          },
          { role: 'tool', toolCallId: 'c1', name: 'echo', result: { ok: true } },
        ],
        tools: [],
        thinking: 'medium',
      }),
    );
    const body = create.mock.calls[0]?.[0] as { instructions: string; input: unknown[] };
    expect(body.instructions).toBe('sys prompt');
    expect(body.input).toEqual([
      { role: 'user', content: 'hi\nthere' },
      // providerState output items replayed VERBATIM (incl. encrypted reasoning):
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC', summary: [] },
      { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'echo', arguments: '{"m":1}' },
      { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ ok: true }) },
    ]);
  });

  it('degrades an assistant turn without xai providerState to plain items (cross-provider history)', async () => {
    mockStream([COMPLETED([])]);
    await collect(
      makeProvider().streamTurn({
        system: 's',
        messages: [
          {
            role: 'assistant',
            text: 'switching models',
            toolCalls: [{ id: 'c9', name: 'echo', args: { a: 2 } }],
            providerState: { content: 'openrouter-shaped', tool_calls: [] },
          },
        ],
        tools: [],
        thinking: 'medium',
      }),
    );
    const body = create.mock.calls[0]?.[0] as { input: unknown[] };
    expect(body.input).toEqual([
      { role: 'assistant', content: 'switching models' },
      { type: 'function_call', call_id: 'c9', name: 'echo', arguments: '{"a":2}' },
    ]);
  });

  it('sends flat Responses-API tool definitions and omits tools when empty', async () => {
    mockStream([COMPLETED([])]);
    await collect(
      makeProvider().streamTurn({
        system: 's',
        messages: [],
        tools: [
          {
            name: 'echo',
            description: 'echoes',
            parameters: { type: 'OBJECT', properties: { message: { type: 'STRING' } }, required: ['message'] },
          },
        ],
        thinking: 'medium',
      }),
    );
    const body = create.mock.calls[0]?.[0] as { tools: unknown[] };
    expect(body.tools).toEqual([
      {
        type: 'function',
        name: 'echo',
        description: 'echoes',
        parameters: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
      },
    ]);

    mockStream([COMPLETED([])]);
    await collect(makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }));
    expect((create.mock.calls[1]?.[0] as Record<string, unknown>).tools).toBeUndefined();
  });

  it('streams text and thinking deltas, then emits usage and a terminal turn with providerState', async () => {
    const output = [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC2', summary: [] },
      { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Hej!' }] },
    ];
    mockStream([
      { type: 'response.reasoning_summary_text.delta', delta: 'thinking...' },
      { type: 'response.output_text.delta', delta: 'Hej' },
      { type: 'response.output_text.delta', delta: '!' },
      COMPLETED(output, { input_tokens: 100, output_tokens: 7, input_tokens_details: { cached_tokens: 90 } }),
    ]);
    const events = await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );
    expect(events[0]).toEqual({ type: 'thinking', delta: 'thinking...' });
    expect(events[1]).toEqual({ type: 'text', delta: 'Hej' });
    expect(events[2]).toEqual({ type: 'text', delta: '!' });
    expect(events[3]).toEqual({ type: 'usage', inTokens: 100, outTokens: 7, cachedInTokens: 90, costUsd: undefined });
    const turn = events.at(-1);
    expect(turn?.type).toBe('turn');
    if (turn?.type === 'turn') {
      expect(turn.assistant.text).toBe('Hej!');
      expect(turn.assistant.toolCalls).toEqual([]);
      expect(turn.assistant.providerState).toEqual({ output });
    }
  });

  it('extracts tool calls from the completed output items with malformed-args semantics', async () => {
    mockStream([
      COMPLETED([
        { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'echo', arguments: '{"m":"x"}' },
        { type: 'function_call', id: 'fc_2', call_id: 'c2', name: 'noop', arguments: '' },
        { type: 'function_call', id: 'fc_3', call_id: 'c3', name: 'broken', arguments: '{"m":' },
      ]),
    ]);
    const events = await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls).toEqual([
        { id: 'c1', name: 'echo', args: { m: 'x' } },
        { id: 'c2', name: 'noop', args: {} },
        { id: 'c3', name: 'broken', args: {}, argsMalformed: true },
      ]);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('forwards the abort signal as request options (TURN_MAX_MS watchdog)', async () => {
    mockStream([COMPLETED([])]);
    const ac = new AbortController();
    await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium', signal: ac.signal }),
    );
    expect(create.mock.calls[0]?.[1]).toMatchObject({ signal: ac.signal });
  });

  it('throws on response.failed with the upstream error message', async () => {
    mockStream([{ type: 'response.failed', response: { error: { message: 'boom' } } }]);
    await expect(
      collect(makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' })),
    ).rejects.toThrow(/boom/);
  });

  it('throws on response.incomplete with the reason', async () => {
    mockStream([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }]);
    await expect(
      collect(makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' })),
    ).rejects.toThrow(/max_output_tokens/);
  });

  it('still emits a terminal turn when the stream ends without response.completed (defensive)', async () => {
    mockStream([{ type: 'response.output_text.delta', delta: 'partial' }]);
    const events = await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );
    const turn = events.at(-1);
    expect(turn?.type).toBe('turn');
    if (turn?.type === 'turn') {
      expect(turn.assistant.text).toBe('partial');
      expect(turn.assistant.toolCalls).toEqual([]);
    }
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run tests/server/llm/providers/xai.test.ts`
Expected: FAIL — cannot resolve `@/server/llm/providers/xai`.

- [ ] **Step 3: Implement the provider**

Create `src/server/llm/providers/xai.ts`:

```typescript
import OpenAI from 'openai';
import { parseToolArgs } from '@/server/llm/tool-args';
import {
  toJsonSchema,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamEvent,
  type LlmToolCall,
  type NeutralTool,
  type ThinkingLevel,
} from '@/server/llm/provider';

// Raw Responses-API output item ('reasoning' | 'message' | 'function_call' | ...),
// persisted verbatim in providerState so the next round-trip replays the encrypted
// reasoning (the whole point of the native client — the OpenRouter path drops it).
type RawOutputItem = { type?: string; [k: string]: unknown };

// Grok reasoning cannot be disabled; our five levels collapse onto xAI's three efforts.
const EFFORT: Record<ThinkingLevel, 'low' | 'medium' | 'high'> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
};

// Translate neutral messages into Responses-API input items. The system instruction
// rides the top-level `instructions` field (stable prefix for xAI's implicit cache),
// so it is NOT part of this array. Assistant turns replay their providerState output
// items verbatim; turns from another provider (model switch mid-history) degrade to a
// plain assistant message + reconstructed function_call items.
function toXaiInput(messages: LlmMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.parts.map((p) => p.text).join('\n') });
    } else if (msg.role === 'assistant') {
      const ps = msg.providerState as { output?: RawOutputItem[] } | undefined;
      if (Array.isArray(ps?.output) && ps.output.length > 0) {
        out.push(...ps.output);
      } else {
        if (msg.text) out.push({ role: 'assistant', content: msg.text });
        for (const tc of msg.toolCalls) {
          out.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.name,
            arguments: JSON.stringify(tc.args),
          });
        }
      }
    } else {
      out.push({ type: 'function_call_output', call_id: msg.toolCallId, output: JSON.stringify(msg.result) });
    }
  }
  return out;
}

// Responses-API tool defs are FLAT (name at the top level), unlike chat completions'
// { type, function: {...} } nesting.
function toXaiTools(tools: NeutralTool[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: toJsonSchema(t.parameters),
  }));
}

// Minimal structural views of the streamed event shapes we depend on.
type StreamEvent = {
  type?: string;
  delta?: string;
  response?: {
    output?: RawOutputItem[];
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      input_tokens_details?: { cached_tokens?: number };
    };
    error?: { message?: string };
    incomplete_details?: { reason?: string };
  };
};

export function xaiProvider(opts: { apiKey: string; baseURL: string; modelId: string }): LlmProvider {
  const client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  const modelId = opts.modelId;

  async function* streamTurn(req: {
    system: string;
    messages: LlmMessage[];
    tools: NeutralTool[];
    thinking: ThinkingLevel;
    signal?: AbortSignal;
  }): AsyncIterable<LlmStreamEvent> {
    const tools = req.tools.length > 0 ? toXaiTools(req.tools) : undefined;

    // store:false is a privacy invariant, not a preference: the API default (true)
    // retains conversations at xAI for 30 days, and this path carries health data.
    // Statelessness also forces include:[reasoning.encrypted_content] so the encrypted
    // reasoning items come back for replay (there is no server-side thread to lean on).
    const body = {
      model: modelId,
      instructions: req.system,
      input: toXaiInput(req.messages),
      ...(tools ? { tools } : {}),
      stream: true,
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: EFFORT[req.thinking] },
    };
    const stream = (await client.responses.create(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      body as any,
      req.signal ? { signal: req.signal } : undefined,
    )) as unknown as AsyncIterable<StreamEvent>;

    let collectedText = '';
    let output: RawOutputItem[] = [];
    let usageEvent: Extract<LlmStreamEvent, { type: 'usage' }> | null = null;

    for await (const ev of stream) {
      switch (ev.type) {
        case 'response.output_text.delta':
          if (ev.delta) {
            collectedText += ev.delta;
            yield { type: 'text', delta: ev.delta };
          }
          break;
        case 'response.reasoning_summary_text.delta':
          if (ev.delta) yield { type: 'thinking', delta: ev.delta };
          break;
        case 'response.completed': {
          output = ev.response?.output ?? [];
          const u = ev.response?.usage;
          usageEvent = {
            type: 'usage',
            inTokens: u?.input_tokens ?? 0,
            outTokens: u?.output_tokens ?? 0,
            cachedInTokens: u?.input_tokens_details?.cached_tokens ?? 0,
            costUsd: undefined, // xAI returns no cost; cost.ts estimates from its rate table
          };
          break;
        }
        case 'response.failed':
          throw new Error(`xAI response failed: ${ev.response?.error?.message ?? 'unknown error'}`);
        case 'response.incomplete':
          throw new Error(`xAI response incomplete: ${ev.response?.incomplete_details?.reason ?? 'unknown reason'}`);
        default:
          break; // created/in_progress/output_item.* etc. — the completed event carries everything we need
      }
    }

    if (usageEvent) yield usageEvent;

    const toolCalls: LlmToolCall[] = output
      .filter((item) => item.type === 'function_call')
      .map((item) => {
        const callId = String(item.call_id ?? '');
        const name = String(item.name ?? '');
        const parsed = parseToolArgs(typeof item.arguments === 'string' ? item.arguments : '', name, modelId);
        return {
          id: callId,
          name,
          args: parsed.args,
          ...(parsed.malformed ? { argsMalformed: true } : {}),
        };
      });

    yield {
      type: 'turn',
      assistant: {
        role: 'assistant',
        text: collectedText,
        toolCalls,
        // Only replay-safe state: the raw output items (reasoning w/ encrypted_content,
        // message, function_call). An abnormal end (no response.completed) leaves this
        // empty and the next turn falls back to the plain-message degradation path.
        providerState: { output },
      },
    };
  }

  return { name: 'xai', modelId, streamTurn };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm vitest run tests/server/llm/providers/xai.test.ts`
Expected: all PASS.

- [ ] **Step 5: Typecheck and commit**

Run: `pnpm exec tsc --noEmit` — expected: clean.

```bash
git add src/server/llm/providers/xai.ts tests/server/llm/providers/xai.test.ts
git commit -m "llm: native xAI Responses-API provider with encrypted-reasoning round-trip"
```

---

### Task 3: Registry wiring, cost rows, .env.example

Make `LLM_PROVIDER=xai` selectable on all lanes, price grok models, document the envs.

**Files:**
- Modify: `src/server/llm/registry.ts`
- Modify: `src/server/llm/cost.ts:18-24` (PRICE_PER_MTOK)
- Modify: `tests/server/llm/registry.test.ts`
- Modify: `tests/server/llm/cost.test.ts`
- Modify: `.env.example` (remember: `git add -f .env.example` — it's gitignore-swallowed)

**Interfaces:**
- Consumes: `xaiProvider` from Task 2.
- Produces: `getProvider()` returning the xai provider when `LLM_PROVIDER=xai`; env contract `XAI_API_KEY` (required), `XAI_MODEL` / `XAI_MODEL_COMPACTION` / `XAI_MODEL_NONPERSONAL` (per-lane), `XAI_BASE_URL` (optional, default `https://api.x.ai/v1`).

- [ ] **Step 1: Write the failing tests**

In `tests/server/llm/registry.test.ts`, extend the `TOUCHED` array with the new envs:

```typescript
  'XAI_API_KEY',
  'XAI_MODEL',
  'XAI_MODEL_COMPACTION',
  'XAI_MODEL_NONPERSONAL',
  'XAI_BASE_URL',
```

and add these cases inside the existing `describe('getProvider')` block (mirroring the neighboring openrouter cases):

```typescript
  it('returns the xai provider when LLM_PROVIDER=xai', () => {
    process.env.LLM_PROVIDER = 'xai';
    process.env.XAI_API_KEY = 'xai-k';
    process.env.XAI_MODEL = 'grok-4.5';
    const p = getProvider();
    expect(p.name).toBe('xai');
    expect(p.modelId).toBe('grok-4.5');
  });

  it('throws when LLM_PROVIDER=xai and XAI_API_KEY is missing', () => {
    process.env.LLM_PROVIDER = 'xai';
    process.env.XAI_MODEL = 'grok-4.5';
    expect(() => getProvider()).toThrow(/XAI_API_KEY/);
  });

  it('throws when LLM_PROVIDER=xai and XAI_MODEL is missing', () => {
    process.env.LLM_PROVIDER = 'xai';
    process.env.XAI_API_KEY = 'xai-k';
    expect(() => getProvider()).toThrow(/XAI_MODEL/);
  });

  it('uses XAI_MODEL_COMPACTION on the compaction lane under xai (required, no fallback)', () => {
    process.env.LLM_PROVIDER = 'xai';
    process.env.XAI_API_KEY = 'xai-k';
    process.env.XAI_MODEL = 'grok-4.5';
    process.env.XAI_MODEL_COMPACTION = 'grok-4.3';
    expect(getProvider('compaction').modelId).toBe('grok-4.3');
    delete process.env.XAI_MODEL_COMPACTION;
    expect(() => getProvider('compaction')).toThrow(/XAI_MODEL_COMPACTION/);
  });

  it('routes the nonpersonal lane to xai when LLM_PROVIDER_NONPERSONAL=xai', () => {
    process.env.LLM_PROVIDER = 'gemini';
    process.env.LLM_PROVIDER_NONPERSONAL = 'xai';
    process.env.XAI_API_KEY = 'xai-k';
    process.env.XAI_MODEL_NONPERSONAL = 'grok-4.3';
    const p = getProvider('nonpersonal');
    expect(p.name).toBe('xai');
    expect(p.modelId).toBe('grok-4.3');
  });
```

and inside the existing `isCompactionEnabled` describe block (look for it near the bottom; add alongside the openrouter cases):

```typescript
  it('under xai requires XAI_MODEL_COMPACTION', () => {
    process.env.LLM_PROVIDER = 'xai';
    expect(isCompactionEnabled()).toBe(false);
    process.env.XAI_MODEL_COMPACTION = 'grok-4.3';
    expect(isCompactionEnabled()).toBe(true);
  });
```

In `tests/server/llm/cost.test.ts`, add (mirror the existing grok-4.3 estimate case at ~line 46):

```typescript
  it('estimates grok-4.5 with the cached-input discount', async () => {
    // 1M in (600k cached) + 100k out: 0.4*2.00 + 0.6*0.50 + 0.1*6.00 = 1.70
    await recordLlmCall({
      userId: 'u', model: 'grok-4.5', inTokens: 1_000_000, outTokens: 100_000,
      cachedInTokens: 600_000, costUsd: undefined, source: 'chat',
    });
    expect(latestInsertedCost()).toBeCloseTo(1.7, 4);
  });
```

(Adapt the assertion helper to whatever the file actually uses — read the top of `cost.test.ts` first; it mocks the db client and inspects the inserted row. Follow the existing cases' exact pattern.)

- [ ] **Step 2: Run tests to verify the new cases fail**

Run: `pnpm vitest run tests/server/llm/registry.test.ts tests/server/llm/cost.test.ts`
Expected: new cases FAIL (`Unknown LLM_PROVIDER "xai"`, wrong cost estimate); existing cases PASS.

- [ ] **Step 3: Implement registry + cost changes**

In `src/server/llm/registry.ts`:

1. Import: `import { xaiProvider } from '@/server/llm/providers/xai';`
2. Add next to `DEFAULT_OPENROUTER_BASE_URL`:
   ```typescript
   const DEFAULT_XAI_BASE_URL = 'https://api.x.ai/v1';
   ```
3. Generalize `requireEnv` so the error names the active provider:
   ```typescript
   function requireEnv(name: string, provider: string): string {
     const v = process.env[name]?.trim();
     if (!v) throw new Error(`${name} is required when LLM_PROVIDER=${provider}`);
     return v;
   }
   ```
   and update the two existing openrouter call sites to pass `'openrouter'`.
4. Extend `buildProvider`'s opts with a parallel xai model env and add the case:
   ```typescript
   function buildProvider(
     provider: string,
     opts: { openrouterModelEnv: string; xaiModelEnv: string; pinRouting: boolean },
   ): LlmProvider {
     switch (provider) {
       case 'gemini': // unchanged
       case 'openrouter': // unchanged (requireEnv(opts.openrouterModelEnv, 'openrouter'))
       case 'xai':
         // No routing pin: single first-party vendor. Privacy posture lives in the
         // provider itself (store:false on every request) — see the design spec.
         return xaiProvider({
           apiKey: requireEnv('XAI_API_KEY', 'xai'),
           modelId: requireEnv(opts.xaiModelEnv, 'xai'),
           baseURL: process.env.XAI_BASE_URL ?? DEFAULT_XAI_BASE_URL,
         });
       default:
         throw new Error(`Unknown LLM_PROVIDER "${provider}". Valid values: gemini, openrouter, xai.`);
     }
   }
   ```
5. Update the three `buildProvider` call sites to pass the parallel env name:
   - nonpersonal lane: `{ openrouterModelEnv: 'OPENROUTER_MODEL_NONPERSONAL', xaiModelEnv: 'XAI_MODEL_NONPERSONAL', pinRouting: false }`
   - compaction lane: `{ openrouterModelEnv: 'OPENROUTER_MODEL_COMPACTION', xaiModelEnv: 'XAI_MODEL_COMPACTION', pinRouting: true }`
   - default: `{ openrouterModelEnv: 'OPENROUTER_MODEL', xaiModelEnv: 'XAI_MODEL', pinRouting: true }`
6. Extend `isCompactionEnabled()`:
   ```typescript
   export function isCompactionEnabled(): boolean {
     if (process.env.LLM_MOCK === 'true') return true;
     const provider = process.env.LLM_PROVIDER ?? 'gemini';
     if (provider === 'openrouter') return Boolean(process.env.OPENROUTER_MODEL_COMPACTION?.trim());
     if (provider === 'xai') return Boolean(process.env.XAI_MODEL_COMPACTION?.trim());
     return true;
   }
   ```

In `src/server/llm/cost.ts`, update `PRICE_PER_MTOK`:
- Add: `'grok-4.5': { input: 2.00, output: 6.00, cachedInput: 0.50 },`
- Fix: `'x-ai/grok-4.3'` row's `cachedInput: 0` → `cachedInput: 0.3125` (0.25x its $1.25 input rate; the row is a fallback estimate — OpenRouter normally overrides with real cost).
- Add: `'grok-4.3': { input: 1.25, output: 2.50, cachedInput: 0.3125 },` (the native provider records BARE model ids — no `x-ai/` prefix — in `llm_calls.model`).

In `.env.example`, add after the OPENROUTER block:

```bash
# Native xAI provider (LLM_PROVIDER=xai). Stateless Responses API, store:false.
# XAI_BASE_URL is optional; set to https://eu-west-1.api.x.ai/v1 for the EU regional endpoint.
XAI_API_KEY=
XAI_MODEL=grok-4.5
# XAI_MODEL_COMPACTION=   # required by the compaction lane when LLM_PROVIDER=xai
# XAI_MODEL_NONPERSONAL=  # used when LLM_PROVIDER_NONPERSONAL=xai
# XAI_BASE_URL=
```

- [ ] **Step 4: Run the full affected suites**

Run: `pnpm vitest run tests/server/llm/ && pnpm exec tsc --noEmit`
Expected: all PASS, typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add src/server/llm/registry.ts src/server/llm/cost.ts tests/server/llm/registry.test.ts tests/server/llm/cost.test.ts
git add -f .env.example
git commit -m "llm: wire xai provider into registry, grok pricing rows, env template"
```

---

### Task 4: Live smoke script + real-API validation

The unit tests encode our BELIEF about xAI's Responses API shapes (event names, item fields, `reasoning.effort` vs `reasoning_effort`). This task validates those beliefs against the real API and fixes the provider where reality disagrees. This is the only task that needs `XAI_API_KEY` (the orchestrator provides it; it lives in the main checkout's `.env.local`, not the worktree).

**Files:**
- Create: `scripts/xai-smoke.ts`

**Interfaces:**
- Consumes: `xaiProvider` from Task 2.
- Produces: a manual validation script (`XAI_API_KEY=... pnpm exec tsx scripts/xai-smoke.ts`), NOT part of `pnpm test`.

- [ ] **Step 1: Write the smoke script**

Create `scripts/xai-smoke.ts`:

```typescript
// Manual live validation of the native xAI provider. NOT part of pnpm test.
//   XAI_API_KEY=... pnpm exec tsx scripts/xai-smoke.ts [modelId]
// Default model grok-4.3: grok-4.5 is EU-geoblocked until ~mid-July 2026.
// Validates: (1) streaming text, (2) tool round-trip with encrypted-reasoning replay,
// (3) implicit cache hit on the second request, (4) usage mapping.
import { xaiProvider } from '@/server/llm/providers/xai';
import type { LlmMessage, LlmStreamEvent } from '@/server/llm/provider';

const apiKey = process.env.XAI_API_KEY;
if (!apiKey) {
  console.error('XAI_API_KEY is required');
  process.exit(1);
}
const modelId = process.argv[2] ?? 'grok-4.3';
const provider = xaiProvider({
  apiKey,
  baseURL: process.env.XAI_BASE_URL ?? 'https://api.x.ai/v1',
  modelId,
});

// Large stable prefix so the second request can hit xAI's implicit prefix cache.
const SYSTEM =
  'You are a terse assistant. Answer in one word unless a tool is required. ' +
  Array.from({ length: 300 }, (_, i) => `Rule ${i}: always be consistent and honest in every answer you give.`).join(' ');

const TOOLS = [
  {
    name: 'log_session',
    description: 'Log a training session',
    parameters: {
      type: 'OBJECT',
      properties: {
        exercise: { type: 'STRING' },
        sets: { type: 'NUMBER' },
        reps: { type: 'NUMBER' },
      },
      required: ['exercise', 'sets', 'reps'],
    },
  },
];

async function runTurn(messages: LlmMessage[], label: string) {
  const events: LlmStreamEvent[] = [];
  for await (const ev of provider.streamTurn({ system: SYSTEM, messages, tools: TOOLS, thinking: 'low' })) {
    events.push(ev);
  }
  const usage = events.find((e) => e.type === 'usage');
  const turn = events.at(-1);
  if (turn?.type !== 'turn') throw new Error(`${label}: no terminal turn event`);
  console.log(`\n=== ${label} ===`);
  console.log('usage:', JSON.stringify(usage));
  console.log('text:', JSON.stringify(turn.assistant.text.slice(0, 120)));
  console.log('toolCalls:', JSON.stringify(turn.assistant.toolCalls));
  const ps = turn.assistant.providerState as { output?: { type?: string; encrypted_content?: unknown }[] };
  console.log(
    'providerState items:',
    (ps.output ?? []).map((o) => `${o.type}${o.encrypted_content ? '(encrypted)' : ''}`).join(', '),
  );
  return { events, turn, usage };
}

async function main() {
  // 1) Plain streaming + cold cache.
  const r1 = await runTurn([{ role: 'user', parts: [{ type: 'text', text: 'Name one recovery marker.' }] }], 'turn 1: plain');

  // 2) Tool call requested...
  const r2 = await runTurn(
    [{ role: 'user', parts: [{ type: 'text', text: 'Log 3 sets of 5 pull-ups using the tool.' }] }],
    'turn 2: tool call',
  );
  const call = r2.turn.assistant.toolCalls[0];
  if (!call) throw new Error('turn 2: expected a tool call');

  // 3) ...then the round-trip: replay the assistant turn (with its encrypted reasoning
  // in providerState) + the tool result. This exercises the exact multi-turn path the
  // agent loop uses.
  const r3 = await runTurn(
    [
      { role: 'user', parts: [{ type: 'text', text: 'Log 3 sets of 5 pull-ups using the tool.' }] },
      r2.turn.assistant,
      { role: 'tool', toolCallId: call.id, name: call.name, result: { ok: true, id: 42 } },
    ],
    'turn 3: tool result round-trip (encrypted reasoning replayed)',
  );
  if (r3.turn.assistant.text.length === 0 && r3.turn.assistant.toolCalls.length === 0) {
    throw new Error('turn 3: empty response after tool round-trip');
  }

  // 4) Cache check: same big prefix as turn 1, different question.
  const r4 = await runTurn([{ role: 'user', parts: [{ type: 'text', text: 'Name one progression method.' }] }], 'turn 4: cache probe');
  const u1 = r1.usage;
  const u4 = r4.usage;
  if (u4?.type === 'usage' && u1?.type === 'usage') {
    console.log(`\ncache: turn1 cached=${u1.cachedInTokens}, turn4 cached=${u4.cachedInTokens} of ${u4.inTokens}`);
    if (u4.cachedInTokens === 0) console.warn('WARN: no cache hit on turn 4 (may need a retry — implicit caches can lag)');
  }

  console.log('\nSMOKE OK');
}

main().catch((err) => {
  console.error('SMOKE FAILED:', err);
  process.exit(1);
});
```

Note: `tsx` must resolve the `@/` alias. Check how existing scripts do it: `scripts/export-user-data.ts` imports `@/server/...` — copy its invocation pattern. If tsx doesn't pick up the alias from tsconfig automatically, run with `pnpm exec tsx --tsconfig tsconfig.json scripts/xai-smoke.ts` or check for an existing `tsconfig-paths` setup in package.json scripts and mirror it. Do NOT convert the script to relative imports.

- [ ] **Step 2: Run it live against grok-4.3**

Run (key comes from the orchestrator / main checkout's `.env.local`):
`XAI_API_KEY=<key> pnpm exec tsx scripts/xai-smoke.ts`

Expected output: four turns logged; turn 2 shows a `log_session` toolCall with parsed args; turn 3 completes after the round-trip (this PROVES the encrypted-reasoning replay is accepted); providerState items include `reasoning(encrypted)`; turn 4 shows `cachedInTokens > 0`.

- [ ] **Step 3: Fix divergences (expected — this step is the point of the task)**

Where the real API differs from our mocked belief, fix `src/server/llm/providers/xai.ts` AND the corresponding cases in `tests/server/llm/providers/xai.test.ts` to match reality. Known uncertainty hotspots:
- `reasoning: { effort }` might need to be `reasoning_effort` (a 400 on turn 1 tells you).
- `include: ['reasoning.encrypted_content']` item naming.
- Event type names for reasoning summary deltas (`response.reasoning_summary_text.delta` vs another name) — if reasoning deltas simply never appear, that's acceptable (the loop drops `thinking` events anyway); note it in the script output rather than blocking.
- Replayed `function_call` items may require the `id` field (`fc_...`) present or absent; user/assistant message content might need `[{type:'input_text',...}]` parts instead of plain strings.
- usage field names (`input_tokens_details` vs `prompt_tokens_details`).

After any fix: `pnpm vitest run tests/server/llm/providers/xai.test.ts && pnpm exec tsc --noEmit`, then re-run the smoke until it prints `SMOKE OK`.

- [ ] **Step 4: Run the full test suite**

Run: `pnpm test`
Expected: all ~140 files PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/xai-smoke.ts src/server/llm/providers/xai.ts tests/server/llm/providers/xai.test.ts
git commit -m "llm: xai live smoke script; align provider with real Responses API"
```

---

### Task 5: Docs

**Files:**
- Modify: `CLAUDE.md` (the "Stack at a glance" LLM bullet + "Testing without real auth or real Gemini" if needed)

- [ ] **Step 1: Update CLAUDE.md**

In the **Stack at a glance → LLM** bullet, change the provider list sentence to mention the third provider, e.g.: `selects the trainer brain by LLM_PROVIDER — gemini (Google @google/genai, US), openrouter (OpenAI-compatible; DeepSeek in prod), or xai (native xAI Responses API, store:false, encrypted-reasoning round-trip; XAI_API_KEY + XAI_MODEL, smoke: scripts/xai-smoke.ts)`. Keep the rest of the bullet intact.

- [ ] **Step 2: Full verification**

Run: `pnpm test && pnpm exec tsc --noEmit && pnpm lint && pnpm build`
Expected: all green.

- [ ] **Step 3: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: xai provider in stack overview"
```
