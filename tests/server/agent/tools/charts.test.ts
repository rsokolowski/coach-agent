import { describe, it, expect, vi, beforeEach } from 'vitest';

const TEST_UUID = '11111111-1111-4111-8111-111111111111';

let chartsRows: Array<{ id: string; goalId: string; name: string; spec: unknown }> = [];
const inserts: unknown[] = [];
const updates: unknown[] = [];
const deletes: string[] = [];

vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(chartsRows.slice(0, 1)),
        }),
      }),
    }),
    insert: () => ({
      values: (v: unknown) => ({
        returning: () => {
          inserts.push(v);
          return Promise.resolve([{ id: `chart-${inserts.length}` }]);
        },
      }),
    }),
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          updates.push(v);
          return Promise.resolve();
        },
      }),
    }),
    delete: () => ({
      where: () => {
        deletes.push('deleted');
        return Promise.resolve();
      },
    }),
  },
}));

vi.mock('@/server/charts/resolver', () => ({
  resolveChartData: vi.fn(),
}));

import { resolveChartData } from '@/server/charts/resolver';
import {
  chartDefineTool,
  chartDeleteTool,
  getChartDataTool,
} from '@/server/agent/tools/charts';

beforeEach(() => {
  chartsRows = [];
  inserts.length = 0;
  updates.length = 0;
  deletes.length = 0;
  vi.mocked(resolveChartData).mockReset();
});

const validSpec = {
  type: 'line',
  title: 'Top set podciągnięć',
  source: {
    from: 'plan_items_done',
    metric: 'top_set_weight',
    bucket: 'session',
  },
};

describe('chart_define', () => {
  it('rejects without active goal', async () => {
    await expect(
      chartDefineTool.execute({ name: 'x', spec: validSpec }, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow(/active goal/);
  });

  it('rejects bad spec', async () => {
    await expect(
      chartDefineTool.execute({ name: 'x', spec: { type: 'line' } }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  it('inserts and returns chart id', async () => {
    const r = await chartDefineTool.execute(
      { name: 'Top set', spec: validSpec },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true, id: 'chart-1' });
    expect(inserts.length).toBe(1);
    expect(updates.length).toBe(0);
  });

  // §16 M1 idempotency: a close_day re-run re-invokes chart_define with the same name.
  // It must UPDATE the existing same-named chart, not INSERT a duplicate.
  it('updates the existing same-named chart instead of inserting a duplicate (re-run)', async () => {
    chartsRows = [{ id: 'existing-chart', goalId: 'g1', name: 'Top set', spec: validSpec }];
    const r = await chartDefineTool.execute(
      { name: 'Top set', spec: validSpec },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day' },
    );
    expect(r).toMatchObject({ ok: true, id: 'existing-chart' });
    expect(inserts.length).toBe(0);
    expect(updates.length).toBe(1);
  });
});

describe('chart_delete', () => {
  it('deletes a chart owned by active goal', async () => {
    chartsRows = [{ id: 'c1', goalId: 'g1', name: 'X', spec: validSpec }];
    await chartDeleteTool.execute({ id: TEST_UUID }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(deletes.length).toBe(1);
  });
});

describe('get_chart_data', () => {
  it('resolves data for an owned chart', async () => {
    chartsRows = [{ id: 'c1', goalId: 'g1', name: 'X', spec: validSpec }];
    vi.mocked(resolveChartData).mockResolvedValueOnce([{ t: '2026-05-20', val: 22.5 }]);
    const r = await getChartDataTool.execute({ chart_id: TEST_UUID }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(r).toMatchObject({ data: [{ t: '2026-05-20', val: 22.5 }] });
  });

  it('rejects when chart not owned by active goal', async () => {
    chartsRows = [{ id: 'c1', goalId: 'OTHER', name: 'X', spec: validSpec }];
    await expect(
      getChartDataTool.execute({ chart_id: TEST_UUID }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' }),
    ).rejects.toThrow(/not found/i);
  });
});
