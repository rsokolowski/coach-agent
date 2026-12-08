import { describe, it, expect } from 'vitest';
import { buildFormAnswers, serializeAnswersText } from '@/ui/chat/formAnswers';
import type { StructuredForm } from '@/server/agent/types';

const form: StructuredForm = {
  questions: [
    {
      key: 'sex',
      type: 'single_select',
      question: 'Płeć',
      options: [
        { value: 'male', label: 'Mężczyzna' },
        { value: 'female', label: 'Kobieta' },
      ],
    },
    {
      key: 'equipment',
      type: 'multi_select',
      question: 'Sprzęt',
      options: [
        { value: 'bar', label: 'Drążek' },
        { value: 'rings', label: 'Kółka' },
      ],
    },
    { key: 'age', type: 'number', question: 'Ile masz lat?' },
  ] as StructuredForm['questions'],
};

describe('buildFormAnswers', () => {
  it('resolves single-select machine values to Polish option labels', () => {
    const out = buildFormAnswers({ sex: { value: 'male' } }, form);
    expect(out).toEqual([{ key: 'sex', label: 'Płeć', value: 'Mężczyzna' }]);
  });

  it('resolves multi-select arrays element-wise', () => {
    const out = buildFormAnswers({ equipment: { value: ['bar', 'rings'] } }, form);
    expect(out[0]!.value).toEqual(['Drążek', 'Kółka']);
  });

  it('passes through values without matching options and keeps notes', () => {
    const out = buildFormAnswers({ age: { value: 39, note: 'prawie 40' } }, form);
    expect(out).toEqual([{ key: 'age', label: 'Ile masz lat?', value: 39, note: 'prawie 40' }]);
  });

  it('falls back to the key when the question is unknown', () => {
    const out = buildFormAnswers({ ghost: { value: 'x' } }, form);
    expect(out).toEqual([{ key: 'ghost', label: 'ghost', value: 'x' }]);
  });
});

describe('serializeAnswersText', () => {
  it('serializes answers with optional notes in the LLM wire format', () => {
    const text = serializeAnswersText({
      age: { value: 39 },
      sex: { value: 'male', note: 'why ask' },
    });
    expect(text).toBe('Form answers:\n- age: 39\n- sex: "male" (note: "why ask")');
  });

  it('marks skipped questions as (no answer) and keeps form order when a form is passed', () => {
    // Only `sex` answered; `equipment` and `age` were left untouched.
    const text = serializeAnswersText({ sex: { value: 'male' } }, form);
    expect(text).toBe(
      'Form answers:\n- sex: "male"\n- equipment: (no answer)\n- age: (no answer)',
    );
  });

  it('serializes answered questions unchanged when a form is passed', () => {
    const text = serializeAnswersText(
      { sex: { value: 'male' }, equipment: { value: ['bar'] }, age: { value: 39, note: 'ok' } },
      form,
    );
    expect(text).toBe(
      'Form answers:\n- sex: "male"\n- equipment: ["bar"]\n- age: 39 (note: "ok")',
    );
  });

  it('excludes photo questions from the serialized text', () => {
    const withPhoto: StructuredForm = {
      questions: [
        { key: 'space', type: 'photo', question: 'Zdjęcie' },
        { key: 'age', type: 'number', question: 'Ile masz lat?' },
      ] as StructuredForm['questions'],
    };
    const text = serializeAnswersText({ age: { value: 39 } }, withPhoto);
    expect(text).toBe('Form answers:\n- age: 39');
  });
});

describe('buildFormAnswers display excludes skipped questions', () => {
  it('renders only the answered questions (no skipped clutter in the user bubble)', () => {
    const out = buildFormAnswers({ sex: { value: 'male' } }, form);
    expect(out).toEqual([{ key: 'sex', label: 'Płeć', value: 'Mężczyzna' }]);
  });
});
