import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ThinkingLevel as SdkThinkingLevel } from '@google/genai';
import type { LlmStreamEvent } from '@/server/llm/provider';

const generateAgentStream = vi.fn();

beforeEach(() => generateAgentStream.mockReset());

vi.mock('@/server/llm/gemini', () => ({
  generateAgentStream: (...args: unknown[]) => generateAgentStream(...args),
  researchModelId: () => 'gemini-3.5-flash',
}));

import { geminiProvider } from '@/server/llm/providers/gemini';

async function collect(it: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const out: LlmStreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

describe('geminiProvider', () => {
  it('translates a stream into text, usage, and a terminal turn event', async () => {
    const textPart = { text: 'Cześć' };
    const callPart = { functionCall: { id: 'c1', name: 'echo', args: { message: 'x' } } };
    generateAgentStream.mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        yield { candidates: [{ content: { parts: [textPart] } }] };
        yield {
          candidates: [{ content: { parts: [callPart] } }],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 4,
            cachedContentTokenCount: 0,
          },
        };
      },
    });

    const provider = geminiProvider();
    const events = await collect(
      provider.streamTurn({ system: 'sys', messages: [], tools: [], thinking: 'medium' }),
    );

    expect(provider.name).toBe('gemini');
    expect(provider.modelId).toBe('gemini-3.5-flash');

    expect(events).toEqual([
      { type: 'text', delta: 'Cześć' },
      { type: 'usage', inTokens: 10, outTokens: 4, cachedInTokens: 0 },
      {
        type: 'turn',
        assistant: {
          role: 'assistant',
          text: 'Cześć',
          toolCalls: [{ id: 'c1', name: 'echo', args: { message: 'x' } }],
          providerState: [textPart, callPart],
        },
      },
    ]);
  });

  it('yields thinking deltas without polluting the assistant text', async () => {
    generateAgentStream.mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        yield {
          candidates: [
            { content: { parts: [{ thought: true, text: 'myśl' }, { text: 'odpowiedź' }] } },
          ],
        };
      },
    });

    const events = await collect(
      geminiProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'low' }),
    );

    expect(events[0]).toEqual({ type: 'thinking', delta: 'myśl' });
    expect(events[1]).toEqual({ type: 'text', delta: 'odpowiedź' });
    const turn = events.at(-1);
    expect(turn?.type).toBe('turn');
    if (turn?.type === 'turn') expect(turn.assistant.text).toBe('odpowiedź');
  });

  it('builds Content[] from messages: replays providerState, coalesces tool results', async () => {
    generateAgentStream.mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        yield { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
      },
    });

    const modelParts = [{ functionCall: { id: 'c1', name: 'echo', args: { m: 1 } } }];
    await collect(
      geminiProvider().streamTurn({
        system: 'sys',
        messages: [
          { role: 'user', parts: [{ type: 'text', text: 'hi' }] },
          { role: 'assistant', text: '', toolCalls: [], providerState: modelParts },
          { role: 'tool', toolCallId: 'c1', name: 'echo', result: { ok: true } },
          { role: 'tool', toolCallId: 'c2', name: 'other', result: { ok: false } },
        ],
        tools: [],
        thinking: 'medium',
      }),
    );

    const arg = generateAgentStream.mock.calls[0]?.[0] as {
      model: string;
      contents: unknown[];
      config: { systemInstruction: string };
    };
    expect(arg.model).toBe('gemini-3.5-flash');
    expect(arg.config.systemInstruction).toBe('sys');
    expect(arg.contents).toEqual([
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: modelParts },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'c1', name: 'echo', response: { result: { ok: true } } } },
          { functionResponse: { id: 'c2', name: 'other', response: { result: { ok: false } } } },
        ],
      },
    ]);
  });

  it('maps tools to functionDeclarations and adds no googleSearch/toolConfig', async () => {
    generateAgentStream.mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        yield { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
      },
    });

    await collect(
      geminiProvider().streamTurn({
        system: 's',
        messages: [],
        tools: [
          {
            name: 'echo',
            description: 'echoes',
            parameters: {
              type: 'OBJECT',
              properties: { message: { type: 'STRING' } },
              required: ['message'],
            },
          },
        ],
        thinking: 'medium',
      }),
    );

    const config = generateAgentStream.mock.calls[0]?.[0]?.config as Record<string, unknown>;
    expect(config.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'echo',
            description: 'echoes',
            parameters: { type: 'OBJECT', properties: { message: { type: 'STRING' } }, required: ['message'] },
          },
        ],
      },
    ]);
    expect(config.toolConfig).toBeUndefined();
  });

  it('echoes the original tool-call id when present and OMITS it when empty', async () => {
    generateAgentStream.mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        yield { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
      },
    });

    await collect(
      geminiProvider().streamTurn({
        system: 'sys',
        messages: [
          // Empty id marks "Gemini gave no functionCall id" — the functionResponse must
          // be matched by name, with no fabricated id sent back.
          { role: 'tool', toolCallId: '', name: 'noid', result: { ok: 1 } },
          { role: 'tool', toolCallId: 'c9', name: 'withid', result: { ok: 2 } },
        ],
        tools: [],
        thinking: 'medium',
      }),
    );

    const contents = generateAgentStream.mock.calls[0]?.[0]?.contents as Array<{
      role: string;
      parts: Array<{ functionResponse?: { id?: string; name?: string } }>;
    }>;
    const toolTurn = contents.find((c) => c.parts.some((p) => p.functionResponse));
    expect(toolTurn?.parts).toEqual([
      { functionResponse: { name: 'noid', response: { result: { ok: 1 } } } },
      { functionResponse: { id: 'c9', name: 'withid', response: { result: { ok: 2 } } } },
    ]);
  });

  it('reports a function call with an empty id when Gemini provides none', async () => {
    generateAgentStream.mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        yield { candidates: [{ content: { parts: [{ functionCall: { name: 'echo', args: {} } }] } }] };
      },
    });

    const events = await collect(
      geminiProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'low' }),
    );
    const turn = events.at(-1);
    expect(turn?.type === 'turn' && turn.assistant.toolCalls).toEqual([
      { id: '', name: 'echo', args: {} },
    ]);
  });

  it('clamps xhigh thinking down to the SDK HIGH level (Gemini caps at HIGH)', async () => {
    generateAgentStream.mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        yield { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
      },
    });

    await collect(
      geminiProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'xhigh' }),
    );

    const config = generateAgentStream.mock.calls[0]?.[0]?.config as {
      thinkingConfig: { thinkingLevel: unknown };
    };
    expect(config.thinkingConfig.thinkingLevel).toBe(SdkThinkingLevel.HIGH);
  });

  it('requests thought summaries (includeThoughts) alongside the mapped thinkingLevel', async () => {
    generateAgentStream.mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        yield { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
      },
    });

    await collect(
      geminiProvider().streamTurn({ system: 's', messages: [], tools: [], thinking: 'medium' }),
    );

    const config = generateAgentStream.mock.calls[0]?.[0]?.config as {
      thinkingConfig: { thinkingLevel: unknown; includeThoughts?: boolean };
    };
    // Without includeThoughts, a tool-call-only trainer turn streams no part.thought,
    // so the loop sees zero deltas and never emits an activity signal.
    expect(config.thinkingConfig.includeThoughts).toBe(true);
    expect(config.thinkingConfig.thinkingLevel).toBe(SdkThinkingLevel.MEDIUM);
  });

  it('honors a custom modelId', () => {
    expect(geminiProvider('gemini-3.1-pro-preview').modelId).toBe('gemini-3.1-pro-preview');
  });
});
