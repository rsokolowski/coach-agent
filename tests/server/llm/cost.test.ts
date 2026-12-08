import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

const insertValues = vi.fn().mockResolvedValue(undefined);
vi.mock('@/server/db/client', () => ({ db: { insert: () => ({ values: insertValues }) } }));
vi.mock('@/server/db/schema', () => ({ llmCalls: {} }));

const warn = vi.fn();
vi.mock('@/server/log', () => ({ log: { warn: (...a: unknown[]) => warn(...a), info: () => {}, error: () => {}, debug: () => {} } }));

import { estimateCostUsd, recordLlmCall } from '@/server/llm/cost';

// A catalog carrying every model id the pricing tests exercise. Keys are catalog
// names; the pricing lookup resolves by each model's `id`.
const PRICING_CATALOG = {
  llm: {
    models: {
      'gemini-flash': { provider: 'gemini', id: 'gemini-3.5-flash', pricing: { input: 1.5, output: 9.0, cachedInput: 0.15 } },
      'gemini-pro': { provider: 'gemini', id: 'gemini-3.1-pro-preview', pricing: { input: 2.0, output: 12.0, cachedInput: 0.2 } },
      'flash-lite': { provider: 'gemini', id: 'gemini-3.1-flash-lite', pricing: { input: 0.25, output: 1.5, cachedInput: 0.025 } },
      'grok-43-or': { provider: 'openrouter', id: 'x-ai/grok-4.3', pricing: { input: 1.25, output: 2.5, cachedInput: 0.3125 } },
      'grok-45': { provider: 'xai', id: 'grok-4.5', pricing: { input: 2.0, output: 6.0, cachedInput: 0.5 } },
    },
  },
} as const;

beforeEach(() => {
  insertValues.mockClear();
  warn.mockClear();
  __setConfigForTests(testConfig(PRICING_CATALOG));
});
afterEach(() => __setConfigForTests(null));

describe('estimateCostUsd', () => {
  it('prices gemini-3.5-flash at 1.50 in / 9.00 out / 0.15 cached per Mtok', () => {
    expect(estimateCostUsd('gemini-3.5-flash', 1_000_000, 0)).toBeCloseTo(1.5, 6);
    expect(estimateCostUsd('gemini-3.5-flash', 0, 1_000_000)).toBeCloseTo(9.0, 6);
    // cachedInTok is a subset of inTok billed at the discounted cached rate
    expect(estimateCostUsd('gemini-3.5-flash', 1_000_000, 0, 1_000_000)).toBeCloseTo(0.15, 6);
  });

  it('prices gemini-3.1-pro-preview at 2.00 in / 12.00 out / 0.20 cached per Mtok (<=200k tier)', () => {
    expect(estimateCostUsd('gemini-3.1-pro-preview', 1_000_000, 0)).toBeCloseTo(2.0, 6);
    expect(estimateCostUsd('gemini-3.1-pro-preview', 0, 1_000_000)).toBeCloseTo(12.0, 6);
    expect(estimateCostUsd('gemini-3.1-pro-preview', 1_000_000, 0, 1_000_000)).toBeCloseTo(0.2, 6);
  });

  it('prices gemini-3.1-flash-lite at 0.25 in / 1.50 out / 0.025 cached per Mtok', () => {
    expect(estimateCostUsd('gemini-3.1-flash-lite', 1_000_000, 0)).toBeCloseTo(0.25, 6);
    expect(estimateCostUsd('gemini-3.1-flash-lite', 0, 1_000_000)).toBeCloseTo(1.5, 6);
    expect(estimateCostUsd('gemini-3.1-flash-lite', 1_000_000, 0, 1_000_000)).toBeCloseTo(0.025, 6);
  });

  it('falls back to the gemini-3.5-flash rate and warns once for an unknown model id', () => {
    // unknown id → fallback rate (1.50/9.00/0.15), warned exactly once per id
    expect(estimateCostUsd('some/unknown-model', 1_000_000, 0)).toBeCloseTo(1.5, 6);
    expect(estimateCostUsd('some/unknown-model', 0, 1_000_000)).toBeCloseTo(9.0, 6);
    const calls = warn.mock.calls.filter((c) => (c[0] as { model?: string })?.model === 'some/unknown-model');
    expect(calls).toHaveLength(1);
  });
});

describe('recordLlmCall', () => {
  it('records the explicit costUsd override verbatim when provided', async () => {
    await recordLlmCall({ userId: 'u', model: 'x-ai/grok-4.3', inTokens: 100, outTokens: 50, costUsd: 0.0123, source: 'chat' });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ costUsd: '0.0123' }));
  });
  it('formats the override through toFixed(4) rather than storing it raw', async () => {
    await recordLlmCall({ userId: 'u', model: 'x-ai/grok-4.3', inTokens: 100, outTokens: 50, costUsd: 0.5, source: 'chat' });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ costUsd: '0.5000' }));
  });
  it('computes cost when no override is given', async () => {
    await recordLlmCall({ userId: 'u', model: 'gemini-3.5-flash', inTokens: 1_000_000, outTokens: 0, source: 'chat' });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ costUsd: '1.5000' }));
  });
  it('falls back to the token estimate when costUsd is 0 (OpenRouter streams cost:0)', async () => {
    // grok-4.3 input is $1.25/Mtok → 1M input tokens estimates to $1.2500, not $0.
    await recordLlmCall({ userId: 'u', model: 'x-ai/grok-4.3', inTokens: 1_000_000, outTokens: 0, costUsd: 0, source: 'chat' });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ costUsd: '1.2500' }));
  });
  it('falls back to the token estimate when costUsd is undefined', async () => {
    await recordLlmCall({ userId: 'u', model: 'x-ai/grok-4.3', inTokens: 1_000_000, outTokens: 0, costUsd: undefined, source: 'chat' });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ costUsd: '1.2500' }));
  });
  it('records a real positive override verbatim, not the estimate', async () => {
    await recordLlmCall({ userId: 'u', model: 'x-ai/grok-4.3', inTokens: 1_000_000, outTokens: 0, costUsd: 0.0789, source: 'chat' });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ costUsd: '0.0789' }));
  });
  it('estimates grok-4.5 with the cached-input discount', async () => {
    // 1M in (600k cached) + 100k out: 0.4*2.00 + 0.6*0.50 + 0.1*6.00 = 1.70
    await recordLlmCall({
      userId: 'u', model: 'grok-4.5', inTokens: 1_000_000, outTokens: 100_000,
      cachedInTokens: 600_000, costUsd: undefined, source: 'chat',
    });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ costUsd: '1.7000' }));
  });
  it('persists the source tag', async () => {
    await recordLlmCall({
      userId: 'u1', model: 'gemini-3.5-flash',
      inTokens: 100, outTokens: 50, source: 'web_search',
    });
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'web_search', userId: 'u1' }),
    );
  });
});
