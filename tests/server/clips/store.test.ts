import { describe, it, expect, vi, beforeEach } from 'vitest';
import { and, eq, inArray, lt, desc } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { clips, clipAnalysis } from '@/server/db/schema';

// ---- db mock -------------------------------------------------------------
// The query-builder methods CAPTURE their argument so the security-relevant
// `eq(clips.userId, userId)` scoping is observable. We thread the result of
// each chain so insert/update/delete/select shapes all resolve, and let each
// test seed the rows a chain resolves to.
const insertValues = vi.fn();
const updateSet = vi.fn();
const whereArg = vi.fn();
const orderByArg = vi.fn();
const limitArg = vi.fn();

// Rows the next terminal (returning / direct await / limit) resolves to.
let returningRows: unknown[] = [{ id: 'c1' }];
let selectRows: unknown[] = [];

// A thenable that also carries the chain methods the readers tack on after
// `.where(...)` (orderBy / limit) and the writers' `.returning()`. Awaiting it
// yields `rows`.
function chain(rows: unknown[]): PromiseLike<unknown[]> & Record<string, unknown> {
  const node = {
    orderBy: (a: unknown) => { orderByArg(a); return chain(rows); },
    limit: (n: unknown) => { limitArg(n); return chain(rows); },
    returning: async () => rows,
    then: (resolve: (v: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
  };
  return node as PromiseLike<unknown[]> & Record<string, unknown>;
}

vi.mock('@/server/db/client', () => ({
  db: {
    insert: () => ({
      values: (v: unknown) => { insertValues(v); return { returning: async () => returningRows }; },
    }),
    update: () => ({
      set: (v: unknown) => { updateSet(v); return { where: (w: unknown) => { whereArg(w); return chain(returningRows); } }; },
    }),
    delete: () => ({
      where: (w: unknown) => { whereArg(w); return chain(returningRows); },
    }),
    select: () => ({
      from: () => ({ where: (w: unknown) => { whereArg(w); return chain(selectRows); } }),
    }),
  },
}));

import {
  insertDraftClip, getOwnedClips, markClipSent, deleteDraftClip, reapStaleDraftClips,
  saveClipOverview, cacheClipGeminiHandle, setClipDuration, listRecentClips,
  listClipGeminiHandles, listAnalysesForClips, insertClipAnalysis, clipHasAnalysis,
} from '@/server/clips/store';

// ---- predicate comparison ------------------------------------------------
// Render a drizzle predicate to parameterized SQL + params. This is stable and
// fails the instant the userId scoping is dropped (the SQL string AND the
// params array both change). We build the EXPECTED predicate from the real
// `eq`/`and`/`inArray` and the real columns, so a test asserts the production
// code's `.where(...)` is byte-for-byte the same predicate.
const dialect = new PgDialect();
function render(sql: SQL): { sql: string; params: unknown[] } {
  const q = dialect.sqlToQuery(sql);
  return { sql: q.sql, params: q.params };
}
// The argument captured by the latest `.where(...)` call, rendered.
function capturedWhere(): { sql: string; params: unknown[] } {
  const arg = whereArg.mock.calls.at(-1)?.[0] as SQL;
  return render(arg.getSQL ? arg.getSQL() : arg);
}
function expectWhere(expected: SQL): void {
  expect(capturedWhere()).toEqual(render(expected.getSQL()));
}

const CID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
const CID2 = '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d';

beforeEach(() => {
  insertValues.mockReset();
  updateSet.mockReset();
  whereArg.mockReset();
  orderByArg.mockReset();
  limitArg.mockReset();
  returningRows = [{ id: 'c1' }];
  selectRows = [];
});

describe('insertDraftClip', () => {
  it('inserts a draft row and returns the id', async () => {
    returningRows = [{ id: 'c-new' }];
    const id = await insertDraftClip({ userId: 'u1', goalId: null, mime: 'video/mp4', bytes: 100, durationSec: 12, width: 1080, height: 1920 });
    expect(id).toBe('c-new');
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', status: 'draft', mime: 'video/mp4', durationSec: 12 }));
  });

  it('throws when the insert returns no id', async () => {
    returningRows = [];
    await expect(insertDraftClip({ userId: 'u1', goalId: null, mime: 'video/mp4', bytes: 100, durationSec: null, width: null, height: null })).rejects.toThrow(/no id/);
  });
});

describe('getOwnedClips', () => {
  it('scopes the read to userId + the requested ids and returns the rows', async () => {
    selectRows = [{ id: CID, userId: 'u1' }];
    const rows = await getOwnedClips('u1', [CID, CID2]);
    expect(rows).toEqual([{ id: CID, userId: 'u1' }]);
    expectWhere(and(eq(clips.userId, 'u1'), inArray(clips.id, [CID, CID2]))!);
  });

  it('drops non-uuid ids before building the predicate', async () => {
    selectRows = [{ id: CID }];
    await getOwnedClips('u1', ['nope', CID]);
    expectWhere(and(eq(clips.userId, 'u1'), inArray(clips.id, [CID]))!);
  });

  it('short-circuits to [] (no db) when no id is valid', async () => {
    const rows = await getOwnedClips('u1', ['nope', 'also-nope']);
    expect(rows).toEqual([]);
    expect(whereArg).not.toHaveBeenCalled();
  });
});

describe('markClipSent', () => {
  it('sets status=sent scoped to userId + id', async () => {
    await markClipSent('u1', CID);
    expect(updateSet).toHaveBeenCalledWith({ status: 'sent' });
    expectWhere(and(eq(clips.userId, 'u1'), eq(clips.id, CID))!);
  });

  it('ignores a non-uuid id without touching the db', async () => {
    await markClipSent('u1', 'nope');
    expect(updateSet).not.toHaveBeenCalled();
    expect(whereArg).not.toHaveBeenCalled();
  });
});

describe('deleteDraftClip', () => {
  it('deletes a draft scoped to id + userId + status and returns the row', async () => {
    returningRows = [{ id: CID, mime: 'video/mp4' }];
    const row = await deleteDraftClip('u1', CID);
    expect(row).toEqual({ id: CID, mime: 'video/mp4' });
    expectWhere(and(eq(clips.id, CID), eq(clips.userId, 'u1'), eq(clips.status, 'draft'))!);
  });

  it('returns null (no row deleted) when nothing matches', async () => {
    returningRows = [];
    expect(await deleteDraftClip('u1', CID)).toBeNull();
  });

  it('rejects a non-uuid id without touching the db', async () => {
    expect(await deleteDraftClip('u1', 'nope')).toBeNull();
    expect(whereArg).not.toHaveBeenCalled();
  });
});

describe('reapStaleDraftClips', () => {
  it('deletes the userId-scoped stale drafts and returns the rows', async () => {
    returningRows = [{ id: CID, mime: 'video/mp4' }];
    const before = Date.now();
    const rows = await reapStaleDraftClips('u1');
    expect(rows).toEqual([{ id: CID, mime: 'video/mp4' }]);
    // The cutoff is `now - 24h`; rebuild the captured predicate against the
    // same cutoff and assert the userId + status + draft-age scoping.
    const captured = capturedWhere();
    // userId is bound first, status second, the time cutoff third.
    expect(captured.sql).toBe(
      render(and(eq(clips.userId, 'u1'), eq(clips.status, 'draft'), lt(clips.createdAt, new Date()))!.getSQL()).sql,
    );
    expect(captured.params[0]).toBe('u1');
    expect(captured.params[1]).toBe('draft');
    const cutoffMs = new Date(captured.params[2] as string).getTime();
    // ~24h before the call, within a generous window.
    expect(before - cutoffMs).toBeGreaterThan(24 * 60 * 60 * 1000 - 5000);
    expect(before - cutoffMs).toBeLessThan(24 * 60 * 60 * 1000 + 5000);
  });
});

describe('saveClipOverview', () => {
  it('updates the overview columns + watchedAt scoped to id + userId', async () => {
    returningRows = [{ id: CID }];
    const ok = await saveClipOverview('u1', CID, { exercise: 'pompki', segmentStart: 0, segmentEnd: 20, angle: 'side', angleNote: 'profil', motion: 'dynamic', observations: ['łokcie'], watcherModel: 'gemini-3.5-flash' });
    expect(ok).toBe(true);
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ exercise: 'pompki', segmentStart: 0, motion: 'dynamic', observations: ['łokcie'] }));
    expect(updateSet.mock.calls[0]![0]).toHaveProperty('watchedAt');
    expectWhere(and(eq(clips.id, CID), eq(clips.userId, 'u1'))!);
  });

  it('returns false when no row matched (wrong owner)', async () => {
    returningRows = [];
    expect(await saveClipOverview('u1', CID, { exercise: 'x', segmentStart: 0, segmentEnd: 1, angle: 'side', angleNote: '', motion: 'static', observations: [], watcherModel: 'm' })).toBe(false);
  });

  it('rejects a non-uuid id without touching the db', async () => {
    expect(await saveClipOverview('u1', 'nope', { exercise: 'x', segmentStart: 0, segmentEnd: 1, angle: 'side', angleNote: '', motion: 'static', observations: [], watcherModel: 'm' })).toBe(false);
    expect(updateSet).not.toHaveBeenCalled();
    expect(whereArg).not.toHaveBeenCalled();
  });
});

