import { describe, it, expect, vi, beforeEach } from 'vitest';

// What the next select chain resolves to.
const { state } = vi.hoisted(() => ({ state: { selectRows: [] as unknown[] } }));

vi.mock('@/server/db/client', () => {
  // select().from().where() — awaited directly (no limit/orderBy here).
  const selectChain = () => {
    const chain = {
      from: () => chain,
      where: () => Promise.resolve(state.selectRows),
    };
    return chain;
  };
  return { db: { select: () => selectChain() } };
});

import { getUserPhotoBytes } from '@/server/photos/store';

beforeEach(() => {
  state.selectRows = [];
});

describe('getUserPhotoBytes', () => {
  it("sums the user's photo bytes", async () => {
    // coalesce(sum(...), 0) comes back as a Postgres bigint string.
    state.selectRows = [{ total: '1048576' }];
    await expect(getUserPhotoBytes('u1')).resolves.toBe(1_048_576);
  });

  it('returns 0 when the user has no photos', async () => {
    state.selectRows = [{ total: '0' }];
    await expect(getUserPhotoBytes('u1')).resolves.toBe(0);
  });
});
