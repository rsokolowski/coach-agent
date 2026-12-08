import { describe, it, expect, vi, beforeEach } from 'vitest';

const { appendWorkbookNote, readGoalWorkbook, liveWorkbookNoteChars } = vi.hoisted(() => ({
  appendWorkbookNote: vi.fn(async () => {}),
  readGoalWorkbook: vi.fn(async () => ({ markdown: '', lastCompactedAt: null })),
  liveWorkbookNoteChars: vi.fn(async () => 0),
}));
vi.mock('@/server/db/queries', () => ({ appendWorkbookNote, readGoalWorkbook, liveWorkbookNoteChars }));

const { enqueueCompactWorkbook } = vi.hoisted(() => ({ enqueueCompactWorkbook: vi.fn(async () => 'job1') }));
vi.mock('@/server/jobs/enqueue', () => ({ enqueueCompactWorkbook }));

const { isCompactionEnabled } = vi.hoisted(() => ({ isCompactionEnabled: vi.fn(() => true) }));
vi.mock('@/server/llm/registry', () => ({ isCompactionEnabled }));

import { appendNoteTool } from '@/server/agent/tools/workbook';
import { B_CAP_CHARS } from '@/server/workbook/caps';

beforeEach(() => {
  vi.clearAllMocks();
  readGoalWorkbook.mockResolvedValue({ markdown: '', lastCompactedAt: null });
  liveWorkbookNoteChars.mockResolvedValue(0);
  isCompactionEnabled.mockReturnValue(true);
});

describe('append_note', () => {
  it('refuses without an active goal', async () => {
    await expect(
      appendNoteTool.execute({ note: 'x' }, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow(/active goal/);
  });

  it('inserts the note for the active goal, stamped with the user id', async () => {
    await appendNoteTool.execute({ note: 'WCU 6kg 4x5' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(appendWorkbookNote).toHaveBeenCalledWith('g1', 'u1', 'WCU 6kg 4x5');
  });

  it('does NOT enqueue compaction when live notes are under the cap', async () => {
    liveWorkbookNoteChars.mockResolvedValue(B_CAP_CHARS - 1);
    await appendNoteTool.execute({ note: 'x' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(enqueueCompactWorkbook).not.toHaveBeenCalled();
  });

  it('enqueues compaction when live notes exceed the cap', async () => {
    liveWorkbookNoteChars.mockResolvedValue(B_CAP_CHARS + 1);
    await appendNoteTool.execute({ note: 'x' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(enqueueCompactWorkbook).toHaveBeenCalledWith({ userId: 'u1', goalId: 'g1' });
  });

  it('skips the enqueue when compaction is not configured', async () => {
    liveWorkbookNoteChars.mockResolvedValue(B_CAP_CHARS + 1);
    isCompactionEnabled.mockReturnValue(false);
    await appendNoteTool.execute({ note: 'x' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(enqueueCompactWorkbook).not.toHaveBeenCalled();
  });
});