describe('cacheClipGeminiHandle', () => {
  it('persists name + uri + expiry together, scoped to id + userId', async () => {
    const expiresAt = new Date('2026-06-25T00:00:00Z');
    await cacheClipGeminiHandle('u1', CID, { geminiFileName: 'files/abc', geminiFileUri: 'https://g/abc', geminiFileExpiresAt: expiresAt });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ geminiFileName: 'files/abc', geminiFileUri: 'https://g/abc', geminiFileExpiresAt: expiresAt }));
    expectWhere(and(eq(clips.id, CID), eq(clips.userId, 'u1'))!);
  });

  it('ignores a non-uuid id without touching the db', async () => {
    await cacheClipGeminiHandle('u1', 'nope', { geminiFileName: 'f', geminiFileUri: 'u', geminiFileExpiresAt: new Date() });
    expect(updateSet).not.toHaveBeenCalled();
    expect(whereArg).not.toHaveBeenCalled();
  });
});

describe('setClipDuration', () => {
  it('updates durationSec scoped by id + userId', async () => {
    await setClipDuration({ userId: 'u1', clipId: CID, durationSec: 24 });
    expect(updateSet).toHaveBeenCalledWith({ durationSec: 24 });
    expectWhere(and(eq(clips.id, CID), eq(clips.userId, 'u1'))!);
  });
});

