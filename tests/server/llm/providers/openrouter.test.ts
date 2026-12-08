import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LlmStreamEvent } from '@/server/llm/provider';

const create = vi.fn();
const ctor = vi.fn();
const warn = vi.fn();

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: (...args: unknown[]) => create(...args) } };
    constructor(opts: unknown) {
      ctor(opts);
    }
  },
}));

vi.mock('@/server/log', () => ({
  log: { warn: (...args: unknown[]) => warn(...args) },
}));

import { openrouterProvider } from '@/server/llm/providers/openrouter';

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
  return openrouterProvider({
    apiKey: 'sk-test',
    baseURL: 'https://openrouter.ai/api/v1',
    modelId: 'openai/gpt-5',
    appUrl: 'https://fitness.example',
    appTitle: 'Fitness AI',
  });
}

describe('openrouterProvider', () => {
  it('streams text, accumulates split tool-call fragments, emits usage with cost, and a terminal turn', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'Hej' } }] };
        yield {
          choices: [
            { delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'echo', arguments: '{"mes' } }] } },
          ],
        };
        yield {
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'sage":"x"}' } }] } }],
        };
        yield {
          choices: [{ delta: {} }],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 5,
            cost: 0.002,
            prompt_tokens_details: { cached_tokens: 3 },
          },
        };
      },
    }));

    const provider = makeProvider();
    expect(provider.name).toBe('openrouter');
    expect(provider.modelId).toBe('openai/gpt-5');

    const events = await collect(
      provider.streamTurn({ system: 'sys', messages: [], tools: [], thinking: 'medium' }),
    );

    expect(events[0]).toEqual({ type: 'text', delta: 'Hej' });

    const usage = events.find((e) => e.type === 'usage');
    expect(usage).toEqual({
      type: 'usage',
      inTokens: 12,
      outTokens: 5,
      cachedInTokens: 3,
      costUsd: 0.002,
    });

    const turn = events.at(-1);
    expect(turn?.type).toBe('turn');
    if (turn?.type === 'turn') {
      expect(turn.assistant.text).toBe('Hej');
      expect(turn.assistant.toolCalls).toEqual([{ id: 't1', name: 'echo', args: { message: 'x' } }]);
      const ps = turn.assistant.providerState as {
        content: string;
        tool_calls: { id: string; type: string; function: { name: string; arguments: string } }[];
      };
      expect(ps.content).toBe('Hej');
      expect(ps.tool_calls).toEqual([
        { id: 't1', type: 'function', function: { name: 'echo', arguments: '{"message":"x"}' } },
      ]);
    }
  });

  it('passes reasoning effort + exclude through the request body and omits reasoning_effort', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
      },
    }));

    await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'high' }),
    );

    const body = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.model).toBe('openai/gpt-5');
    expect(body.stream).toBe(true);
    expect(body.reasoning).toEqual({ effort: 'high', exclude: true });
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.tools).toBeUndefined(); // omitted when empty
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it('includes the pinned provider routing policy in the request body when providerRouting is set', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
      },
    }));

    const routing = {
      only: ['fireworks', 'deepinfra', 'together'],
      data_collection: 'deny',
      zdr: true,
      allow_fallbacks: false,
    };
    const provider = openrouterProvider({
      apiKey: 'sk-test',
      baseURL: 'https://openrouter.ai/api/v1',
      modelId: 'deepseek/deepseek-v4-pro',
      providerRouting: routing,
    });

    await collect(provider.streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }));

    const body = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.provider).toEqual({
      only: ['fireworks', 'deepinfra', 'together'],
      data_collection: 'deny',
      zdr: true,
      allow_fallbacks: false,
    });
  });

  it('omits the provider routing field when providerRouting is unset', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
      },
    }));

    await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );

    const body = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.provider).toBeUndefined();
  });

  it('puts a cache_control breakpoint on the system block for Anthropic models (prompt caching)', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
      },
    }));

    const provider = openrouterProvider({
      apiKey: 'sk-test',
      baseURL: 'https://openrouter.ai/api/v1',
      modelId: 'anthropic/claude-sonnet-5',
    });
    await collect(provider.streamTurn({ system: 'sys', messages: [], tools: [], thinking: 'medium' }));

    const body = create.mock.calls[0]?.[0] as { messages: unknown[]; cache_control?: unknown };
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
    });
    // Explicit per-block breakpoint, not the top-level automatic mode.
    expect(body.cache_control).toBeUndefined();
  });

  it('keeps the system content a plain string for non-Anthropic models (DeepSeek prod byte-identical)', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
      },
    }));

    const provider = openrouterProvider({
      apiKey: 'sk-test',
      baseURL: 'https://openrouter.ai/api/v1',
      modelId: 'deepseek/deepseek-v4-pro',
    });
    await collect(provider.streamTurn({ system: 'sys', messages: [], tools: [], thinking: 'medium' }));

    const body = create.mock.calls[0]?.[0] as { messages: unknown[]; cache_control?: unknown };
    expect(body.messages[0]).toEqual({ role: 'system', content: 'sys' });
    expect(body.cache_control).toBeUndefined();
  });

  it('passes xhigh (max) effort through to the reasoning body unclamped', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
      },
    }));

    await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'xhigh' }),
    );

    const body = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.reasoning).toEqual({ effort: 'xhigh', exclude: true });
  });

  it('builds OpenAI messages from neutral messages and replays assistant providerState', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
      },
    }));

    const rawToolCalls = [
      { id: 't1', type: 'function', function: { name: 'echo', arguments: '{"m":1}' } },
    ];
    await collect(
      makeProvider().streamTurn({
        system: 'sys',
        messages: [
          { role: 'user', parts: [{ type: 'text', text: 'hi' }, { type: 'text', text: 'there' }] },
          {
            role: 'assistant',
            text: 'calling',
            toolCalls: [{ id: 't1', name: 'echo', args: { m: 1 } }],
            providerState: { content: 'calling', tool_calls: rawToolCalls },
          },
          { role: 'tool', toolCallId: 't1', name: 'echo', result: { ok: true } },
        ],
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

    const body = create.mock.calls[0]?.[0] as {
      messages: unknown[];
      tools: unknown[];
    };
    expect(body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi\nthere' },
      { role: 'assistant', content: 'calling', tool_calls: rawToolCalls },
      { role: 'tool', tool_call_id: 't1', content: JSON.stringify({ ok: true }) },
    ]);
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'echo',
          description: 'echoes',
          parameters: {
            type: 'object',
            properties: { message: { type: 'string' } },
            required: ['message'],
          },
        },
      },
    ]);
  });

  it('configures the client with baseURL, apiKey, and OpenRouter headers', () => {
    makeProvider();
    expect(ctor).toHaveBeenCalledWith({
      apiKey: 'sk-test',
      baseURL: 'https://openrouter.ai/api/v1',
      defaultHeaders: { 'HTTP-Referer': 'https://fitness.example', 'X-Title': 'Fitness AI' },
    });
  });

  it('omits headers when appUrl/appTitle are unset', () => {
    openrouterProvider({ apiKey: 'k', baseURL: 'b', modelId: 'm' });
    expect(ctor).toHaveBeenCalledWith({ apiKey: 'k', baseURL: 'b', defaultHeaders: {} });
  });

  it('yields thinking deltas from reasoning fields', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { reasoning: 'thinking out loud' } }] };
        yield { choices: [{ delta: { content: 'answer' } }] };
      },
    }));

    const events = await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'low' }),
    );
    expect(events[0]).toEqual({ type: 'thinking', delta: 'thinking out loud' });
    expect(events[1]).toEqual({ type: 'text', delta: 'answer' });
    const turn = events.at(-1);
    if (turn?.type === 'turn') expect(turn.assistant.text).toBe('answer');
  });

  it('still emits the usage event (costUsd undefined) and warns when cost is missing', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
        yield {
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 9, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 1 } },
        };
      },
    }));

    const events = await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );

    const usage = events.find((e) => e.type === 'usage');
    expect(usage).toEqual({
      type: 'usage',
      inTokens: 9,
      outTokens: 4,
      cachedInTokens: 1,
      costUsd: undefined,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({ model: 'openai/gpt-5' });
  });

  it('treats a streamed cost:0 as no usable cost (costUsd undefined) and warns', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
        yield {
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 9, completion_tokens: 4, cost: 0, prompt_tokens_details: { cached_tokens: 1 } },
        };
      },
    }));

    const events = await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );

    const usage = events.find((e) => e.type === 'usage');
    expect(usage).toEqual({
      type: 'usage',
      inTokens: 9,
      outTokens: 4,
      cachedInTokens: 1,
      costUsd: undefined,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({ model: 'openai/gpt-5' });
  });

  it('forwards the abort signal to the OpenAI client create() as request options (TURN_MAX_MS watchdog)', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'ok' } }] };
      },
    }));

    const ac = new AbortController();
    await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium', signal: ac.signal }),
    );

    // create(body, options): the watchdog's signal must ride the second (RequestOptions) arg so
    // an aborted turn cancels the in-flight request instead of leaving a zombie call burning tokens.
    expect(create.mock.calls[0]?.[1]).toMatchObject({ signal: ac.signal });
  });

  it('yields tool_delta with the resolved name for each tool-call fragment', async () => {
    // two chunks for one tool call — first carries the name, second only args
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          choices: [
            { delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'send_user_message', arguments: '{"te' } }] } },
          ],
        };
        yield {
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'xt":"hej"}' } }] } }],
        };
      },
    }));

    const events = await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );
    const deltas = events.filter((e) => e.type === 'tool_delta');
    expect(deltas).toEqual([
      { type: 'tool_delta', name: 'send_user_message' },
      { type: 'tool_delta', name: 'send_user_message' }, // name resolved from the accumulated entry
    ]);
  });

  it('tolerates empty/invalid tool-call arguments by parsing to {}', async () => {
    create.mockImplementationOnce(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'noop', arguments: '' } }] } }] };
      },
    }));

    const events = await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );
    const turn = events.at(-1);
    if (turn?.type === 'turn') {
      expect(turn.assistant.toolCalls).toEqual([{ id: 't1', name: 'noop', args: {} }]);
    }
  });
});
