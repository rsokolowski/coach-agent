import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GoalResolution } from '@/server/db/queries';

const { getGoalByIdOrName, readGoalWorkbook, listRecentSessions } = vi.hoisted(() => ({
  getGoalByIdOrName: vi.fn(async () => ({ kind: 'not_found' }) as GoalResolution),
  readGoalWorkbook: vi.fn(async () => null as { markdown: string } | null),
  listRecentSessions: vi.fn(async () => [] as Array<Record<string, unknown>>),
}));

vi.mock('@/server/db/queries', () => ({ getGoalByIdOrName, readGoalWorkbook, listRecentSessions }));

import { readPastGoalTool } from '@/server/agent/tools/read-past-goal';
import type { ToolContext } from '@/server/agent/types';

const ctx = (over?: Partial<ToolContext>): ToolContext => ({
  userId: 'u1',
  activeGoalId: 'g-active',
  invocationContext: 'chat',
  ...over,
});

const ok = (goal: Record<string, unknown>): GoalResolution =>
  ({ kind: 'ok', goal } as unknown as GoalResolution);

beforeEach(() => {
  getGoalByIdOrName.mockReset();
  readGoalWorkbook.mockReset();
  listRecentSessions.mockReset();
  getGoalByIdOrName.mockResolvedValue({ kind: 'not_found' });
  readGoalWorkbook.mockResolvedValue(null);
  listRecentSessions.mockResolvedValue([]);
});

describe('read_past_goal', () => {
  it('returns the workbook + recent sessions for an owned goal (by id)', async () => {
    getGoalByIdOrName.mockResolvedValue(ok({ id: 'g-old', name: 'Podciągnięcie na jednej ręce' }));
    readGoalWorkbook.mockResolvedValue({ markdown: '## Aktualny stan\nProgres negatywów.' });
    listRecentSessions.mockResolvedValue([
      { plannedDate: '2026-05-10', planned: { title: 'Negatywy OAC' } },
      { plannedDate: '2026-05-08', planned: {} },
    ]);

    const r = (await readPastGoalTool.execute({ goal_id: 'g-old' }, ctx())) as {
      name: string;
      workbook_markdown: string;
      recent_sessions: Array<{ date: string; title: string }>;
    };

    expect(getGoalByIdOrName).toHaveBeenCalledWith('u1', 'g-old');
    // Workbook + sessions are read against the resolved goal's id, not the raw input.
    expect(readGoalWorkbook).toHaveBeenCalledWith('g-old');
    expect(listRecentSessions).toHaveBeenCalledWith('g-old', 5);
    expect(r.name).toBe('Podciągnięcie na jednej ręce');
    expect(r.workbook_markdown).toContain('Aktualny stan');
    expect(r.recent_sessions).toEqual([
      { date: '2026-05-10', title: 'Negatywy OAC' },
      { date: '2026-05-08', title: '' },
    ]);
  });

  it('resolves by NAME and returns that goal\'s workbook', async () => {
    // The model passed the goal name the user said, not a UUID — the resolver matches it.
    getGoalByIdOrName.mockResolvedValue(ok({ id: 'g-name', name: 'Szpagat poprzeczny' }));
    readGoalWorkbook.mockResolvedValue({ markdown: '## Plan\n4×/tydzień mobilność.' });

    const r = (await readPastGoalTool.execute({ goal_id: 'Szpagat poprzeczny' }, ctx())) as {
      name: string;
      workbook_markdown: string;
    };

    expect(getGoalByIdOrName).toHaveBeenCalledWith('u1', 'Szpagat poprzeczny');
    expect(readGoalWorkbook).toHaveBeenCalledWith('g-name');
    expect(r.name).toBe('Szpagat poprzeczny');
    expect(r.workbook_markdown).toContain('4×/tydzień');
  });

  it('returns an empty workbook string when the goal has none', async () => {
    getGoalByIdOrName.mockResolvedValue(ok({ id: 'g-old', name: 'Cel bez notatnika' }));
    readGoalWorkbook.mockResolvedValue(null);
    listRecentSessions.mockResolvedValue([]);

    const r = (await readPastGoalTool.execute({ goal_id: 'g-old' }, ctx())) as {
      workbook_markdown: string;
      recent_sessions: unknown[];
    };
    expect(r.workbook_markdown).toBe('');
    expect(r.recent_sessions).toEqual([]);
  });

  it('errors gracefully for a non-existent name (not_found) without touching workbook/sessions', async () => {
    getGoalByIdOrName.mockResolvedValue({ kind: 'not_found' });
    await expect(readPastGoalTool.execute({ goal_id: 'Cel którego nie ma' }, ctx())).rejects.toThrow();
    expect(readGoalWorkbook).not.toHaveBeenCalled();
    expect(listRecentSessions).not.toHaveBeenCalled();
  });

  it('asks to disambiguate when a name matches >1 goal (ambiguous)', async () => {
    getGoalByIdOrName.mockResolvedValue({ kind: 'ambiguous', ids: ['g-1', 'g-2'] });
    await expect(readPastGoalTool.execute({ goal_id: 'Bieganie' }, ctx())).rejects.toThrow(
      /disambiguate/,
    );
    expect(readGoalWorkbook).not.toHaveBeenCalled();
    expect(listRecentSessions).not.toHaveBeenCalled();
  });

  it('does not resolve a goal owned by another user (scoped: not_found)', async () => {
    // The resolver is scoped to ctx.userId — a name/id that belongs to another user
    // comes back as not_found here, and the tool must error rather than read it.
    getGoalByIdOrName.mockResolvedValue({ kind: 'not_found' });
    await expect(
      readPastGoalTool.execute({ goal_id: 'Czyjś cudzy cel' }, ctx({ userId: 'u1' })),
    ).rejects.toThrow();
    expect(getGoalByIdOrName).toHaveBeenCalledWith('u1', 'Czyjś cudzy cel');
    expect(readGoalWorkbook).not.toHaveBeenCalled();
  });

  it('rejects a missing/empty goal_id before hitting the DB', async () => {
    await expect(readPastGoalTool.execute({ goal_id: '' }, ctx())).rejects.toThrow();
    await expect(readPastGoalTool.execute({}, ctx())).rejects.toThrow();
    expect(getGoalByIdOrName).not.toHaveBeenCalled();
  });
});
