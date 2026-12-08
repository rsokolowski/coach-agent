import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/db/queries', () => ({
  getSelectedGoal: vi.fn(),
  readUserProfile: vi.fn(),
  readGoalProfile: vi.fn(),
  readGoalWorkbook: vi.fn(),
  listLiveWorkbookNotes: vi.fn(),
  listPlanWindow: vi.fn(),
  listRecentSessions: vi.fn(),
  listChartDefs: vi.fn(),
  listUnclosedDays: vi.fn(),
  listOtherGoalsWithOutcome: vi.fn(),
}));
vi.mock('@/server/kb/fs', () => ({
  buildKbIndex: vi.fn(),
  getDataRoot: vi.fn(() => '/tmp/kb-test'),
}));
vi.mock('@/server/photos/store', () => ({
  listRecentPhotos: vi.fn(),
  getOwnedPhotos: vi.fn(),
  listAnalysesForPhotos: vi.fn(),
}));
vi.mock('@/server/photos/fs', () => ({
  readPhotoFile: vi.fn(),
}));
vi.mock('@/server/clips/store', () => ({
  listRecentClips: vi.fn(),
  getOwnedClips: vi.fn(),
  listAnalysesForClips: vi.fn(),
}));

import {
  getSelectedGoal,
  listChartDefs,
  listPlanWindow,
  listOtherGoalsWithOutcome,
  listLiveWorkbookNotes,
  listRecentSessions,
  listUnclosedDays,
  readGoalProfile,
  readGoalWorkbook,
  readUserProfile,
} from '@/server/db/queries';
import { buildKbIndex } from '@/server/kb/fs';
import { listRecentPhotos, getOwnedPhotos, listAnalysesForPhotos } from '@/server/photos/store';
import { readPhotoFile } from '@/server/photos/fs';
import { listRecentClips, getOwnedClips, listAnalysesForClips } from '@/server/clips/store';
import {
  buildInitialMessages,
  currentWeekBounds,
  forwardWeekDates,
  formatLocalTime,
  formatUnclosedDays,
  planWindowBounds,
  resolvePlannedDate,
} from '@/server/agent/context';
import type { LlmMessage } from '@/server/llm/provider';

// Neutral LlmMessage text accessors. User turns carry discrete text parts; an
// assistant history turn is modeled as { role:'assistant'; text } (the neutral union
// has no `parts` on the assistant variant), so read its single `text` field.
function msgText(m: LlmMessage): string {
  if (m.role === 'user') return m.parts[0]?.text ?? '';
  if (m.role === 'assistant') return m.text;
  return '';
}
function msgTexts(m: LlmMessage): string[] {
  if (m.role === 'user') return m.parts.map((p) => p.text);
  if (m.role === 'assistant') return [m.text];
  return [];
}

function resetAllMocks() {
  vi.mocked(getSelectedGoal).mockReset();
  vi.mocked(listChartDefs).mockReset();
  vi.mocked(listPlanWindow).mockReset();
  vi.mocked(listRecentSessions).mockReset();
  vi.mocked(listUnclosedDays).mockReset();
  vi.mocked(listOtherGoalsWithOutcome).mockReset();
  vi.mocked(readGoalProfile).mockReset();
  vi.mocked(readGoalWorkbook).mockReset();
  vi.mocked(listLiveWorkbookNotes).mockReset();
  vi.mocked(readUserProfile).mockReset();
  vi.mocked(buildKbIndex).mockReset();
  vi.mocked(listRecentPhotos).mockReset();
  vi.mocked(getOwnedPhotos).mockReset();
  vi.mocked(listAnalysesForPhotos).mockReset();
  vi.mocked(readPhotoFile).mockReset();
  vi.mocked(listRecentClips).mockReset();
  vi.mocked(getOwnedClips).mockReset();
  vi.mocked(listAnalysesForClips).mockReset();
}

function setEmptyDefaults() {
  vi.mocked(getSelectedGoal).mockResolvedValue(null);
  vi.mocked(readUserProfile).mockResolvedValue(null);
  vi.mocked(readGoalProfile).mockResolvedValue(null);
  vi.mocked(readGoalWorkbook).mockResolvedValue(null);
  vi.mocked(listLiveWorkbookNotes).mockResolvedValue([]);
  vi.mocked(listPlanWindow).mockResolvedValue([]);
  vi.mocked(listRecentSessions).mockResolvedValue([]);
  vi.mocked(listChartDefs).mockResolvedValue([]);
  vi.mocked(listUnclosedDays).mockResolvedValue([]);
  vi.mocked(listOtherGoalsWithOutcome).mockResolvedValue([]);
  vi.mocked(buildKbIndex).mockResolvedValue([]);
  vi.mocked(listRecentPhotos).mockResolvedValue([]);
  vi.mocked(getOwnedPhotos).mockResolvedValue([]);
  vi.mocked(listAnalysesForPhotos).mockResolvedValue([]);
  vi.mocked(readPhotoFile).mockResolvedValue(null);
  vi.mocked(listRecentClips).mockResolvedValue([]);
  vi.mocked(getOwnedClips).mockResolvedValue([]);
  vi.mocked(listAnalysesForClips).mockResolvedValue([]);
}

describe('formatLocalTime', () => {
  it('renders local Europe/Warsaw wall-clock with Polish weekday', () => {
    // 2026-05-26 12:23 UTC → 14:23 in Europe/Warsaw (DST = +02:00), Wtorek.
    const d = new Date('2026-05-26T12:23:00Z');
    expect(formatLocalTime(d)).toBe('2026-05-26 14:23 Wt');
  });

  it('handles winter (no DST) by shifting only +01:00', () => {
    // 2026-01-15 12:00 UTC → 13:00 in Europe/Warsaw (no DST), Czwartek.
    const d = new Date('2026-01-15T12:00:00Z');
    expect(formatLocalTime(d)).toBe('2026-01-15 13:00 Czw');
  });

  it('honors a custom timezone override', () => {
    const d = new Date('2026-05-26T12:23:00Z');
    expect(formatLocalTime(d, 'UTC')).toBe('2026-05-26 12:23 Wt');
  });
});

