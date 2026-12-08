// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';

// buildUsageTree is pure, but the module also exports getAdminUsage which imports
// the db client (throws on load without DATABASE_URL). Stub it at the boundary per
// CLAUDE.md rule #9 — the pure rollup never touches `db`.
vi.mock('@/server/db/client', () => ({ db: {} }));

import { buildUsageTree } from '@/server/admin/usage';

const userRows = [
  { userId: 'u1', email: 'a@x.test', name: 'A', lastActive: new Date('2026-06-22T08:00:00Z'),
    messages: 3, sessions: 1, photos: 2, goals: 1, activeGoalName: 'Cel' },
];
const llmRows = [
  { userId: 'u1', day: '2026-06-22', source: 'chat', model: 'gemini-3.5-flash',
    costUsd: 0.03, inTokens: 100, outTokens: 50, cachedTokens: 10, calls: 2 },
  { userId: 'u1', day: '2026-06-22', source: 'research', model: 'gemini-3.1-pro-preview',
    costUsd: 0.10, inTokens: 200, outTokens: 80, cachedTokens: 0, calls: 1 },
  { userId: 'u1', day: '2026-06-21', source: 'chat', model: 'gemini-3.5-flash',
    costUsd: 0.01, inTokens: 40, outTokens: 20, cachedTokens: 0, calls: 1 },
];

describe('buildUsageTree', () => {
  it('nests llm rows into day + activity levels and rolls up totals', () => {
    const out = buildUsageTree(userRows, llmRows, 0.5, 7);
    expect(out.totalUsers).toBe(7);
    expect(out.orphanCostUsd).toBe(0.5);
    const u = out.users[0]!;
    expect(u.calls).toBe(4);
    expect(u.costUsd).toBeCloseTo(0.14, 6);
    expect(u.days.map((d) => d.date)).toEqual(['2026-06-22', '2026-06-21']); // newest first
    const d0 = u.days[0]!;
    expect(d0.calls).toBe(3);
    expect(d0.costUsd).toBeCloseTo(0.13, 6);
    expect(d0.activities).toHaveLength(2);
    expect(d0.activities.map((a) => a.source).sort()).toEqual(['chat', 'research']);
  });

  it('keeps a user with no llm rows but with non-llm activity', () => {
    const out = buildUsageTree(userRows, [], 0, 1);
    expect(out.users[0]!.days).toEqual([]);
    expect(out.users[0]!.costUsd).toBe(0);
    expect(out.users[0]!.messages).toBe(3);
  });

  it('preserves a NULL source (legacy bucket) and rolls it up', () => {
    const legacyRows = [
      { userId: 'u1', day: '2026-06-22', source: null, model: 'gemini-2.5-flash',
        costUsd: 0.02, inTokens: 60, outTokens: 30, cachedTokens: 0, calls: 1 },
    ];
    const out = buildUsageTree(userRows, legacyRows, 0, 1);
    const u = out.users[0]!;
    const d0 = u.days[0]!;
    const legacy = d0.activities[0]!;
    expect(legacy.source).toBeNull(); // UI maps null → sourceLegacy
    expect(legacy.calls).toBe(1);
    expect(legacy.costUsd).toBeCloseTo(0.02, 6);
    // null-source activity still rolls into day + user totals
    expect(d0.calls).toBe(1);
    expect(d0.costUsd).toBeCloseTo(0.02, 6);
    expect(u.calls).toBe(1);
    expect(u.costUsd).toBeCloseTo(0.02, 6);
  });
});