describe('listRecentClips', () => {
  it('returns sent clips newest-first, scoped to userId, capped at limit', async () => {
    selectRows = [{ id: CID, status: 'sent' }];
    const rows = await listRecentClips('u1', 5);
    expect(rows).toEqual([{ id: CID, status: 'sent' }]);
    expectWhere(and(eq(clips.userId, 'u1'), eq(clips.status, 'sent'))!);
    expect(orderByArg).toHaveBeenCalledWith(desc(clips.createdAt));
    expect(limitArg).toHaveBeenCalledWith(5);
  });
});

describe('listClipGeminiHandles', () => {
  it('returns only the userId-scoped clips that still carry a live Gemini name', async () => {
    selectRows = [
      { geminiFileName: 'files/abc' },
      { geminiFileName: null },
      { geminiFileName: 'files/def' },
    ];
    const handles = await listClipGeminiHandles('u1');
    expect(handles).toEqual([{ geminiFileName: 'files/abc' }, { geminiFileName: 'files/def' }]);
    expectWhere(eq(clips.userId, 'u1'));
  });

  it('returns [] when the user owns no clips with cached files', async () => {
    selectRows = [{ geminiFileName: null }];
    expect(await listClipGeminiHandles('u1')).toEqual([]);
  });
});

describe('listAnalysesForClips', () => {
  it('reads analyses for the valid clip ids, newest-first', async () => {
    selectRows = [{ clipId: CID, question: 'q', analysis: 'a', createdAt: new Date('2026-06-20T00:00:00Z') }];
    const rows = await listAnalysesForClips([CID, 'nope', CID2]);
    expect(rows).toEqual(selectRows);
    expectWhere(inArray(clipAnalysis.clipId, [CID, CID2]));
    expect(orderByArg).toHaveBeenCalledWith(desc(clipAnalysis.createdAt));
  });

  it('short-circuits to [] (no db) when no clip id is valid', async () => {
    const rows = await listAnalysesForClips(['nope']);
    expect(rows).toEqual([]);
    expect(whereArg).not.toHaveBeenCalled();
  });
});

describe('insertClipAnalysis', () => {
  it('inserts a clip_analysis row', async () => {
    await insertClipAnalysis({ clipId: CID, question: 'focus', analysis: 'krytyka', highlights: [], fps: 10, model: 'gemini-3.5-flash', costUsd: '0.0440' });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ clipId: CID, analysis: 'krytyka', fps: 10, costUsd: '0.0440' }));
  });
});

describe('clipHasAnalysis', () => {
  it('returns true when a scoped (clipId) analysis row exists', async () => {
    selectRows = [{ id: 'a1' }];
    expect(await clipHasAnalysis(CID)).toBe(true);
    expectWhere(eq(clipAnalysis.clipId, CID));
    expect(limitArg).toHaveBeenCalledWith(1);
  });

  it('returns false when no analysis row exists', async () => {
    selectRows = [];
    expect(await clipHasAnalysis(CID)).toBe(false);
  });

  it('returns false for a non-uuid id without touching the db', async () => {
    expect(await clipHasAnalysis('nope')).toBe(false);
    expect(whereArg).not.toHaveBeenCalled();
  });
});