describe('forwardWeekDates', () => {
  it('enumerates today through today+6 (forward window), starting at the local date', () => {
    // 2026-05-21 12:00 Warsaw (Thursday) → window starts today, runs 7 days forward.
    const dates = forwardWeekDates(new Date('2026-05-21T10:00:00Z'));
    expect(dates).toEqual([
      '2026-05-21', '2026-05-22', '2026-05-23', '2026-05-24',
      '2026-05-25', '2026-05-26', '2026-05-27',
    ]);
  });

  it('uses the user-local date, crossing a DST-stable midnight boundary', () => {
    // 22:30 UTC on Sun 2026-06-14 is 00:30 Mon 2026-06-15 in Warsaw → window starts there.
    const dates = forwardWeekDates(new Date('2026-06-14T22:30:00Z'));
    expect(dates[0]).toBe('2026-06-15');
    expect(dates[6]).toBe('2026-06-21');
  });
});

describe('planWindowBounds', () => {
  // Regression: the [PLAN] window must always reach into NEXT week, so already-planned
  // forward days stay visible and the model doesn't rebuild a week it couldn't see.
  it('spans this-week Monday through today+13', () => {
    // Thursday 2026-05-21. Week Monday = 2026-05-18; today+13 = 2026-06-03.
    const w = planWindowBounds(new Date('2026-05-21T10:00:00Z'));
    expect(w.start).toBe('2026-05-18');
    expect(w.end).toBe('2026-06-03');
  });

  it('on a MONDAY reaches exactly next week\'s Sunday (tightest boundary)', () => {
    // Monday 2026-07-06 — the tightest case: next week is Mon 2026-07-13 … Sun 2026-07-19,
    // and 2026-07-19 == today+13 sits AT the inclusive upper bound. A +12 offset (or an
    // exclusive range) would silently drop next Sunday, so pin it here.
    const w = planWindowBounds(new Date('2026-07-06T10:00:00Z'));
    expect(w.start).toBe('2026-07-06');
    expect(w.end).toBe('2026-07-19');
  });

  it('on a SUNDAY still covers all of next week (the churn-bug case)', () => {
    // Sunday 2026-07-05 — the ISO week ENDS today (Mon 2026-06-29 … Sun 2026-07-05).
    const now = new Date('2026-07-05T10:00:00Z');
    const w = planWindowBounds(now);
    // Bare current-week bound would end today, hiding next week entirely.
    expect(currentWeekBounds(now).end).toBe('2026-07-05');
    // The plan window instead reaches 13 days out — through the whole next ISO week
    // (Mon 2026-07-06 … Sun 2026-07-12) and then some.
    expect(w.start).toBe('2026-06-29');
    expect(w.end).toBe('2026-07-18');
    expect(w.end >= '2026-07-12').toBe(true);
  });
});

describe('resolvePlannedDate', () => {
  // 2026-05-21 12:00 Warsaw (Thursday). Forward window 2026-05-21 … 2026-05-27.
  const now = new Date('2026-05-21T10:00:00Z');

  it('passes a literal date through and resolves weekday + relative specs forward', () => {
    expect(resolvePlannedDate('2026-12-01', now)).toBe('2026-12-01');
    // pon (Monday) has already passed this calendar week — resolves to NEXT Monday.
    expect(resolvePlannedDate('pon', now)).toBe('2026-05-25');
    // Niedziela (Sunday) is later this week → its next occurrence.
    expect(resolvePlannedDate('Niedziela', now)).toBe('2026-05-24');
    // The weekday matching today resolves to today.
    expect(resolvePlannedDate('czw', now)).toBe('2026-05-21');
    expect(resolvePlannedDate('dziś', now)).toBe('2026-05-21');
    expect(resolvePlannedDate('jutro', now)).toBe('2026-05-22');
    expect(resolvePlannedDate('+2', now)).toBe('2026-05-23');
    expect(resolvePlannedDate('garbage', now)).toBeNull();
  });
});

describe('formatUnclosedDays', () => {
  const item = (date: string, ord: number, over?: Record<string, unknown>) => ({
    id: `id-${date}-${ord}`,
    plannedDate: date,
    type: 'work',
    status: 'planned',
    planned: { title: `Trening ${date}` },
    actual: null,
    ...over,
  });

  it('returns (brak) when empty', () => {
    expect(formatUnclosedDays([])).toEqual(['(brak)']);
  });

  it('details each day with id, type, title, status', () => {
    const lines = formatUnclosedDays([item('2026-06-10', 0)]);
    expect(lines.join('\n')).toContain('[2026-06-10 Śr]');
    expect(lines.join('\n')).toContain('id-2026-06-10-0');
    expect(lines.join('\n')).toContain('"Trening 2026-06-10"');
    expect(lines.join('\n')).toContain('brak logu');
  });

  it('labels a done item with a complete actual as "zalogowane"', () => {
    const out = formatUnclosedDays([
      item('2026-06-10', 0, { status: 'done', actual: { reps: 5 } }),
    ]).join('\n');
    expect(out).toContain('zalogowane');
    expect(out).not.toContain('częściowy log');
  });

  it('labels a non-done item with a draft actual as "częściowy log"', () => {
    const out = formatUnclosedDays([
      item('2026-06-10', 0, { status: 'planned', actual: { reps: 3 } }),
    ]).join('\n');
    expect(out).toContain('częściowy log');
    expect(out).not.toContain('zalogowane');
  });

  it('does not collapse at exactly 5 distinct dates', () => {
    const dates = ['2026-06-01','2026-06-02','2026-06-03','2026-06-04','2026-06-05'];
    const out = formatUnclosedDays(dates.map((d) => item(d, 0))).join('\n');
    expect(out).not.toContain('wcześniejszych niezamkniętych dni');
    for (const d of dates) expect(out).toContain(`[${d}`);
  });

  it('collapses days older than the most recent 5', () => {
    const items = ['2026-06-01','2026-06-02','2026-06-03','2026-06-04','2026-06-05','2026-06-06','2026-06-07']
      .map((d) => item(d, 0));
    const out = formatUnclosedDays(items).join('\n');
    expect(out).toContain('+ 2 wcześniejszych niezamkniętych dni (2026-06-01 → 2026-06-02)');
    expect(out).toContain('[2026-06-07');
    expect(out).not.toContain('[2026-06-01');
  });
});

