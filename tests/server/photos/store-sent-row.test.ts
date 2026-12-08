import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mirror clips/store.test.ts: capture the insert values so the fully-populated
// 'sent' frame row (status/kind/sourceClipId/describer fields) is observable.
const insertValues = vi.fn();
let returningRows: unknown[] = [{ id: 'frame-1' }];

vi.mock('@/server/db/client', () => ({
  db: {
    insert: () => ({
      values: (v: unknown) => { insertValues(v); return { returning: async () => returningRows }; },
    }),
  },
}));

import { insertSentPhotoRow } from '@/server/photos/store';

beforeEach(() => {
  insertValues.mockReset();
  returningRows = [{ id: 'frame-1' }];
});

describe('insertSentPhotoRow', () => {
  it('inserts a fully-populated sent frame row and returns its id', async () => {
    const id = await insertSentPhotoRow({
      userId: 'u1', goalId: 'g1', mime: 'image/jpeg', bytes: 42,
      width: 0, height: 0, kind: 'form', agentNote: 'łokcie na bok',
      description: 'Łokcie odchylają się od tułowia.', sourceClipId: 'c1',
    });
    expect(id).toBe('frame-1');
    const v = insertValues.mock.calls[0]![0] as Record<string, unknown>;
    expect(v).toMatchObject({
      userId: 'u1', goalId: 'g1', mime: 'image/jpeg', bytes: 42,
      kind: 'form', sourceClipId: 'c1', status: 'sent', describerModel: 'clip_analyze',
    });
    expect(v.describedAt).toBeInstanceOf(Date);
  });

  it('throws when the insert returns no id', async () => {
    returningRows = [];
    await expect(insertSentPhotoRow({
      userId: 'u1', goalId: null, mime: 'image/jpeg', bytes: 1,
      width: 0, height: 0, kind: 'form', agentNote: 'n', description: 'd', sourceClipId: 'c1',
    })).rejects.toThrow(/no id/);
  });
});
