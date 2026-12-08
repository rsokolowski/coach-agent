import { describe, it, expect, vi, beforeEach } from 'vitest';

const isTrainerOverBudget = vi.fn();
const generateAgentStream = vi.fn();
const recordLlmCall = vi.fn();

vi.mock('@/server/llm/budget', () => ({ isTrainerOverBudget: (...a: unknown[]) => isTrainerOverBudget(...a) }));
vi.mock('@/server/llm/gemini', () => ({
  researchModelId: () => 'test-model',
  generateAgentStream: (...a: unknown[]) => generateAgentStream(...a),
}));
vi.mock('@/server/llm/cost', () => ({ recordLlmCall: (...a: unknown[]) => recordLlmCall(...a) }));
vi.mock('@/server/log', () => ({ log: { warn: vi.fn(), error: vi.fn() } }));

// Build an async iterable of stream chunks shaped like the genai stream.
function stream(text: string) {
  return (async function* () {
    yield {
      candidates: [{ content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    };
  })();
}

const ARGS = { userId: 'u1', goalName: 'Podciąganie', itemTitle: 'Pull A', kind: 'missed_report_evening' as const };

beforeEach(() => {
  isTrainerOverBudget.mockReset();
  generateAgentStream.mockReset();
  recordLlmCall.mockReset();
});

describe('generateNagCopy', () => {
  it('uses the fallback when over budget (no LLM call)', async () => {
    isTrainerOverBudget.mockResolvedValue(true);
    const { generateNagCopy, nagFallbackBody } = await import('@/server/notifications/copy');
    const out = await generateNagCopy(ARGS);
    expect(out.body).toBe(nagFallbackBody('Pull A'));
    expect(generateAgentStream).not.toHaveBeenCalled();
  });

  it('returns LLM text and records cost on the happy path', async () => {
    isTrainerOverBudget.mockResolvedValue(false);
    generateAgentStream.mockResolvedValue(stream('Wczoraj był trening — dorzuć raport!'));
    const { generateNagCopy } = await import('@/server/notifications/copy');
    const out = await generateNagCopy(ARGS);
    expect(out.body).toBe('Wczoraj był trening — dorzuć raport!');
    expect(recordLlmCall).toHaveBeenCalledOnce();
  });

  it('falls back when the LLM throws', async () => {
    isTrainerOverBudget.mockResolvedValue(false);
    generateAgentStream.mockRejectedValue(new Error('boom'));
    const { generateNagCopy, nagFallbackBody } = await import('@/server/notifications/copy');
    const out = await generateNagCopy(ARGS);
    expect(out.body).toBe(nagFallbackBody('Pull A'));
  });

  it('falls back when the LLM returns empty text', async () => {
    isTrainerOverBudget.mockResolvedValue(false);
    generateAgentStream.mockResolvedValue(stream('   '));
    const { generateNagCopy, nagFallbackBody } = await import('@/server/notifications/copy');
    const out = await generateNagCopy(ARGS);
    expect(out.body).toBe(nagFallbackBody('Pull A'));
  });
});
