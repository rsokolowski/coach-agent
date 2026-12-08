import { describe, it, expect, vi, beforeEach } from 'vitest';

const { authMock, jobRef, eventsRef } = vi.hoisted(() => ({
  authMock: vi.fn(),
  jobRef: { current: null as null | Record<string, unknown> },
  eventsRef: { current: [] as { id: number; type: string; payload: unknown }[] },
}));

vi.mock('@/server/auth', () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(jobRef.current ? [jobRef.current] : []) }) }),
    }),
  },
}));
vi.mock('@/server/db/queries', () => ({
  // Honor the cursor so the resume test is meaningful.
  listJobEvents: (_jobId: string, sinceId = 0) =>
    Promise.resolve(eventsRef.current.filter((e) => e.id > sinceId)),
}));

import { GET } from '@/app/api/turns/[id]/stream/route';

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function readAll(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out;
}

beforeEach(() => {
  authMock.mockReset();
  jobRef.current = null;
  eventsRef.current = [];
});

describe('GET /api/turns/[id]/stream', () => {
  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await GET(new Request('http://t/api/turns/j1/stream') as never, params('j1'));
    expect(res.status).toBe(401);
  });

  it('404 when the job is not owned by the session user', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    jobRef.current = { id: 'j1', userId: 'someone-else', status: 'running' };
    const res = await GET(new Request('http://t/api/turns/j1/stream') as never, params('j1'));
    expect(res.status).toBe(404);
  });

  it('replays a terminal turn from 0 with id: lines, then end, then closes', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    jobRef.current = { id: 'j1', userId: 'u1', status: 'done', attempt: 2 };
    eventsRef.current = [
      { id: 1, type: 'tool_use', payload: { name: 'a' } },
      { id: 2, type: 'final', payload: { text: 'ok' } },
    ];
    const res = await GET(new Request('http://t/api/turns/j1/stream') as never, params('j1'));
    expect(res.status).toBe(200);
    const body = await readAll(res); // terminal → stream closes on its own, readAll terminates
    // hello carries the current attempt so a client reconnecting onto a re-claimed turn can
    // detect the bump and reset (Md3).
    expect(body).toContain(`data: ${JSON.stringify({ type: 'hello', payload: { jobId: 'j1', status: 'done', attempt: 2 } })}`);
    expect(body).toContain('id: 1\n');
    expect(body).toContain('id: 2\n');
    expect(body).toContain(`data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}`);
  });

  it('resumes from the Last-Event-ID cursor (emits only events with id > cursor)', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    jobRef.current = { id: 'j1', userId: 'u1', status: 'done' };
    eventsRef.current = [
      { id: 1, type: 'tool_use', payload: {} },
      { id: 2, type: 'tool_result', payload: {} },
      { id: 3, type: 'final', payload: { text: 'ok' } },
    ];
    const res = await GET(
      new Request('http://t/api/turns/j1/stream', { headers: { 'Last-Event-ID': '2' } }) as never,
      params('j1'),
    );
    const body = await readAll(res);
    expect(body).not.toContain('id: 1\n');
    expect(body).not.toContain('id: 2\n');
    expect(body).toContain('id: 3\n');
  });
});