describe('buildInitialMessages preamble', () => {
  beforeEach(() => {
    vi.mocked(getSelectedGoal).mockReset();
    vi.mocked(listChartDefs).mockReset();
    vi.mocked(listPlanWindow).mockReset();
    vi.mocked(listRecentSessions).mockReset();
    vi.mocked(listUnclosedDays).mockReset();
    vi.mocked(listUnclosedDays).mockResolvedValue([]);
    vi.mocked(listOtherGoalsWithOutcome).mockReset();
    vi.mocked(listOtherGoalsWithOutcome).mockResolvedValue([]);
    vi.mocked(readGoalProfile).mockReset();
    vi.mocked(readGoalWorkbook).mockReset();
    vi.mocked(listLiveWorkbookNotes).mockReset();
    vi.mocked(listLiveWorkbookNotes).mockResolvedValue([]);
    vi.mocked(readUserProfile).mockReset();
    vi.mocked(buildKbIndex).mockReset();
    vi.mocked(listRecentPhotos).mockResolvedValue([]);
    vi.mocked(listAnalysesForPhotos).mockReset();
    vi.mocked(listAnalysesForPhotos).mockResolvedValue([]);
    vi.mocked(readPhotoFile).mockResolvedValue(null);
    vi.mocked(listRecentClips).mockReset();
    vi.mocked(listRecentClips).mockResolvedValue([]);
    vi.mocked(getOwnedClips).mockReset();
    vi.mocked(getOwnedClips).mockResolvedValue([]);
    vi.mocked(listAnalysesForClips).mockReset();
    vi.mocked(listAnalysesForClips).mockResolvedValue([]);
  });

  it('includes USER_PROFILE and a placeholder when not set', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce(null);
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-05-21T10:00:00Z'),
    });

    const preamble = msgText(contents[0]!);
    expect(preamble).toContain('[USER_PROFILE]');
    expect(preamble).toContain('(brak — użytkownik nie podał jeszcze danych)');
    expect(preamble).toContain('[KB_INDEX]');
  });

  it('renders [TEN TYDZIEŃ] as a forward window from today, Polish weekdays, today first', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce(null);
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'Cześć',
      recentMessages: [],
      // 2026-05-21 12:00 Warsaw (Thursday) → forward window 2026-05-21 … 2026-05-27.
      now: new Date('2026-05-21T10:00:00Z'),
    });

    const preamble = msgText(contents[0]!);
    const lines = preamble.split('\n');
    const headerIdx = lines.findIndex((l) => l === '[TEN TYDZIEŃ]');
    expect(headerIdx).toBeGreaterThan(-1);
    // The 7 rows follow the header: today (marked) then the next 6 days, weekday then date.
    const week = lines.slice(headerIdx + 1, headerIdx + 8);
    expect(week).toEqual([
      '- Czw 2026-05-21 ← dziś', // today leads the list and gets the marker
      '- Pt 2026-05-22',
      '- Sob 2026-05-23',
      '- Nd 2026-05-24',
      '- Pon 2026-05-25',
      '- Wt 2026-05-26',
      '- Śr 2026-05-27',
    ]);
  });

  it('renders USER_PROFILE with last-updated date, basics line, and verbatim notes markdown', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce(null);
    vi.mocked(readUserProfile).mockResolvedValueOnce({
      userId: 'u1',
      data: {
        basics: { age: 39, sex: 'male', weight_kg: 82, height_cm: 180 },
        notes: '## Kontekst treningowy\n- Kolarstwo szosowe (200 km w weekend)',
      },
      updatedAt: new Date('2026-06-11T12:00:00Z'),
    });
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-06-15T10:00:00Z'),
    });

    const preamble = msgText(contents[0]!);
    expect(preamble).toContain('[USER_PROFILE] (zaktualizowano: 2026-06-11)');
    expect(preamble).toContain('basics: {"age":39,"sex":"male","weight_kg":82,"height_cm":180}');
    // notes rendered as markdown verbatim, not an escaped-JSON blob
    expect(preamble).toContain('## Kontekst treningowy');
    expect(preamble).toContain('- Kolarstwo szosowe (200 km w weekend)');
    expect(preamble).not.toContain('"notes"');
  });

  it('includes the active goal sections when one exists', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce({
      id: 'g1',
      userId: 'u1',
      name: 'OAC w 9 mies',
      status: 'active',
      startedAt: new Date('2026-05-20T10:00:00Z'),
      targetDate: '2027-02-20',
      completedAt: null,
      lastActivityAt: new Date('2026-05-20T10:00:00Z'),
    });
    vi.mocked(readUserProfile).mockResolvedValueOnce({
      userId: 'u1',
      data: { basics: { age: 32, sex: 'male', weight_kg: 75, height_cm: 178 }, notes: 'Notes...' },
      updatedAt: new Date(),
    });
    vi.mocked(readGoalProfile).mockResolvedValueOnce({
      goalId: 'g1',
      data: { statement: 'OAC', target: { metric: 'one_arm_pullup_reps', value: 1 } },
      updatedAt: new Date(),
    });
    vi.mocked(readGoalWorkbook).mockResolvedValueOnce({
      goalId: 'g1',
      markdown: '## Aktualny stan\nbaseline 12 podciągnięć',
      lastCompactedAt: null,
      updatedAt: new Date(),
    });
    vi.mocked(listPlanWindow).mockResolvedValueOnce([]);
    vi.mocked(listRecentSessions).mockResolvedValueOnce([]);
    vi.mocked(listChartDefs).mockResolvedValueOnce([]);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([
      { relPath: 'calisthenics/oac.md', description: 'Progresje OAC', lastModified: new Date('2026-05-19T08:00:00Z') },
    ]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      activeGoalId: 'g1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-05-21T10:00:00Z'),
    });

    const preamble = msgText(contents[0]!);
    expect(preamble).toContain('[ACTIVE_GOAL_PROFILE]');
    expect(preamble).toContain('OAC w 9 mies');
    expect(preamble).toContain('[GOAL_WORKBOOK]');
    expect(preamble).toContain('baseline 12 podciągnięć');
    expect(preamble).toContain('[KB_INDEX]');
    expect(preamble).toContain('calisthenics/oac.md');
    expect(preamble).toContain('Progresje OAC');
  });

  it('renders [GOAL_WORKBOOK] as A plus dated live notes', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce({
      id: 'g1',
      userId: 'u1',
      name: 'OAC w 9 mies',
      status: 'active',
      startedAt: new Date('2026-05-20T10:00:00Z'),
      targetDate: '2027-02-20',
      completedAt: null,
      lastActivityAt: new Date('2026-05-20T10:00:00Z'),
    });
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalWorkbook).mockResolvedValueOnce({
      goalId: 'g1',
      markdown: '## Aktualny stan\nbaza',
      lastCompactedAt: new Date('2026-06-29T00:00:00Z'),
      updatedAt: new Date(),
    });
    vi.mocked(listLiveWorkbookNotes).mockResolvedValueOnce([
      { id: 'n1', goalId: 'g1', userId: 'u1', createdAt: new Date('2026-06-30T12:00:00Z'), note: 'WCU 6kg 4x5' },
    ]);
    vi.mocked(listPlanWindow).mockResolvedValueOnce([]);
    vi.mocked(listRecentSessions).mockResolvedValueOnce([]);
    vi.mocked(listChartDefs).mockResolvedValueOnce([]);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      activeGoalId: 'g1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-06-30T13:00:00Z'),
    });
    const text = msgText(contents[0]!);
    expect(text).toContain('[GOAL_WORKBOOK]');
    expect(text).toContain('## Aktualny stan');
    expect(text).toContain('## Dziennik (nowe notatki od ostatniej kompaktacji)');
    expect(text).toContain('WCU 6kg 4x5');
    // the note carries a local-time prefix (2026-06-30 is a Tuesday → Wt)
    expect(text).toMatch(/\[2026-06-30 \d{2}:\d{2} Wt\]/);
  });

  it('omits the Dziennik block when there are no live notes', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce({
      id: 'g1',
      userId: 'u1',
      name: 'OAC w 9 mies',
      status: 'active',
      startedAt: new Date('2026-05-20T10:00:00Z'),
      targetDate: '2027-02-20',
      completedAt: null,
      lastActivityAt: new Date('2026-05-20T10:00:00Z'),
    });
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalWorkbook).mockResolvedValueOnce({
      goalId: 'g1',
      markdown: '## Aktualny stan\nbaza',
      lastCompactedAt: new Date('2026-06-29T00:00:00Z'),
      updatedAt: new Date(),
    });
    vi.mocked(listLiveWorkbookNotes).mockResolvedValueOnce([]);
    vi.mocked(listPlanWindow).mockResolvedValueOnce([]);
    vi.mocked(listRecentSessions).mockResolvedValueOnce([]);
    vi.mocked(listChartDefs).mockResolvedValueOnce([]);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      activeGoalId: 'g1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-06-30T13:00:00Z'),
    });
    const text = msgText(contents[0]!);
    expect(text).toContain('[GOAL_WORKBOOK]');
    expect(text).not.toContain('## Dziennik');
  });

  // F8: completion is orthogonal to status — a completed goal can stay active. The active
  // block must surface the completion date so the coach doesn't forget it already achieved
  // the goal it's still coaching (it would otherwise only appear in [OTHER_GOALS]).
  it('surfaces completedAt in [ACTIVE_GOAL] for a completed-but-active goal', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce({
      id: 'g1',
      userId: 'u1',
      name: 'OAC w 9 mies',
      status: 'active',
      startedAt: new Date('2026-05-20T10:00:00Z'),
      targetDate: '2027-02-20',
      // 2026-06-12 18:00 UTC → 2026-06-12 in Warsaw.
      completedAt: new Date('2026-06-12T18:00:00Z'),
      lastActivityAt: new Date('2026-06-12T18:00:00Z'),
    });
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalWorkbook).mockResolvedValueOnce(null);
    vi.mocked(listPlanWindow).mockResolvedValueOnce([]);
    vi.mocked(listRecentSessions).mockResolvedValueOnce([]);
    vi.mocked(listChartDefs).mockResolvedValueOnce([]);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      activeGoalId: 'g1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-06-13T10:00:00Z'),
    });

    const preamble = msgText(contents[0]!);
    const block = preamble.split('\n\n').find((b) => b.startsWith('[ACTIVE_GOAL]'));
    expect(block).toBeDefined();
    expect(block).toContain('status: active');
    expect(block).toContain('ukończony: 2026-06-12');
  });

  it('omits the completed line in [ACTIVE_GOAL] for a not-yet-completed goal', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce({
      id: 'g1',
      userId: 'u1',
      name: 'OAC w 9 mies',
      status: 'active',
      startedAt: new Date('2026-05-20T10:00:00Z'),
      targetDate: '2027-02-20',
      completedAt: null,
      lastActivityAt: new Date('2026-05-20T10:00:00Z'),
    });
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalWorkbook).mockResolvedValueOnce(null);
    vi.mocked(listPlanWindow).mockResolvedValueOnce([]);
    vi.mocked(listRecentSessions).mockResolvedValueOnce([]);
    vi.mocked(listChartDefs).mockResolvedValueOnce([]);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      activeGoalId: 'g1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-05-21T10:00:00Z'),
    });

    const preamble = msgText(contents[0]!);
    const block = preamble.split('\n\n').find((b) => b.startsWith('[ACTIVE_GOAL]'));
    expect(block).toBeDefined();
    expect(block).not.toContain('ukończony:');
  });

  it('surfaces the plan-item id in [PLAN] and the session id in [RECENT_SESSIONS]', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce({
      id: 'g1',
      userId: 'u1',
      name: 'OAC w 9 mies',
      status: 'active',
      startedAt: new Date('2026-05-20T10:00:00Z'),
      targetDate: '2027-02-20',
      completedAt: null,
      lastActivityAt: new Date('2026-05-20T10:00:00Z'),
    });
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalProfile).mockResolvedValueOnce(null);
    vi.mocked(readGoalWorkbook).mockResolvedValueOnce(null);
    vi.mocked(listPlanWindow).mockResolvedValueOnce([
      {
        id: 'plan-uuid-1',
        plannedDate: '2026-05-21',
        type: 'work',
        status: 'planned',
        planned: { title: 'Pull A' },
      } as never,
    ]);
    vi.mocked(listRecentSessions).mockResolvedValueOnce([
      {
        id: 'session-uuid-1',
        plannedDate: '2026-05-20',
        completedAt: new Date('2026-05-20T18:00:00Z'),
        planned: { title: 'Push A' },
      } as never,
    ]);
    vi.mocked(listChartDefs).mockResolvedValueOnce([]);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      activeGoalId: 'g1',
      userMessage: 'hej',
      recentMessages: [],
      now: new Date('2026-05-21T10:00:00Z'),
    });
    const preamble = msgText(contents[0]!);
    // The model addresses days by date but the day-scoped tools want the id — surface
    // it so it can pass the right identifier. Pin the id to its OWN section line (id
    // LEADS the line, alongside the row's date) so a regression that drops the id, or
    // surfaces it in the wrong block, fails.
    // Scope the search to the [PLAN] block — [TEN TYDZIEŃ] now also carries a
    // 2026-05-21 line (the today marker), so match the plan-item line by its id instead.
    const planLine = preamble.split('\n').find((l) => l.includes('plan-uuid-1'));
    expect(planLine).toMatch(/^- plan-uuid-1 2026-05-21\b/);
    const sessionLine = preamble.split('\n').find((l) => l.includes('(2026-05-20)'));
    expect(sessionLine).toMatch(/^- session-uuid-1 .*\(2026-05-20\)/);
  });

  it('preamble is the FIRST message and current user message is LAST', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValueOnce(null);
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'najnowsza',
      recentMessages: [
        { role: 'user', content: 'starsza', createdAt: new Date('2026-05-20T09:00:00Z') },
        { role: 'assistant', content: 'odpowiedź', createdAt: new Date('2026-05-20T09:01:00Z') },
      ],
      now: new Date('2026-05-21T10:00:00Z'),
    });

    expect(contents.length).toBe(4); // preamble + 2 historical + current user
    expect(msgText(contents[0]!)).toContain('[USER_PROFILE]');
    expect(msgText(contents[contents.length - 1]!)).toContain('najnowsza');
  });
});

