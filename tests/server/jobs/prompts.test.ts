import { describe, it, expect } from 'vitest';
import {
  buildCloseDayPrompt,
  buildComebackOpenerPrompt,
  buildResumeOpenerPrompt,
} from '@/server/jobs/prompts';
import type { planItems } from '@/server/db/schema';

type Item = typeof planItems.$inferSelect;

function item(overrides: Partial<Item>): Item {
  return {
    id: 'pi-x',
    goalId: 'g1',
    plannedDate: '2026-06-11',
    type: 'work',
    status: 'planned',
    planned: { title: 'Pull', blocks: [], estimated_duration_min: 30 },
    actual: null,
    userNotes: null,
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as Item;
}

describe('buildCloseDayPrompt — actual rendering', () => {
  it('renders a done item with actual as completed work (no szkic label)', () => {
    const prompt = buildCloseDayPrompt({
      date: '2026-06-11',
      items: [item({ status: 'done', actual: { blocks: [], felt: 'good' } })],
    });
    expect(prompt).toContain('"felt": "good"');
    expect(prompt).not.toContain('szkic');
  });

  it('labels a draft on a still-planned item as an unfinished szkic, not completed work', () => {
    const prompt = buildCloseDayPrompt({
      date: '2026-06-11',
      items: [item({ status: 'planned', actual: { blocks: [], felt: 'ok' } })],
    });
    expect(prompt).toContain('szkic — sesja NIE została ukończona');
    // The draft payload is still surfaced (partial data) but under the szkic label.
    expect(prompt).toContain('"felt": "ok"');
  });

  it('renders a planned item with no actual as niewykonane', () => {
    const prompt = buildCloseDayPrompt({
      date: '2026-06-11',
      items: [item({ status: 'planned', actual: null })],
    });
    expect(prompt).toContain('(brak — niewykonane)');
    expect(prompt).not.toContain('szkic');
  });
});

describe('buildCloseDayPrompt — upcoming plan + validate/adjust', () => {
  const today = [item({ id: 'pi-today', status: 'done', actual: { blocks: [], felt: 'good' } })];

  it('renders [UPCOMING_PLAN] with the full planned payload of an already-scheduled day', () => {
    const prompt = buildCloseDayPrompt({
      date: '2026-06-11',
      items: today,
      upcoming: [
        {
          date: '2026-06-12',
          item: item({
            id: 'pi-tom',
            plannedDate: '2026-06-12',
            planned: {
              title: 'Trening A',
              blocks: [{ name: 'Blok Pull', exercises: [] }],
              estimated_duration_min: 45,
            },
          }),
        },
      ],
    });
    expect(prompt).toContain('[UPCOMING_PLAN]');
    expect(prompt).toContain('2026-06-12');
    expect(prompt).toContain('Trening A');
    // full planned JSON, not just the title — the whole point of the block
    expect(prompt).toContain('"name": "Blok Pull"');
  });

  it('marks an upcoming date with no plan item as not-yet-planned', () => {
    const prompt = buildCloseDayPrompt({
      date: '2026-06-11',
      items: today,
      upcoming: [{ date: '2026-06-13', item: null }],
    });
    expect(prompt).toMatch(/2026-06-13.*niezaplanowane/);
  });

  it('step 5 validates the existing plan and adjusts only if warranted, signalling changes', () => {
    const prompt = buildCloseDayPrompt({ date: '2026-06-11', items: today, upcoming: [] });
    expect(prompt).toContain('[UPCOMING_PLAN]');
    expect(prompt).toContain('zostaw go bez zmian'); // no-op is valid
    expect(prompt).toContain('set_plan_day'); // adjust via the upsert
    expect(prompt).toContain('nie był zaskoczony'); // signal the change to the user
  });

  it('still instructs the proactive message and keeps the close date', () => {
    const prompt = buildCloseDayPrompt({ date: '2026-06-11', items: today, upcoming: [] });
    expect(prompt).toContain('2026-06-11');
    expect(prompt).toContain('proactive_chat_message');
  });

  it('instructs the coach to call complete_goal when the target was reached', () => {
    const prompt = buildCloseDayPrompt({ date: '2026-06-11', items: today, upcoming: [] });
    expect(prompt).toContain('complete_goal');
    // ties completion to the measurable goal target, and to a celebratory message
    expect(prompt).toContain('[ACTIVE_GOAL_PROFILE]');
    expect(prompt).toContain('świętująca');
    // the completion-detection step must come BEFORE the proactive-message step
    expect(prompt.indexOf('complete_goal')).toBeLessThan(prompt.indexOf('proactive_chat_message'));
  });

  it('instructs the coach to distill durable facts into the athlete dossier', () => {
    const prompt = buildCloseDayPrompt({ date: '2026-06-11', items: today, upcoming: [] });
    expect(prompt).toContain('dossier sportowca');
    expect(prompt).toContain('update_user_profile');
    // rewrite-to-cap discipline, explicitly NOT an append log
    expect(prompt).toContain('NIE dopisuj');
  });

  it('instructs the coach to refresh the goal outcome line for [OTHER_GOALS]', () => {
    const prompt = buildCloseDayPrompt({ date: '2026-06-11', items: today, upcoming: [] });
    expect(prompt).toContain('update_goal_profile');
    expect(prompt).toContain('outcome');
    expect(prompt).toContain('[OTHER_GOALS]');
  });
});

describe('buildComebackOpenerPrompt', () => {
  const p = buildComebackOpenerPrompt({ unclosedDateCount: 3, earliestDate: '2026-06-09' });

  it('names the gap (count + earliest date)', () => {
    expect(p).toContain('3 niezamkniętych');
    expect(p).toContain('2026-06-09');
  });
  it('references the [UNCLOSED_DAYS] context block', () => {
    expect(p).toContain('[UNCLOSED_DAYS]');
  });
  it('tells the coach NOT to reconcile or re-plan yet', () => {
    expect(p.toLowerCase()).toContain('nie wywołuj');
    expect(p).toContain('update_past_session');
    expect(p).toContain('write_day_summary');
    expect(p).toContain('set_plan_day');
  });
});

describe('buildResumeOpenerPrompt', () => {
  const goalName = 'Podciągnięcie na jednej ręce';
  const p = buildResumeOpenerPrompt({
    goalName,
    unclosedDateCount: 12,
    earliestDate: '2026-03-01',
  });

  it('greets back into the NAMED goal', () => {
    expect(p).toContain(goalName);
    // greeting cue, not just an incidental mention
    expect(p).toMatch(/Wróćmy do celu/i);
  });
  it('names the gap (count + earliest date)', () => {
    expect(p).toContain('12 niezamkniętych');
    expect(p).toContain('2026-03-01');
  });
  it('references the [UNCLOSED_DAYS] context block', () => {
    expect(p).toContain('[UNCLOSED_DAYS]');
  });
  it('keeps the same don\'t-act-yet guardrails as the comeback opener', () => {
    expect(p.toLowerCase()).toContain('nie wywołuj');
    expect(p).toContain('update_past_session');
    expect(p).toContain('write_day_summary');
    expect(p).toContain('set_plan_day');
  });
});
