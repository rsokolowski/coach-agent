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

  it('yields tool_delta on function_call_arguments deltas, named via output_item.added', async () => {
    mockStream([
      { type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', name: 'set_plan_day' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"da' },
      COMPLETED([]),
    ]);
    const events = await collect(
      makeProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );
    expect(events).toContainEqual({ type: 'tool_delta', name: 'set_plan_day' });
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
