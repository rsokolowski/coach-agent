// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

// createAccessRequest first reads pending rows (db.select().from().where(), awaited directly),
// then either db.update().set().where() (bump) or db.insert().values() (new). We capture the
// calls and drive the pending-read result to assert which branch runs.
const pendingRows = vi.hoisted(() => ({ value: [] as Array<{ id: string; email: string }> }));
const updateValues = vi.hoisted(() => ({ calls: [] as unknown[] }));
const insertValues = vi.hoisted(() => ({ calls: [] as unknown[] }));

vi.mock('@/server/db/client', () => {
  const where = vi.fn(() => Promise.resolve(pendingRows.value));
  const select = vi.fn(() => ({ from: vi.fn(() => ({ where })) }));

  const update = vi.fn(() => ({
    set: vi.fn((v: unknown) => {
      updateValues.calls.push(v);
      return { where: vi.fn(() => Promise.resolve()) };
    }),
  }));

  const insert = vi.fn(() => ({
    values: vi.fn((v: unknown) => {
      insertValues.calls.push(v);
      return Promise.resolve();
    }),
  }));

  return { db: { select, update, insert } };
});

import { createAccessRequest } from '@/server/access-requests/store';

beforeEach(() => {
  pendingRows.value = [];
  updateValues.calls.length = 0;
  insertValues.calls.length = 0;
});

describe('createAccessRequest', () => {
  it('inserts a new row when no pending request exists for the email', async () => {
    await createAccessRequest({ email: 'new@x.com', name: 'Ola', source: 'Twitter' });
    expect(insertValues.calls).toHaveLength(1);
    expect(insertValues.calls[0]).toMatchObject({ email: 'new@x.com', name: 'Ola', source: 'Twitter' });
    expect(updateValues.calls).toHaveLength(0);
  });

  it('bumps the existing pending row instead of inserting a duplicate', async () => {
    pendingRows.value = [{ id: 'p1', email: 'dup@x.com' }];
    await createAccessRequest({ email: 'dup@x.com', name: null, source: 'again' });
    expect(updateValues.calls).toHaveLength(1);
    expect(insertValues.calls).toHaveLength(0);
  });

  it('dedups by Gmail canonicalization', async () => {
    pendingRows.value = [{ id: 'p1', email: 'alicesmith@gmail.com' }];
    await createAccessRequest({ email: 'alice.smith+x@gmail.com', name: null, source: 's' });
    expect(updateValues.calls).toHaveLength(1);
    expect(insertValues.calls).toHaveLength(0);
  });

  it('inserts when a pending row exists for a different mailbox', async () => {
    pendingRows.value = [{ id: 'p1', email: 'someone@x.com' }];
    await createAccessRequest({ email: 'other@x.com', name: null, source: 's' });
    expect(insertValues.calls).toHaveLength(1);
    expect(updateValues.calls).toHaveLength(0);
  });
});