describe('[UNCLOSED_DAYS] block', () => {
  beforeEach(() => {
    resetAllMocks();
    setEmptyDefaults();
  });

  it('renders unclosed days and calls the query with the local date', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValue({
      id: 'g1',
      userId: 'u1',
      name: 'OAC w 9 mies',
      status: 'active',
      startedAt: new Date('2026-05-20T10:00:00Z'),
      targetDate: '2027-02-20',
      completedAt: null,
      lastActivityAt: new Date('2026-05-20T10:00:00Z'),
    });
    vi.mocked(listUnclosedDays).mockResolvedValue([
      { id: 'id-1', plannedDate: '2026-06-10', type: 'work',
        status: 'planned', planned: { title: 'Pull A' }, actual: null } as never,
    ]);

    const contents = await buildInitialMessages({
      userId: 'u1', activeGoalId: 'g1', userMessage: 'hej', recentMessages: [],
      // 22:30 UTC is 00:30 next-day in Europe/Warsaw summer time, so the user-local
      // date is 2026-06-14. Proves the query gets the *local* date, not the UTC one.
      now: new Date('2026-06-13T22:30:00Z'),
    });
    const preamble = msgText(contents[0]!);
    expect(preamble).toContain('[UNCLOSED_DAYS]');
    expect(preamble).toContain('id-1');
    expect(vi.mocked(listUnclosedDays)).toHaveBeenCalledWith('g1', '2026-06-14');
  });

  it('omits [UNCLOSED_DAYS] in job contexts (close_day)', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValue({
      id: 'g1',
      userId: 'u1',
      name: 'OAC w 9 mies',
      status: 'active',
      startedAt: new Date('2026-05-20T10:00:00Z'),
      targetDate: '2027-02-20',
      completedAt: null,
      lastActivityAt: new Date('2026-05-20T10:00:00Z'),
    });
    vi.mocked(listUnclosedDays).mockResolvedValue([
      { id: 'id-1', plannedDate: '2026-06-10', type: 'work',
        status: 'planned', planned: { title: 'Pull A' }, actual: null } as never,
    ]);

    const contents = await buildInitialMessages({
      userId: 'u1', activeGoalId: 'g1', userMessage: 'zamykasz dzień 2026-06-14',
      recentMessages: [], invocationContext: 'close_day',
      now: new Date('2026-06-13T22:30:00Z'),
    });
    const preamble = msgText(contents[0]!);
    expect(preamble).not.toContain('[UNCLOSED_DAYS]');
    // The query is skipped entirely off-chat — no pointless DB hit.
    expect(vi.mocked(listUnclosedDays)).not.toHaveBeenCalled();
  });
});

