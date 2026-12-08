import { describe, it, expect, vi, beforeEach } from 'vitest';

// Vitest 4 hoists vi.mock factories above top-level const init, so the mock fns are
// created in a vi.hoisted block (the repo convention) and referenced by the factories.
const { readGoalWorkbook, readUserProfile, listLiveWorkbookNotes, foldWorkbook, assertLlmAllowed, runCompaction } =
  vi.hoisted(() => ({
    readGoalWorkbook: vi.fn(),
    readUserProfile: vi.fn(async () => ({ data: { notes: 'dossier' } })),
    listLiveWorkbookNotes: vi.fn(),
    foldWorkbook: vi.fn(async () => true),
    assertLlmAllowed: vi.fn(async () => false), // false = allowed (under budget)
    runCompaction: vi.fn(async () => '## Aktualny stan\nnowa treść'),
  }));

vi.mock('@/server/db/queries', () => ({ readGoalWorkbook, readUserProfile, listLiveWorkbookNotes, foldWorkbook }));
vi.mock('@/server/llm/budget', () => ({ assertLlmAllowed }));
vi.mock('@/server/agent/workbook/compaction', () => ({ runCompaction }));

import { runCompactWorkbook } from '@/server/jobs/handlers/compact-workbook';
import { A_CAP_CHARS } from '@/server/workbook/caps';

const W = new Date('2026-06-29T00:00:00Z');
const N1 = { id: 'n1', goalId: 'g1', createdAt: new Date('2026-06-30T10:00:00Z'), note: 'a' };
const N2 = { id: 'n2', goalId: 'g1', createdAt: new Date('2026-06-30T18:00:00Z'), note: 'b' };

beforeEach(() => {
  vi.clearAllMocks();
  readGoalWorkbook.mockResolvedValue({ markdown: 'stara', lastCompactedAt: W });
  listLiveWorkbookNotes.mockResolvedValue([N1, N2]);
  assertLlmAllowed.mockResolvedValue(false);
  foldWorkbook.mockResolvedValue(true);
});

const job = { id: 'j1', userId: 'u1', goalId: 'g1' };

it('folds live notes: cutoff = newest note, optimistic guard on old watermark', async () => {
  await runCompactWorkbook(job);
  expect(runCompaction).toHaveBeenCalledOnce();
  // fold gets the newest folded note's ID (its exact created_at becomes the watermark,
  // read server-side); expected watermark is the old one.
  expect(foldWorkbook).toHaveBeenCalledWith('g1', '## Aktualny stan\nnowa treść', N2.id, W);
});

it('no-ops when there are no live notes and A is within cap', async () => {
  listLiveWorkbookNotes.mockResolvedValue([]);
  readGoalWorkbook.mockResolvedValue({ markdown: 'x'.repeat(A_CAP_CHARS - 1), lastCompactedAt: W });
  await runCompactWorkbook(job);
  expect(runCompaction).not.toHaveBeenCalled();
  expect(foldWorkbook).not.toHaveBeenCalled();
});

it('still prunes when A exceeds the cap even with no live notes', async () => {
  listLiveWorkbookNotes.mockResolvedValue([]);
  readGoalWorkbook.mockResolvedValue({ markdown: 'x'.repeat(A_CAP_CHARS + 1), lastCompactedAt: W });
  await runCompactWorkbook(job);
  expect(runCompaction).toHaveBeenCalledOnce();
  // no notes folded → newestFoldedNoteId is null (fold leaves the watermark unchanged)
  expect(foldWorkbook).toHaveBeenCalledWith('g1', expect.any(String), null, W);
});

it('short-circuits (writes nothing) when over budget', async () => {
  assertLlmAllowed.mockResolvedValue(true); // true = blocked
  await runCompactWorkbook(job);
  expect(runCompaction).not.toHaveBeenCalled();
  expect(foldWorkbook).not.toHaveBeenCalled();
});

it('checks the no-op guard BEFORE the spend gate (no spurious spend-gate log)', async () => {
  // Over budget AND no-op-eligible (no notes, A within cap): must return at the no-op guard
  // without ever consulting the spend gate (spec §6.3 orders no-op first).
  assertLlmAllowed.mockResolvedValue(true); // blocked, but we should never reach it
  listLiveWorkbookNotes.mockResolvedValue([]);
  readGoalWorkbook.mockResolvedValue({ markdown: 'x'.repeat(A_CAP_CHARS - 1), lastCompactedAt: W });
  await runCompactWorkbook(job);
  expect(assertLlmAllowed).not.toHaveBeenCalled();
  expect(runCompaction).not.toHaveBeenCalled();
  expect(foldWorkbook).not.toHaveBeenCalled();
});

it('does not throw when a concurrent compaction won the optimistic guard', async () => {
  foldWorkbook.mockResolvedValue(false);
  await expect(runCompactWorkbook(job)).resolves.toBeUndefined();
});

it('throws when the job has no goalId (cannot compact a null goal)', async () => {
  await expect(runCompactWorkbook({ id: 'j1', userId: 'u1', goalId: null })).rejects.toThrow(
    'compact_workbook job missing goalId',
  );
  // throws before reaching the spend gate / any compaction work
  expect(assertLlmAllowed).not.toHaveBeenCalled();
  expect(runCompaction).not.toHaveBeenCalled();
  expect(foldWorkbook).not.toHaveBeenCalled();
});
