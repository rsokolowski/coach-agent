import { describe, it, expect, vi, beforeEach } from 'vitest';

const { upserts, getDaySummary } = vi.hoisted(() => ({
  upserts: [] as Array<Record<string, unknown>>,
  getDaySummary: vi.fn(async () => null as Record<string, unknown> | null),
}));

vi.mock('@/server/db/queries', () => ({
  upsertDaySummary: vi.fn(async (v: Record<string, unknown>) => {
    upserts.push(v);
  }),
  getDaySummary,
}));

// Pin "today" so the past/future guard is deterministic.
vi.mock('@/lib/format', () => ({ todayLocalIso: () => '2026-06-12' }));

import { writeDaySummaryTool } from '@/server/agent/tools/day-summary';
import type { ToolContext } from '@/server/agent/types';

const ctx = (over?: Partial<ToolContext>): ToolContext => ({
  userId: 'u1',
  activeGoalId: 'g1',
  invocationContext: 'close_day',
  ...over,
});

beforeEach(() => {
  upserts.length = 0;
  getDaySummary.mockReset();
  getDaySummary.mockResolvedValue(null);
});

describe('write_day_summary', () => {
  it('allows close_day for any date (incl. today)', async () => {
    await writeDaySummaryTool.execute({ date: '2026-06-12', content: 'x' }, ctx());
    expect(upserts).toHaveLength(1);
  });

  it('allows chat for a past date with no existing summary', async () => {
    getDaySummary.mockResolvedValue(null);
    await writeDaySummaryTool.execute(
      { date: '2026-06-10', content: 'x' },
      ctx({ invocationContext: 'chat' }),
    );
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toEqual({ userId: 'u1', goalId: 'g1', date: '2026-06-10', content: 'x' });
  });

  it('rejects chat overwriting an already-closed day', async () => {
    getDaySummary.mockResolvedValue({ id: 's1', content: 'real coach commentary' });
    await expect(
      writeDaySummaryTool.execute(
        { date: '2026-06-10', content: 'x' },
        ctx({ invocationContext: 'chat' }),
      ),
    ).rejects.toThrow(/already closed/);
    expect(upserts).toHaveLength(0);
  });

  it('allows close_day to overwrite an existing summary (guard is chat-only)', async () => {
    getDaySummary.mockResolvedValue({ id: 's1', content: 'real coach commentary' });
    await writeDaySummaryTool.execute({ date: '2026-06-10', content: 'x' }, ctx());
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toEqual({ userId: 'u1', goalId: 'g1', date: '2026-06-10', content: 'x' });
  });

  it('rejects chat for today (user may still train)', async () => {
    await expect(
      writeDaySummaryTool.execute({ date: '2026-06-12', content: 'x' }, ctx({ invocationContext: 'chat' })),
    ).rejects.toThrow(/past days/);
    expect(upserts).toHaveLength(0);
  });

  it('rejects a malformed date', async () => {
    await expect(
      writeDaySummaryTool.execute({ date: 'not-a-date', content: 'x' }, ctx()),
    ).rejects.toThrow();
    expect(upserts).toHaveLength(0);
  });

  it('rejects when there is no active goal', async () => {
    await expect(
      writeDaySummaryTool.execute({ date: '2026-06-10', content: 'x' }, ctx({ activeGoalId: undefined })),
    ).rejects.toThrow();
    expect(upserts).toHaveLength(0);
  });
});