describe('[OTHER_GOALS] block', () => {
  beforeEach(() => {
    resetAllMocks();
    setEmptyDefaults();
  });

  it('lists non-active goals after USER_PROFILE even with no active goal, with outcome/statement fallback and dates', async () => {
    // No active goal (onboarding / between goals) — the block must still render.
    vi.mocked(getSelectedGoal).mockResolvedValue(null);
    vi.mocked(listOtherGoalsWithOutcome).mockResolvedValue([
      {
        id: 'goal-maraton-id',
        name: 'Maraton w 5h',
        status: 'completed',
        completedAt: new Date('2026-04-01T18:00:00Z'),
        lastActivityAt: new Date('2026-03-30T10:00:00Z'),
        outcome: 'Ukończony maraton w 4h52m.',
        statement: 'Przebiec maraton poniżej 5 godzin',
      },
      {
        id: 'goal-szpagat-id',
        name: 'Szpagat poprzeczny',
        status: 'paused',
        completedAt: null,
        lastActivityAt: new Date('2026-05-12T09:00:00Z'),
        // outcome absent → must fall back to statement
        outcome: null,
        statement: 'Pełny szpagat poprzeczny do końca roku',
      },
    ] as never);

    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-06-15T10:00:00Z'),
    });
    const preamble = msgText(contents[0]!);
    const lines = preamble.split('\n');

    // Block present and positioned after [USER_PROFILE], before [KB_INDEX].
    const otherIdx = lines.findIndex((l) => l === '[OTHER_GOALS]');
    const profileIdx = lines.findIndex((l) => l.startsWith('[USER_PROFILE]'));
    const kbIdx = lines.findIndex((l) => l === '[KB_INDEX]');
    expect(otherIdx).toBeGreaterThan(profileIdx);
    expect(otherIdx).toBeLessThan(kbIdx);

    expect(preamble).toContain('Maraton w 5h');
    expect(preamble).toContain('Szpagat poprzeczny');
    // Each row exposes a stable `[id]` prefix so read_past_goal always has an
    // unambiguous identifier available (F1 belt-and-suspenders).
    // Completed goal → "ukończony <date>"; outcome wins over statement.
    expect(preamble).toContain('- [goal-maraton-id] Maraton w 5h — Ukończony maraton w 4h52m. — ukończony 2026-04-01');
    // Paused goal with no outcome → falls back to statement, "ostatnio aktywny <date>".
    expect(preamble).toContain('- [goal-szpagat-id] Szpagat poprzeczny — Pełny szpagat poprzeczny do końca roku — ostatnio aktywny 2026-05-12');
  });

  it('omits [OTHER_GOALS] entirely when the user has no other goals', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValue(null);
    vi.mocked(listOtherGoalsWithOutcome).mockResolvedValue([]);

    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-06-15T10:00:00Z'),
    });
    const preamble = msgText(contents[0]!);
    expect(preamble).not.toContain('[OTHER_GOALS]');
  });
});

