import { describe, it, expect } from 'vitest';
import { chatItemsFromRows, type ChatHistoryRow } from '@/ui/chat/historyItems';
import type { ChatItem } from '@/ui/chat/chatClient';
import type { StructuredForm } from '@/server/agent/types';

const form: StructuredForm = {
  questions: [
    { type: 'single_select', key: 'mood', question: 'Jak?', options: [{ value: 'g', label: 'Dobrze' }] },
  ],
};

function row(partial: Partial<ChatHistoryRow> & { role: string }): ChatHistoryRow {
  return {
    content: '',
    metadata: null,
    source: null,
    createdAt: new Date('2026-06-12T10:00:00.000Z'),
    ...partial,
  };
}

const asAssistant = (it: ChatItem) => it as Extract<ChatItem, { kind: 'assistant' }>;
const asUser = (it: ChatItem) => it as Extract<ChatItem, { kind: 'user' }>;

describe('chatItemsFromRows', () => {
  it('does not re-attach a form to an answered (non-trailing) assistant message', () => {
    const items = chatItemsFromRows([
      row({ role: 'assistant', content: 'Pytanie', metadata: { form } }),
      row({ role: 'user', content: 'Form answers:\n- mood: "g"', metadata: { formAnswers: [{ key: 'mood', label: 'Jak?', value: 'Dobrze' }] } }),
      row({ role: 'assistant', content: 'Dzięki' }),
    ]);
    expect(asAssistant(items[0]!).form).toBeUndefined();
  });

  it('attaches a form to a trailing unanswered assistant message', () => {
    const items = chatItemsFromRows([row({ role: 'assistant', content: 'Pytanie', metadata: { form } })]);
    expect(asAssistant(items[0]!).form).toEqual(form);
  });

  it('keeps an unanswered form when a proactive (assistant) message follows it', () => {
    // A close_day proactive note can be persisted after an unanswered form; the form is
    // still actionable, so it must survive reload even though it is no longer trailing.
    const items = chatItemsFromRows([
      row({ role: 'assistant', content: 'Pytanie', metadata: { form } }),
      row({ role: 'assistant', content: 'Domknąłem wczorajszy dzień.', source: 'proactive' }),
    ]);
    expect(asAssistant(items[0]!).form).toEqual(form);
  });

  it('preserves user formAnswers and assistant source/citations', () => {
    const items = chatItemsFromRows([
      row({
        role: 'user',
        content: 'Form answers:\n- mood: "g"',
        metadata: { formAnswers: [{ key: 'mood', label: 'Jak?', value: 'Dobrze' }] },
      }),
      row({ role: 'assistant', content: 'Cześć', source: 'proactive' }),
    ]);
    expect(asUser(items[0]!).formAnswers).toHaveLength(1);
    expect(asAssistant(items[1]!).source).toBe('proactive');
  });

  it('rehydrates assistant frames + user clip unconditionally', () => {
    const items = chatItemsFromRows([
      row({ role: 'user', content: 'oceń', metadata: { clip: { id: 'cl1', mime: 'video/mp4' } } }),
      row({ role: 'assistant', content: '[dobra](#frame:p1)', metadata: { frames: [{ id: 'p1', caption: 'c' }] } }),
    ]);
    expect(asUser(items[0]!)).toMatchObject({ kind: 'user', clip: { id: 'cl1', mime: 'video/mp4' } });
    expect(asAssistant(items[1]!)).toMatchObject({ kind: 'assistant', frames: [{ id: 'p1', caption: 'c' }] });
  });
});
