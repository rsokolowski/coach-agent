import { describe, it, expect, vi, beforeEach } from 'vitest';

// A fake pg client whose `query` is scriptable and whose `release` is observable.
type FakeClient = {
  query: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
};

const clients: FakeClient[] = [];
const connect = vi.fn(async (): Promise<FakeClient> => {
  const client: FakeClient = {
    query: vi.fn(),
    release: vi.fn(),
  };
  clients.push(client);
  return client;
});

vi.mock('@/server/db/client', () => ({
  pool: {
    connect: () => connect(),
  },
}));

import { acquireUserExecLock } from '@/server/jobs/exec-lock';

beforeEach(() => {
  clients.length = 0;
  connect.mockClear();
});

describe('acquireUserExecLock', () => {
  it('returns a handle and holds the connection when the lock is granted', async () => {
    connect.mockImplementationOnce(async () => {
      const client: FakeClient = {
        query: vi.fn(async () => ({ rows: [{ ok: true }] })),
        release: vi.fn(),
      };
      clients.push(client);
      return client;
    });

    const lock = await acquireUserExecLock('user-1');
    expect(lock).not.toBeNull();
    const client = clients[0]!;
    // The connection is NOT released while the lock is held.
    expect(client.release).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledWith(
      'select pg_try_advisory_lock(hashtext($1::text)) as ok',
      ['user-1'],
    );
  });

  it('returns null and releases the connection when the lock is contended', async () => {
    connect.mockImplementationOnce(async () => {
      const client: FakeClient = {
        query: vi.fn(async () => ({ rows: [{ ok: false }] })),
        release: vi.fn(),
      };
      clients.push(client);
      return client;
    });

    const lock = await acquireUserExecLock('user-2');
    expect(lock).toBeNull();
    const client = clients[0]!;
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('release() runs pg_advisory_unlock then releases the connection', async () => {
    const calls: string[] = [];
    connect.mockImplementationOnce(async () => {
      const client: FakeClient = {
        query: vi.fn(async (sql: string) => {
          calls.push(sql);
          return { rows: [{ ok: true }] };
        }),
        release: vi.fn(() => calls.push('release')),
      };
      clients.push(client);
      return client;
    });

    const lock = await acquireUserExecLock('user-3');
    expect(lock).not.toBeNull();
    await lock!.release();

    expect(calls).toEqual([
      'select pg_try_advisory_lock(hashtext($1::text)) as ok',
      'select pg_advisory_unlock(hashtext($1::text))',
      'release',
    ]);
    const client = clients[0]!;
    expect(client.query).toHaveBeenCalledWith(
      'select pg_advisory_unlock(hashtext($1::text))',
      ['user-3'],
    );
  });

  it('release() swallows a query error but STILL releases the connection', async () => {
    let firstCall = true;
    connect.mockImplementationOnce(async () => {
      const client: FakeClient = {
        query: vi.fn(async () => {
          if (firstCall) {
            firstCall = false;
            return { rows: [{ ok: true }] };
          }
          throw new Error('connection already gone');
        }),
        release: vi.fn(),
      };
      clients.push(client);
      return client;
    });

    const lock = await acquireUserExecLock('user-4');
    expect(lock).not.toBeNull();
    // Must not throw even though the unlock query rejects.
    await expect(lock!.release()).resolves.toBeUndefined();
    const client = clients[0]!;
    expect(client.release).toHaveBeenCalledOnce();
  });
});