describe('photo handling', () => {
  beforeEach(() => {
    resetAllMocks();
    setEmptyDefaults();
  });

  const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

  it('injects the stored description as text for the current message photo', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', kind: 'form', description: 'Zwis na drążku, łokcie zgięte.' } as never,
    ]);
    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'sprawdź',
      recentMessages: [],
      photos: [{ id: PID, mime: 'image/jpeg' }],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const last = contents[contents.length - 1]!;
    const texts = msgTexts(last);
    expect(texts.some((t) => t.includes('opis na podstawie fotografii'))).toBe(true);
    expect(texts.some((t) => t.includes('Zwis na drążku'))).toBe(true);
    // Neutral parts are text-only by construction — never bytes/inlineData.
    expect(last.role === 'user' && last.parts.every((p) => p.type === 'text')).toBe(true);
  });

  it('falls back to a placeholder when a photo has no description yet', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', kind: null, description: null } as never,
    ]);
    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'sprawdź',
      recentMessages: [],
      photos: [{ id: PID, mime: 'image/jpeg' }],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const last = contents[contents.length - 1]!;
    const texts = msgTexts(last);
    expect(texts.some((t) => t.includes('opis chwilowo niedostępny'))).toBe(true);
  });

  it('injects the description as text on a historical user message and never sends bytes', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', kind: 'progress', description: 'Sylwetka z boku.' } as never,
    ]);
    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'teraz',
      recentMessages: [
        { role: 'user', content: 'stara wiadomość', createdAt: new Date('2026-06-10T10:00:00Z'), photos: [{ id: PID, mime: 'image/jpeg' }] },
      ],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    // Neutral parts are text-only by construction — no message can carry bytes.
    const allText = contents.flatMap((c) => msgTexts(c)).join('\n');
    expect(allText).toContain('Sylwetka z boku.');
  });

  it('renders [PHOTOS_INDEX] in the preamble from listRecentPhotos', async () => {
    vi.mocked(listRecentPhotos).mockResolvedValueOnce([
      {
        id: PID,
        createdAt: new Date('2026-06-01T08:00:00Z'),
        kind: 'equipment',
        agentNote: 'Drążek i TRX w salonie',
        caption: null,
      } as never,
    ]);
    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'hej',
      recentMessages: [],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const preamble = msgText(contents[0]!);
    expect(preamble).toContain('[PHOTOS_INDEX]');
    expect(preamble).toContain(`- ${PID} 2026-06-01 [equipment] Drążek i TRX w salonie`);
  });

  it('renders (brak) when the user has no photos', async () => {
    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'hej',
      recentMessages: [],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const preamble = msgText(contents[0]!);
    expect(preamble).toMatch(/\[PHOTOS_INDEX\]\n\(brak\)/);
  });

  it('resurfaces up to 2 newest analyses under a photo in PHOTOS_INDEX', async () => {
    vi.mocked(listRecentPhotos).mockResolvedValue([
      { id: PID, createdAt: new Date('2026-06-20T10:00:00Z'), kind: 'form', agentNote: 'przysiad', caption: null } as never,
    ]);
    vi.mocked(listAnalysesForPhotos).mockResolvedValue([
      { photoId: PID, question: 'głębokość?', answer: 'Głęboki.', createdAt: new Date('2026-06-21T10:00:00Z') },
      { photoId: PID, question: 'kolana?', answer: 'Kolana do środka.', createdAt: new Date('2026-06-20T12:00:00Z') },
      { photoId: PID, question: 'plecy?', answer: 'Proste.', createdAt: new Date('2026-06-19T12:00:00Z') },
    ]);
    const messages = await buildInitialMessages({
      userId: 'u1', userMessage: 'cześć', recentMessages: [], now: new Date('2026-06-22T10:00:00Z'),
    } as never);
    // Brief's `messages[0]!.parts` doesn't typecheck against this repo's LlmMessage union
    // (the assistant variant has no `parts`); use the file's idiomatic msgText accessor.
    const preamble = msgText(messages[0]!);
    expect(preamble).toContain('analiza 2026-06-21: Głęboki.');
    expect(preamble).toContain('analiza 2026-06-20: Kolana do środka.');
    expect(preamble).not.toContain('Proste.'); // 3rd dropped by the 2-per-photo cap
  });
});

