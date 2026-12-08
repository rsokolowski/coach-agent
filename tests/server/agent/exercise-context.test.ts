import { describe, it, expect } from 'vitest';
import {
  findExerciseInPlanned,
  buildExerciseContextBlock,
} from '@/server/agent/exercise-context';
import type { PlannedPayload } from '@/server/agent/shapes';

const planned: PlannedPayload = {
  title: 'Heavy Pull',
  blocks: [
    {
      name: 'Główna',
      exercises: [
        {
          exercise_name: 'podciąganie',
          exercise_slug: 'pull-up',
          target: { sets: 3, reps: 5 },
        },
        { exercise_name: 'zwis na drążku', target: { duration_sec: 30 } },
      ],
    },
    {
      name: 'Akcesoria',
      exercises: [
        { exercise_name: 'wiosłowanie', target: { sets: 2, reps: 8 } },
      ],
    },
  ],
  estimated_duration_min: 30,
};

const item = { id: 'pi-123', plannedDate: '2026-06-10', planned };

describe('findExerciseInPlanned', () => {
  it('finds an exercise by exact name across blocks', () => {
    // First block lookup still works.
    expect(findExerciseInPlanned(planned, 'zwis na drążku')?.target).toEqual({
      duration_sec: 30,
    });
    // Second block lookup reaches 'wiosłowanie'.
    expect(findExerciseInPlanned(planned, 'wiosłowanie')?.target).toEqual({
      sets: 2,
      reps: 8,
    });
  });

  it('returns null for an unknown name', () => {
    expect(findExerciseInPlanned(planned, 'przysiad')).toBeNull();
  });
});

describe('buildExerciseContextBlock', () => {
  it('builds a bracketed block with name, date, title, item id, target and update hint', () => {
    const block = buildExerciseContextBlock(item, 'podciąganie');
    expect(block).toContain('[Kontekst rozmowy:');
    expect(block).toContain('"podciąganie"');
    expect(block).toContain('2026-06-10');
    expect(block).toContain('Heavy Pull');
    expect(block).toContain('plan_item_id: pi-123');
    expect(block).toContain('Parametry ćwiczenia:');
    expect(block).toContain('{"sets":3,"reps":5}');
    expect(block).toContain('set_plan_day');
    expect(block.endsWith(']')).toBe(true);
  });

  it('includes the exercise slug when the matched exercise carries one', () => {
    const block = buildExerciseContextBlock(item, 'podciąganie');
    expect(block).toContain('Slug ćwiczenia: pull-up');
  });

  it('omits the slug line entirely when the matched exercise has no slug', () => {
    // 'zwis na drążku' has no exercise_slug in the fixture.
    const block = buildExerciseContextBlock(item, 'zwis na drążku');
    expect(block).not.toContain('Slug ćwiczenia');
  });

  it('returns a fallback block when the exercise is not in the planned payload', () => {
    // Typically because the coach renamed/replaced the exercise via set_plan_day
    // earlier in the conversation; the block must survive the rename, not error.
    const block = buildExerciseContextBlock(item, 'przysiad');
    expect(block).toContain('[Kontekst rozmowy:');
    expect(block).toContain('Uwaga');
    expect(block).toContain('"przysiad"'); // the requested (now-stale) name
    expect(block).toContain('plan_item_id: pi-123');
    // Lists the current exercise names so the conversation can continue.
    expect(block).toContain('podciąganie');
    expect(block).toContain('zwis na drążku');
    expect(block).toContain('wiosłowanie');
    expect(block).toContain('set_plan_day');
    expect(block.endsWith(']')).toBe(true);
  });

  it('keeps the fallback block well-formed for a bracket-laden requested name', () => {
    const block = buildExerciseContextBlock(item, 'pod]ciąganie[ z dziwną[ nazwą]');
    // Exactly one opening and one closing bracket — the block's own delimiters.
    expect(block.match(/\[/g)).toHaveLength(1);
    expect(block.match(/\]/g)).toHaveLength(1);
  });

  it('contains the duration target for zwis na drążku', () => {
    const block = buildExerciseContextBlock(item, 'zwis na drążku');
    expect(block).toContain('{"duration_sec":30}');
  });

  it('serializes array fields in the target with parens, not deleted brackets', () => {
    const withArray: typeof planned = {
      ...planned,
      blocks: [
        {
          name: 'Główna',
          exercises: [
            {
              exercise_name: 'progresja',
              target: { sets: 3, progression: [5, 6, 7] },
            },
          ],
        },
      ],
    };
    const block = buildExerciseContextBlock(
      { id: 'pi-1', plannedDate: '2026-06-10', planned: withArray },
      'progresja',
    );
    expect(block).toContain('"progression":(5,6,7)');
    // The block's own delimiters remain the only square brackets.
    expect(block.match(/\[/g)).toHaveLength(1);
    expect(block.match(/\]/g)).toHaveLength(1);
  });

  it('strips square brackets from interpolated values so the block stays well-formed', () => {
    const evil: typeof planned = {
      ...planned,
      title: 'Heavy ] Pull [Kontekst',
      blocks: [
        {
          name: 'Główna',
          exercises: [{ exercise_name: 'pod]ciąganie[', target: { sets: 1 } }],
        },
      ],
    };
    const block = buildExerciseContextBlock(
      { id: 'pi-[1]', plannedDate: '2026-06-10', planned: evil },
      'pod]ciąganie[',
    );
    // Exactly one opening and one closing bracket — the block's own delimiters.
    expect(block.match(/\[/g)).toHaveLength(1);
    expect(block.match(/\]/g)).toHaveLength(1);
  });
});
