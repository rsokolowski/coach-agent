import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LlmProvider, LlmStreamEvent } from '@/server/llm/provider';

// Vitest 4 hoists vi.mock factories above top-level const init, so the mock fns are
// created in a vi.hoisted block and referenced by the factories. Mock at the module
// boundary: the provider registry (so we control the LLM stream) and the cost recorder
// (a spy). fs/promises + formatLocalTime stay REAL — the prompt file is deterministic
// and the date formatter is pure, so the real ones make the assertions stronger.
const { getProvider, recordLlmCall } = vi.hoisted(() => ({
  getProvider: vi.fn(),
  recordLlmCall: vi.fn(async () => {}),
}));

vi.mock('@/server/llm/registry', () => ({ getProvider }));
vi.mock('@/server/llm/cost', () => ({ recordLlmCall }));
// formatLocalTime (real) lives in context.ts, whose transitive db imports would throw
// `DATABASE_URL is required` at module-load. Stub the one offending module (the db client)
// — NOT formatLocalTime, which stays real and is exercised by the date-prefix assertion.
vi.mock('@/server/db/client', () => ({ db: {}, pool: {} }));

import { runCompaction } from '@/server/agent/workbook/compaction';

type StreamReq = Parameters<LlmProvider['streamTurn']>[0];
type Capture = { req?: StreamReq };

// A fake provider whose streamTurn records its `req` and replays a fixed event list.
function fakeProvider(events: LlmStreamEvent[], capture: Capture): LlmProvider {
  return {
    name: 'mock',
    modelId: 'glm-test',
    streamTurn: vi.fn((req: StreamReq) => {
      capture.req = req;
      return (async function* () {
        for (const e of events) yield e;
      })();
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('runCompaction', () => {
  it('returns the trimmed assistant text and records the call as compact_workbook', async () => {
    const capture: Capture = {};
    getProvider.mockReturnValue(
      fakeProvider(
        [
          { type: 'usage', inTokens: 1200, outTokens: 340, cachedInTokens: 800, costUsd: 0.0021 },
          {
            type: 'turn',
            assistant: { role: 'assistant', text: '## Aktualny stan\nnowe A', toolCalls: [] },
          },
        ],
        capture,
      ),
    );

    const out = await runCompaction({
      userId: 'u1',
      a: 'stara A',
      notes: [{ createdAt: new Date('2026-06-30T12:00:00Z'), note: 'WCU 6kg' }],
      profileData: { notes: 'dossier' },
    });

    expect(out).toBe('## Aktualny stan\nnowe A');
    expect(getProvider).toHaveBeenCalledWith('compaction');
    expect(recordLlmCall).toHaveBeenCalledOnce();
    // Cost attribution feeds the spend gate: model id + usage numbers + the source tag
    // must be exactly what flows into llm_calls.
    expect(recordLlmCall).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        model: 'glm-test',
        source: 'compact_workbook',
        inTokens: 1200,
        outTokens: 340,
        cachedInTokens: 800,
        costUsd: 0.0021,
      }),
    );
  });

  it('builds the user message with profile/A/B markers + dated notes, empty tools, real system prompt', async () => {
    const capture: Capture = {};
    getProvider.mockReturnValue(
      fakeProvider(
        [
          { type: 'usage', inTokens: 10, outTokens: 5, cachedInTokens: 0 },
          { type: 'turn', assistant: { role: 'assistant', text: 'ok', toolCalls: [] } },
        ],
        capture,
      ),
    );

    await runCompaction({
      userId: 'u1',
      a: 'stara A',
      notes: [{ createdAt: new Date('2026-06-30T12:00:00Z'), note: 'WCU 6kg' }],
      profileData: { notes: 'dossier' },
    });

    const req = capture.req;
    expect(req).toBeDefined();
    expect(req!.tools).toEqual([]);
    // system is the real loaded compaction.en.md — non-empty.
    expect(typeof req!.system).toBe('string');
    expect(req!.system.length).toBeGreaterThan(0);

    const msg = req!.messages[0];
    expect(msg).toBeDefined();
    if (!msg || msg.role !== 'user') throw new Error('expected a user message');
    const userText = msg.parts[0]!.text;

    expect(userText).toContain('[USER_PROFILE]');
    expect(userText).toContain('[NOTATNIK — część A (obecna)]');
    expect(userText).toContain('[NOWE NOTATKI — część B do zintegrowania]');
    expect(userText).toContain('stara A'); // current part A interpolated
    expect(userText).toContain('WCU 6kg'); // new note text
    expect(userText).toContain('dossier'); // profile JSON serialized into context
    // Note line is date-prefixed via the real formatLocalTime (Europe/Warsaw, Polish Wd).
    expect(userText).toMatch(/\[2026-06-30 \d{2}:\d{2} Wt\]/);
  });

  it('throws on empty output (but still records the call first)', async () => {
    const capture: Capture = {};
    getProvider.mockReturnValue(
      fakeProvider(
        [
          { type: 'usage', inTokens: 10, outTokens: 0, cachedInTokens: 0 },
          { type: 'turn', assistant: { role: 'assistant', text: '', toolCalls: [] } },
        ],
        capture,
      ),
    );

    await expect(
      runCompaction({ userId: 'u1', a: 'stara A', notes: [], profileData: null }),
    ).rejects.toThrow(/empty output/);
    // The usage event arrives before the empty-output throw, so cost is still attributed.
    expect(recordLlmCall).toHaveBeenCalledOnce();
  });
});
