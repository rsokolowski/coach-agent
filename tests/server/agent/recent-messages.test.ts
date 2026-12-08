import { describe, it, expect } from 'vitest';
import { toAgentRecentMessage } from '@/server/agent/recent-messages';
import type { StructuredForm } from '@/server/agent/types';

const at = new Date('2026-06-19T10:00:00Z');

describe('toAgentRecentMessage', () => {
  it('leaves a plain message untouched (no form, no photos)', () => {
    const r = toAgentRecentMessage({
      role: 'assistant',
      content: 'Cześć! Jaki masz cel treningowy?',
      createdAt: at,
      metadata: null,
    });
    expect(r).toEqual({
      role: 'assistant',
      content: 'Cześć! Jaki masz cel treningowy?',
      createdAt: at,
    });
    expect(r.photos).toBeUndefined();
  });

  it('passes a user message through unchanged', () => {
    const r = toAgentRecentMessage({
      role: 'user',
      content: 'Form answers:\n- equipment: "mata"\n- injuries: ""',
      createdAt: at,
      metadata: null,
    });
    expect(r.role).toBe('user');
    expect(r.content).toBe('Form answers:\n- equipment: "mata"\n- injuries: ""');
  });

  it('still surfaces photos from metadata', () => {
    const r = toAgentRecentMessage({
      role: 'user',
      content: 'Zobacz to zdjęcie',
      createdAt: at,
      metadata: { photos: [{ id: 'p1', mime: 'image/jpeg' }] },
    });
    expect(r.photos).toEqual([{ id: 'p1', mime: 'image/jpeg' }]);
  });

  it('appends the asked questions (label + key + option labels) for a message carrying a form', () => {
    const form: StructuredForm = {
      prompt: 'Kilka pytań na start',
      questions: [
        {
          type: 'multi_select',
          key: 'equipment',
          question: 'Jaki masz sprzęt?',
          options: [
            { value: 'mata', label: 'Mata' },
            { value: 'hantle', label: 'Hantle' },
          ],
        },
        {
          type: 'text',
          key: 'injuries',
          question: 'Czy masz jakieś kontuzje?',
        },
        {
          type: 'single_select',
          key: 'days_per_week',
          question: 'Ile dni w tygodniu możesz trenować?',
          options: [
            { value: '2', label: 'Dwa' },
            { value: '3', label: 'Trzy' },
          ],
        },
      ],
    };
    const r = toAgentRecentMessage({
      role: 'assistant',
      content: 'Świetnie! Mam kilka pytań.',
      createdAt: at,
      metadata: { form },
    });

    // Original prose is preserved.
    expect(r.content).toContain('Świetnie! Mam kilka pytań.');
    // Every question's label and key is present so the model can map "- key: value" back.
    expect(r.content).toContain('Jaki masz sprzęt?');
    expect(r.content).toContain('equipment');
    expect(r.content).toContain('Czy masz jakieś kontuzje?');
    expect(r.content).toContain('injuries');
    expect(r.content).toContain('Ile dni w tygodniu możesz trenować?');
    expect(r.content).toContain('days_per_week');
    // Choice option labels are present.
    expect(r.content).toContain('Mata');
    expect(r.content).toContain('Hantle');
    expect(r.content).toContain('Dwa');
    expect(r.content).toContain('Trzy');
  });

  it('keeps form rendering on its own lines after the prose', () => {
    const form: StructuredForm = {
      questions: [
        { type: 'text', key: 'baseline', question: 'Jaki jest Twój obecny poziom?' },
      ],
    };
    const r = toAgentRecentMessage({
      role: 'assistant',
      content: 'Krótkie pytanie.',
      createdAt: at,
      metadata: { form },
    });
    const lines = r.content.split('\n');
    expect(lines[0]).toBe('Krótkie pytanie.');
    // The asked-questions block comes after the prose.
    expect(r.content.indexOf('Jaki jest Twój obecny poziom?')).toBeGreaterThan(
      r.content.indexOf('Krótkie pytanie.'),
    );
  });

  it('handles a form together with photos', () => {
    const form: StructuredForm = {
      questions: [{ type: 'photo', key: 'photo', question: 'Wyślij zdjęcie sylwetki' }],
    };
    const r = toAgentRecentMessage({
      role: 'assistant',
      content: 'Prześlij zdjęcie.',
      createdAt: at,
      metadata: { form, photos: [{ id: 'p2', mime: 'image/png' }] },
    });
    expect(r.content).toContain('Wyślij zdjęcie sylwetki');
    expect(r.content).toContain('photo');
    expect(r.photos).toEqual([{ id: 'p2', mime: 'image/png' }]);
  });
});
