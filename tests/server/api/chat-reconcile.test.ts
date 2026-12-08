import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({
  getActiveGoal: vi.fn(),
  hasAcceptedCurrentTerms: vi.fn().mockResolvedValue(true),
  listUnclosedDays: vi.fn(),
  listRecentChatMessages: vi.fn(),
  hasActiveComebackJob: vi.fn(),
}));
vi.mock('@/server/jobs/enqueue', () => ({ enqueueComebackTurn: vi.fn() }));
vi.mock('@/server/jobs/notify', () => ({ notifyTurnEnqueued: vi.fn() }));

import { auth } from '@/server/auth';
import {
  getActiveGoal,
  hasAcceptedCurrentTerms,
  listUnclosedDays,
  listRecentChatMessages,
  hasActiveComebackJob,
} from '@/server/db/queries';
import { enqueueComebackTurn } from '@/server/jobs/enqueue';
import { notifyTurnEnqueued } from '@/server/jobs/notify';
import { POST } from '@/app/api/chat/reconcile/route';

function req(body?: unknown): Request {
  return body === undefined
    ? new Request('http://test/api/chat/reconcile', { method: 'POST' })
    : new Request('http://test/api/chat/reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(hasAcceptedCurrentTerms).mockResolvedValue(true);
  vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g1', name: 'Mój cel' } as never);
  vi.mocked(listUnclosedDays).mockReset().mockResolvedValue([]);
  vi.mocked(listRecentChatMessages).mockReset().mockResolvedValue([]);
  vi.mocked(hasActiveComebackJob).mockResolvedValue(false);
  vi.mocked(enqueueComebackTurn).mockResolvedValue('cb-turn-1');
  vi.mocked(notifyTurnEnqueued).mockResolvedValue(undefined);
});

describe('POST /api/chat/reconcile — auth/terms gates', () => {
  it('401 when unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    const resp = await POST(req());
    expect(resp.status).toBe(401);
  });

  it('403 when terms not accepted', async () => {
    vi.mocked(hasAcceptedCurrentTerms).mockResolvedValue(false);
    const resp = await POST(req());
    expect(resp.status).toBe(403);
  });
});

describe('POST /api/chat/reconcile — background comeback_turn', () => {
  it('enqueues a background comeback_turn and returns { turnId }', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([{ plannedDate: '2026-06-10' } as never]);
    vi.mocked(listRecentChatMessages).mockResolvedValue([
      { role: 'user', content: 'cześć', metadata: null, createdAt: new Date() } as never,
    ]);
    const resp = await POST(req());
    expect(resp.headers.get('content-type')).toContain('application/json');
    const body = (await resp.json()) as { turnId?: string };
    expect(body.turnId).toBe('cb-turn-1');
    expect(vi.mocked(enqueueComebackTurn)).toHaveBeenCalledWith({ userId: 'u1', goalId: 'g1', resume: false });
    expect(vi.mocked(notifyTurnEnqueued)).toHaveBeenCalledTimes(1);
  });

  it('honors resume:true in the enqueue', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([{ plannedDate: '2026-03-01' } as never]);
    vi.mocked(listRecentChatMessages).mockResolvedValue([
      { role: 'user', content: 'cześć', metadata: null, createdAt: new Date() } as never,
    ]);
    const resp = await POST(req({ resume: true }));
    await resp.json();
    expect(vi.mocked(enqueueComebackTurn)).toHaveBeenCalledWith({ userId: 'u1', goalId: 'g1', resume: true });
  });

  it('skips (200 { skipped }) when there is no active goal', async () => {
    vi.mocked(getActiveGoal).mockResolvedValue(null as never);
    const resp = await POST(req());
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ skipped: true });
    expect(vi.mocked(enqueueComebackTurn)).not.toHaveBeenCalled();
  });

  it('skips when there are no unclosed days (stale banner)', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([]);
    const resp = await POST(req());
    expect(await resp.json()).toEqual({ skipped: true });
    expect(vi.mocked(enqueueComebackTurn)).not.toHaveBeenCalled();
  });

  it('skips when a comeback_turn is already active (fork prevention)', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([{ plannedDate: '2026-06-10' } as never]);
    vi.mocked(hasActiveComebackJob).mockResolvedValue(true);
    const resp = await POST(req());
    expect(await resp.json()).toEqual({ skipped: true });
    expect(vi.mocked(enqueueComebackTurn)).not.toHaveBeenCalled();
  });

  it('skips when an unanswered opener is still the newest (do not stack a 2nd opener)', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([{ plannedDate: '2026-06-10' } as never]);
    vi.mocked(listRecentChatMessages).mockResolvedValue([
      { role: 'assistant', content: 'Cześć', metadata: { kind: 'comeback_opener' }, createdAt: new Date() } as never,
    ]);
    const resp = await POST(req());
    expect(await resp.json()).toEqual({ skipped: true });
    expect(vi.mocked(enqueueComebackTurn)).not.toHaveBeenCalled();
  });

  it('still skips when a proactive message landed after an unanswered opener', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([{ plannedDate: '2026-06-10' } as never]);
    vi.mocked(listRecentChatMessages).mockResolvedValue([
      { role: 'assistant', content: 'Przypomnienie', metadata: null, createdAt: new Date() } as never,
      { role: 'assistant', content: 'Cześć', metadata: { kind: 'comeback_opener' }, createdAt: new Date() } as never,
      { role: 'user', content: 'wcześniej', metadata: null, createdAt: new Date() } as never,
    ]);
    const resp = await POST(req());
    expect(await resp.json()).toEqual({ skipped: true });
    expect(vi.mocked(enqueueComebackTurn)).not.toHaveBeenCalled();
  });

  it('enqueues when a user message is the newest user-or-opener (opener was answered)', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([{ plannedDate: '2026-06-10' } as never]);
    vi.mocked(listRecentChatMessages).mockResolvedValue([
      { role: 'assistant', content: 'jakaś odpowiedź', metadata: null, createdAt: new Date() } as never,
      { role: 'user', content: 'odpowiedziałem', metadata: null, createdAt: new Date() } as never,
      { role: 'assistant', content: 'Cześć', metadata: { kind: 'comeback_opener' }, createdAt: new Date() } as never,
    ]);
    const resp = await POST(req());
    expect((await resp.json()) as { turnId?: string }).toEqual({ turnId: 'cb-turn-1' });
    expect(vi.mocked(enqueueComebackTurn)).toHaveBeenCalledTimes(1);
  });
});