describe('clip handling', () => {
  beforeEach(() => {
    resetAllMocks();
    setEmptyDefaults();
  });

  it('renders [CLIPS_INDEX] from listRecentClips with resurfaced analyses (2-per cap)', async () => {
    vi.mocked(listRecentClips).mockResolvedValueOnce([
      { id: 'cl1', createdAt: new Date('2026-06-20T08:00:00Z'), exercise: 'pompki w staniu', angle: 'side' } as never,
    ]);
    vi.mocked(listAnalysesForClips).mockResolvedValueOnce([
      { clipId: 'cl1', question: 'lewy łokieć', analysis: 'Łokieć ucieka na bok.', createdAt: new Date('2026-06-20T09:00:00Z') },
      { clipId: 'cl1', question: 'biodra', analysis: 'Za płaska pozycja.', createdAt: new Date('2026-06-20T08:30:00Z') },
      { clipId: 'cl1', question: 'stopy', analysis: 'trzecia analiza', createdAt: new Date('2026-06-20T08:10:00Z') },
    ] as never);
    const contents = await buildInitialMessages({ userId: 'u1', userMessage: 'hej', recentMessages: [], now: new Date('2026-06-21T10:00:00Z') });
    const preamble = msgText(contents[0]!);
    expect(preamble).toContain('[CLIPS_INDEX]');
    expect(preamble).toContain('- cl1 2026-06-20 pompki w staniu [side]');
    expect(preamble).toContain('analiza 2026-06-20: Łokieć ucieka na bok.');
    expect(preamble).not.toContain('trzecia analiza'); // 2-per-clip cap
  });

  it('renders (brak) when the user has no clips', async () => {
    const contents = await buildInitialMessages({
      userId: 'u1', userMessage: 'hej', recentMessages: [], now: new Date('2026-06-11T10:00:00Z'),
    });
    const preamble = msgText(contents[0]!);
    expect(preamble).toMatch(/\[CLIPS_INDEX\]\n\(brak\)/);
  });

  it('drops older clip-analysis lines once the char budget is spent', async () => {
    // Many clips each with a long analysis — the budget (1500 chars) must cut the tail.
    const clipRows = Array.from({ length: 30 }, (_, i) => ({
      id: `cl${i}`, createdAt: new Date('2026-06-20T08:00:00Z'), exercise: 'pompki', angle: 'side',
    }));
    vi.mocked(listRecentClips).mockResolvedValueOnce(clipRows as never);
    vi.mocked(listAnalysesForClips).mockResolvedValueOnce(
      clipRows.map((c) => ({
        clipId: c.id, question: 'fokus', analysis: 'A'.repeat(120), createdAt: new Date('2026-06-20T09:00:00Z'),
      })) as never,
    );
    const contents = await buildInitialMessages({ userId: 'u1', userMessage: 'hej', recentMessages: [], now: new Date('2026-06-21T10:00:00Z') });
    const preamble = msgText(contents[0]!);
    const analysisLines = preamble.split('\n').filter((l) => l.includes('· analiza'));
    // 1500 / ~ (line length > 120) → well under 30. Proves the budget caps the lines.
    expect(analysisLines.length).toBeLessThan(30);
    expect(analysisLines.length).toBeGreaterThan(0);
  });

  it('injects the current-clip overview marker (no bytes)', async () => {
    vi.mocked(getOwnedClips).mockResolvedValueOnce([
      { id: 'cl1', exercise: 'pompki', angle: 'side', angleNote: 'profil', motion: 'dynamic', segmentStart: 0, segmentEnd: 20, observations: ['łokcie'], durationSec: 22 } as never,
    ]);
    const contents = await buildInitialMessages({ userId: 'u1', userMessage: 'oceń', recentMessages: [], clip: { id: 'cl1', mime: 'video/mp4' }, now: new Date('2026-06-21T10:00:00Z') });
    // The clip marker is appended AFTER the user message text (parts[1]); msgText only
    // reads parts[0], so join every part (mirrors the photo tests' msgTexts usage).
    const full = contents.flatMap((c) => msgTexts(c)).join('\n');
    expect(full).toContain('[Nagranie od użytkownika — id cl1');
    expect(full).toContain('analyze_clip');
    // No video/inlineData part ever reaches the trainer.
    for (const m of contents) {
      if (m.role === 'user') for (const p of m.parts) {
        expect(p).not.toHaveProperty('fileData');
        expect(p).not.toHaveProperty('inlineData');
        expect(p.type).toBe('text');
      }
    }
  });

  it('degrades the current-clip marker when the overview did not land', async () => {
    // getOwnedClips returns no overview fields (watch failed) → degraded marker, no bytes.
    vi.mocked(getOwnedClips).mockResolvedValueOnce([
      { id: 'cl1', exercise: null, angle: null, angleNote: null, motion: null, segmentStart: null, segmentEnd: null, observations: null, durationSec: null } as never,
    ]);
    const contents = await buildInitialMessages({ userId: 'u1', userMessage: 'oceń', recentMessages: [], clip: { id: 'cl1', mime: 'video/mp4' }, now: new Date('2026-06-21T10:00:00Z') });
    const full = contents.map((c) => msgTexts(c).join('\n')).join('\n');
    expect(full).toContain('nie udało się obejrzeć nagrania');
    for (const m of contents) {
      if (m.role === 'user') for (const p of m.parts) expect(p.type).toBe('text');
    }
  });

  it('injects the analiza-techniki marker for an in-window historical clip with a deep analysis', async () => {
    // A historical clip referenced by a past message, with the latest clip_analysis resurfaced
    // beneath the history turn as the deep marker.
    vi.mocked(getOwnedClips).mockResolvedValueOnce([
      { id: 'cl1', exercise: 'pompki', angle: 'side' } as never,
    ]);
    vi.mocked(listAnalysesForClips).mockResolvedValue([
      { clipId: 'cl1', question: 'łokcie', analysis: 'Łokcie zbyt szeroko.', createdAt: new Date('2026-06-20T09:00:00Z') },
    ] as never);
    const contents = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'teraz',
      recentMessages: [
        { role: 'user', content: 'stara wiadomość', createdAt: new Date('2026-06-20T08:00:00Z'), clip: { id: 'cl1', mime: 'video/mp4' } },
      ],
      now: new Date('2026-06-21T10:00:00Z'),
    });
    const allText = contents.flatMap((c) => msgTexts(c)).join('\n');
    expect(allText).toContain('[Nagranie od użytkownika — id cl1 — analiza techniki:');
    expect(allText).toContain('Łokcie zbyt szeroko.');
    for (const m of contents) {
      if (m.role === 'user') for (const p of m.parts) expect(p.type).toBe('text');
    }
  });
});

