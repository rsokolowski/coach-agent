import { describe, it, expect, vi } from 'vitest';

// buildSystemInstruction only reads prompt files, but importing context.ts pulls the
// DB-backed query/store modules — stub them so the import needs no DATABASE_URL.
vi.mock('@/server/db/queries', () => ({
  getSelectedGoal: vi.fn(),
  listChartDefs: vi.fn(),
  listPlanWindow: vi.fn(),
  listLiveWorkbookNotes: vi.fn(),
  listOtherGoalsWithOutcome: vi.fn(),
  listRecentSessions: vi.fn(),
  listUnclosedDays: vi.fn(),
  readGoalProfile: vi.fn(),
  readGoalWorkbook: vi.fn(),
  readUserProfile: vi.fn(),
}));
vi.mock('@/server/kb/fs', () => ({ buildKbIndex: vi.fn(), getDataRoot: vi.fn() }));
vi.mock('@/server/photos/store', () => ({
  listRecentPhotos: vi.fn(),
  getOwnedPhotos: vi.fn(),
  listAnalysesForPhotos: vi.fn(),
}));
vi.mock('@/server/clips/store', () => ({
  listRecentClips: vi.fn(),
  getOwnedClips: vi.fn(),
  listAnalysesForClips: vi.fn(),
}));

import { buildSystemInstruction } from '@/server/agent/context';

describe('buildSystemInstruction (state-conditional onboarding section)', () => {
  it('steady state omits the onboarding playbook', async () => {
    const s = await buildSystemInstruction({ onboarding: false });
    expect(s).not.toContain('# Onboarding');
    expect(s).not.toContain('Hard clamp: at most ~2 clarifier forms');
    // The base document is intact.
    expect(s).toContain('# CRITICAL: Output language');
    expect(s).toContain('# How to use your memory');
  });

  it('onboarding mode appends the playbook after the base document', async () => {
    const s = await buildSystemInstruction({ onboarding: true });
    expect(s).toContain('# Onboarding');
    expect(s).toContain('Hard clamp: at most ~2 clarifier forms');
    // Appended, not prepended — internal "see Tone / principle 2" references point upward.
    expect(s.indexOf('# Onboarding')).toBeGreaterThan(s.indexOf('# How to use your memory'));
    // And the onboarding text extends (not replaces) the base.
    expect(s.startsWith(await buildSystemInstruction({ onboarding: false }))).toBe(true);
  });

  it('the "never re-ask" rule moved to the base document (applies in every state)', async () => {
    const steady = await buildSystemInstruction({ onboarding: false });
    expect(steady).toContain('Never re-ask what you already have');
  });
});
