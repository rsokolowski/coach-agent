import { describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

// Real applyEvent, controllable sendChat: the behavior under test is "submitting a structured
// form must clear that form so it stops rendering, leaving only the submitted answer card" — all
// of which happens synchronously in submitForm → send, before the turn stream settles. Mock
// sendChat to return a turn ack (so send captures the request body) and no-op useTurnStream so the
// turn never settles (these assertions are all pre-settlement).
const { sendChatMock } = vi.hoisted(() => ({ sendChatMock: vi.fn() }));
vi.mock('@/ui/chat/chatClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/chat/chatClient')>()),
  sendChat: (...a: unknown[]) => sendChatMock(...a),
}));
vi.mock('@/ui/turns/useTurnStream', () => ({ useTurnStream: () => {} }));

import { useChatStream } from '@/ui/chat/useChatStream';
import type { ChatItem } from '@/ui/chat/chatClient';
import type { StructuredForm } from '@/server/agent/types';

const form: StructuredForm = {
  questions: [
    {
      type: 'single_select',
      key: 'mood',
      question: 'Jak się czujesz?',
      options: [{ value: 'good', label: 'Dobrze' }],
    },
  ],
};

describe('useChatStream form submission', () => {
  it('clears the answered form so it stops rendering, keeping the submitted answer', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 't1' });

    const initial: ChatItem[] = [{ kind: 'assistant', text: 'Pytanie', toolChips: [], form }];
    const { result } = renderHook(() => useChatStream(initial));

    act(() => {
      result.current.submitForm({ mood: { value: 'good' } }, form);
    });

    await waitFor(() => expect(result.current.items.some((it) => it.kind === 'user')).toBe(true));

    const items = result.current.items;
    // The answered form must be gone — no assistant item still carries a form.
    expect(items.filter((it) => it.kind === 'assistant' && it.form)).toHaveLength(0);
    // The submitted answer is preserved as a user item with display answers.
    const userItem = items.find((it) => it.kind === 'user') as
      | Extract<ChatItem, { kind: 'user' }>
      | undefined;
    expect(userItem?.formAnswers?.length).toBeGreaterThan(0);
  });

  it('threads photo ids from a submitted form into the chat request', async () => {
    const bodies: unknown[] = [];
    sendChatMock.mockImplementation(async (body: unknown) => {
      bodies.push(body);
      return { kind: 'turn', turnId: 't1' };
    });

    const photoForm: StructuredForm = {
      questions: [{ type: 'photo', key: 'space', question: 'Wyślij zdjęcie miejsca' }],
    };
    const initial: ChatItem[] = [{ kind: 'assistant', text: 'Pytanie', toolChips: [], form: photoForm }];
    const { result } = renderHook(() => useChatStream(initial));

    act(() => {
      // Photo-only submission: no text answers, just the attached photo id.
      result.current.submitForm({}, photoForm, ['0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b']);
    });

    await waitFor(() => expect(bodies.length).toBe(1));
    expect(bodies[0]).toMatchObject({ photoIds: ['0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b'] });
  });

  it('keeps the form and sends nothing when submitted with no answers and no photos', async () => {
    sendChatMock.mockReset();
    const photoForm: StructuredForm = {
      questions: [{ type: 'photo', key: 'space', question: 'Wyślij zdjęcie miejsca' }],
    };
    const initial: ChatItem[] = [{ kind: 'assistant', text: 'Pytanie', toolChips: [], form: photoForm }];
    const { result } = renderHook(() => useChatStream(initial));

    act(() => {
      result.current.submitForm({}, photoForm, []);
    });

    // Nothing to submit: the form must NOT vanish, and no request fires.
    expect(result.current.items.filter((it) => it.kind === 'assistant' && it.form)).toHaveLength(1);
    expect(result.current.items.some((it) => it.kind === 'user')).toBe(false);
    expect(sendChatMock).not.toHaveBeenCalled();
  });

  it('does not strip the form (or lose the answer) when submitted while busy', async () => {
    // A turn that acks but never settles (no-op turn stream) holds busy true while we submit the
    // lingering form.
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 't1' });
    const initial: ChatItem[] = [{ kind: 'assistant', text: 'Pytanie', toolChips: [], form }];
    const { result } = renderHook(() => useChatStream(initial));

    act(() => {
      void result.current.send('cześć');
    });
    await waitFor(() => expect(result.current.busy).toBe(true));

    act(() => {
      result.current.submitForm({ mood: { value: 'good' } }, form);
    });

    // send() would early-return while busy; clearing the form anyway would lose the
    // answer with no way to re-submit. The form must remain until it can actually send.
    expect(result.current.items.filter((it) => it.kind === 'assistant' && it.form)).toHaveLength(1);
  });
});
