import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resolveChartData } from '@/server/charts/resolver';
import type { ChartSpec } from '@/server/agent/shapes';

const mockExecute = vi.fn();
vi.mock('@/server/db/client', () => ({
  db: { execute: (...args: unknown[]) => mockExecute(...args) },
}));

beforeEach(() => {
  mockExecute.mockReset();
});

const baseSpec = (overrides: Partial<ChartSpec['source']> = {}): ChartSpec => ({
  type: 'line',
  title: 't',
  source: {
    from: 'plan_items_done',
    metric: 'top_set_weight',
    bucket: 'session',
    filter: { exercise_name: 'podciąganie' },
    ...overrides,
  } as ChartSpec['source'],
});

describe('resolveChartData', () => {
  it('returns [{ t, val }] for top_set_weight aggregated per session', async () => {
    mockExecute.mockResolvedValueOnce({
      rows: [
        { t: '2026-05-15', val: 20 },
        { t: '2026-05-18', val: 22.5 },
      ],
    });
    const out = await resolveChartData('goal-1', baseSpec());
    expect(out).toEqual([
      { t: '2026-05-15', val: 20 },
      { t: '2026-05-18', val: 22.5 },
    ]);
    expect(mockExecute).toHaveBeenCalledOnce();
  });

  it('returns [] when DB returns no rows', async () => {
    mockExecute.mockResolvedValueOnce({ rows: [] });
    const out = await resolveChartData('goal-1', baseSpec());
    expect(out).toEqual([]);
  });

  it('supports session_count metric', async () => {
    mockExecute.mockResolvedValueOnce({ rows: [{ t: '2026-05', val: 8 }] });
    const out = await resolveChartData('goal-1', baseSpec({ metric: 'session_count', bucket: 'month' }));
    expect(out[0]?.val).toBe(8);
  });

  it('throws explicit "not implemented" for unsupported metrics', async () => {
    await expect(
      resolveChartData('goal-1', baseSpec({ metric: 'max_duration_sec' })),
    ).rejects.toThrow(/not (yet )?implemented/i);
  });

  it('throws explicit "not implemented" for custom_jsonpath', async () => {
    await expect(
      resolveChartData('goal-1', baseSpec({ metric: { custom_jsonpath: '$.felt', agg: 'last' } })),
    ).rejects.toThrow(/not (yet )?implemented/i);
  });

  it('passes through null val from aggregate (e.g. empty avg_rpe)', async () => {
    mockExecute.mockResolvedValueOnce({ rows: [{ t: '2026-05', val: null }] });
    const out = await resolveChartData('goal-1', baseSpec({ metric: 'avg_rpe' }));
    expect(out).toEqual([{ t: '2026-05', val: null }]);
  });

  it("filters to status='done' so drafts on planned items never reach charts", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [] });
    await resolveChartData('goal-1', baseSpec());
    const q = mockExecute.mock.calls[0]?.[0];
    // Drizzle sql`` object: serialize and look for the literal filter chunk.
    expect(JSON.stringify(q)).toContain("pi.status = 'done'");

    mockExecute.mockResolvedValueOnce({ rows: [] });
    await resolveChartData('goal-1', baseSpec({ metric: 'session_count', bucket: 'day' }));
    expect(JSON.stringify(mockExecute.mock.calls[1]?.[0])).toContain("pi.status = 'done'");
  });
});