describe('buildInitialMessages (neutral LlmMessage[])', () => {
  beforeEach(() => {
    resetAllMocks();
    setEmptyDefaults();
  });

  const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

  it('emits the preamble as the FIRST user message', async () => {
    const messages = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-05-21T10:00:00Z'),
    });
    expect(messages[0]!.role).toBe('user');
    const preamble = msgText(messages[0]!);
    expect(preamble).toContain('[USER_PROFILE]');
    expect(preamble).toContain('[KB_INDEX]');
  });

  it('puts the [Teraz: ...] line then the user message as the LAST user message', async () => {
    const now = new Date('2026-05-26T12:23:00Z');
    const messages = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'Cześć, jak się masz?',
      recentMessages: [],
      now,
    });
    const last = messages[messages.length - 1]!;
    expect(last.role).toBe('user');
    const text = msgText(last);
    expect(text.startsWith('[Teraz: 2026-05-26 14:23 Wt Europe/Warsaw]\n\n')).toBe(true);
    expect(text).toContain('Cześć, jak się masz?');
  });

  it('maps a history assistant turn to role assistant with the [date weekday HH:MM] prefix', async () => {
    const now = new Date('2026-05-21T12:00:00Z');     // 14:00 Czw
    const past = new Date('2026-05-19T16:00:00Z');    // 18:00 Wt
    const earlier = new Date('2026-05-15T07:00:00Z'); // 09:00 Pt
    const messages = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'jak tam plan?',
      recentMessages: [
        { role: 'user', content: 'cześć', createdAt: earlier },
        { role: 'assistant', content: 'witaj', createdAt: past },
      ],
      now,
    });

    expect(messages[1]!.role).toBe('user');
    expect(msgText(messages[1]!).startsWith('[2026-05-15 09:00 Pt]\ncześć')).toBe(true);

    expect(messages[2]!.role).toBe('assistant');
    expect(msgText(messages[2]!).startsWith('[2026-05-19 18:00 Wt]\nwitaj')).toBe(true);

    expect(messages[3]!.role).toBe('user');
    expect(msgText(messages[3]!).startsWith('[Teraz: 2026-05-21 14:00 Czw Europe/Warsaw]')).toBe(true);
    expect(messages.length).toBe(4);
  });

  it('injects the neutral photo-description text part on the current message', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', kind: 'form', description: 'Zwis na drążku, łokcie zgięte.' } as never,
    ]);
    const messages = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'sprawdź',
      recentMessages: [],
      photos: [{ id: PID, mime: 'image/jpeg' }],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const last = messages[messages.length - 1]!;
    const texts = msgTexts(last);
    expect(texts.some((t) => t.includes('opis na podstawie fotografii'))).toBe(true);
    expect(texts.some((t) => t.includes('Zwis na drążku'))).toBe(true);
    // Every part is a neutral text part — no bytes, no inlineData.
    expect('parts' in last && last.parts.every((p) => p.type === 'text')).toBe(true);
  });

  it('falls back to a neutral placeholder when a photo has no description', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', kind: null, description: null } as never,
    ]);
    const messages = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'sprawdź',
      recentMessages: [],
      photos: [{ id: PID, mime: 'image/jpeg' }],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const last = messages[messages.length - 1]!;
    expect(msgTexts(last).some((t) => t.includes('opis chwilowo niedostępny'))).toBe(true);
  });

  it('tags the inline photo description with the photo id', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, description: 'Opis zdjęcia.' } as never,
    ]);
    const messages = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'zobacz',
      photos: [{ id: PID, mime: 'image/jpeg' }],
      recentMessages: [],
      now: new Date('2026-06-22T10:00:00Z'),
    });
    const last = messages[messages.length - 1]!;
    // msgTexts joins ALL parts type-safely (the photo desc is NOT parts[0]).
    const text = msgTexts(last).join('\n');
    expect(text).toContain(`id ${PID}`);
    expect(text).toContain('Opis zdjęcia.');
    // The mock keys off this substring — it must survive the id tagging.
    expect(text).toContain('opis na podstawie fotografii');
  });

  it('tags the niedostępny placeholder with the photo id too', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, description: null } as never,
    ]);
    const messages = await buildInitialMessages({
      userId: 'u1',
      userMessage: 'zobacz',
      photos: [{ id: PID, mime: 'image/jpeg' }],
      recentMessages: [],
      now: new Date('2026-06-22T10:00:00Z'),
    });
    const last = messages[messages.length - 1]!;
    const text = msgTexts(last).join('\n');
    expect(text).toContain(`id ${PID}`);
    expect(text).toContain('opis chwilowo niedostępny');
  });
});
