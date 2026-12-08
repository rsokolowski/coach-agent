import { describe, it, expect } from 'vitest';
import { jobLabel, queueLabel } from '@/ui/jobs/jobLabels';
import messages from '@/../messages/pl.json';

// A minimal next-intl-style `t`: looks the key up in messages.Chat and does the
// `{date}` interpolation, mirroring how the real `useTranslations('Chat')` resolves.
function t(key: string, values?: Record<string, string>): string {
  const chat = messages.Chat as unknown as Record<string, string>;
  let s = chat[key] ?? key;
  if (values) for (const [k, v] of Object.entries(values)) s = s.replace(`{${k}}`, v);
  return s;
}

describe('jobLabel', () => {
  it('labels close_day with a DD.MM short date', () => {
    const label = jobLabel({ type: 'close_day', date: '2026-06-25' }, t);
    expect(label).toContain('25.06');
    expect(label).toBe(messages.Chat.workingCloseDay.replace('{date}', '25.06'));
  });

  it('falls back to a no-date label for close_day without a date', () => {
    const label = jobLabel({ type: 'close_day', date: null }, t);
    expect(label).toBe(messages.Chat.workingCloseDayNoDate);
    // The no-date branch must not leak the literal placeholder.
    expect(label).not.toContain('{date}');
  });

  it('labels comeback_turn neutrally — no break/return wording', () => {
    const label = jobLabel({ type: 'comeback_turn', date: null }, t);
    expect(label).toBe(messages.Chat.workingComeback);
    const lower = label.toLowerCase();
    for (const banned of ['przerw', 'powrót', 'powrot', 'po przerwie', 'comeback']) {
      expect(lower).not.toContain(banned);
    }
    // Stays neutral: it speaks of catching up on overdue days, not a break.
    expect(lower).toContain('zaległe');
  });

  it('labels chat_turn with the chat-reply phrase (used by the in-bubble card)', () => {
    const label = jobLabel({ type: 'chat_turn', date: null }, t);
    expect(label).toBe(messages.Chat.workingChat);
  });
});

describe('queueLabel', () => {
  it('labels a queued close_day as a neutral noun phrase with a DD.MM date', () => {
    const label = queueLabel({ type: 'close_day', date: '2026-06-26' }, t);
    expect(label).toBe(messages.Chat.queueCloseDay.replace('{date}', '26.06'));
    expect(label).toContain('26.06');
  });

  it('falls back to a date-less noun phrase for close_day without a date', () => {
    const label = queueLabel({ type: 'close_day', date: null }, t);
    expect(label).toBe(messages.Chat.queueCloseDayNoDate);
    expect(label).not.toContain('{date}');
  });

  it('labels a queued comeback_turn neutrally — no break/return wording', () => {
    const label = queueLabel({ type: 'comeback_turn', date: null }, t);
    expect(label).toBe(messages.Chat.queueComeback);
    const lower = label.toLowerCase();
    for (const banned of ['przerw', 'powrót', 'powrot', 'po przerwie', 'comeback']) {
      expect(lower).not.toContain(banned);
    }
    // Stays neutral: catching up on overdue days, not a break.
    expect(lower).toContain('zaległ');
  });

  it('uses a sensible date-less generic for an unknown queueable type', () => {
    const label = queueLabel({ type: 'something_else', date: null }, t);
    expect(label).toBe(messages.Chat.queueCloseDayNoDate);
  });
});
