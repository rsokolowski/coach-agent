import { describe, it, expect, vi, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { clips, photos } from '@/server/db/schema';

// ---- db mock -------------------------------------------------------------
// Captures each `.where(...)` so ownership scoping is observable, and lets each
// test seed what `select` resolves to. `delete().where()` is awaited directly.
const calls: string[] = [];
const whereArg = vi.fn();
let selectQueue: unknown[][] = [];

vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (w: unknown) => {
          whereArg(w);
          const rows = selectQueue.shift() ?? [];
          return Promise.resolve(rows);
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (w: unknown) => {
        whereArg(w);
        calls.push(table === photos ? 'db.delete.photos' : 'db.delete.clips');
        return Promise.resolve();
      },
    }),
  },
}));

const deletePhotoFile = vi.fn(async (..._a: unknown[]) => { calls.push('photo.file'); });
vi.mock('@/server/photos/fs', () => ({ deletePhotoFile: (...a: unknown[]) => deletePhotoFile(...a) }));

const deleteClipFile = vi.fn(async (..._a: unknown[]) => { calls.push('clip.file'); });
vi.mock('@/server/clips/fs', () => ({ deleteClipFile: (...a: unknown[]) => deleteClipFile(...a) }));

const deleteGeminiFile = vi.fn(async (..._a: unknown[]) => { calls.push('gemini.delete'); });
vi.mock('@/server/clips/files-api', () => ({ deleteGeminiFile: (...a: unknown[]) => deleteGeminiFile(...a) }));

vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/data' }));
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }));

import { deleteClipAndFrames } from '@/server/clips/cleanup';

// ---- predicate rendering (matches store.test.ts) -------------------------
const dialect = new PgDialect();
function render(sql: SQL): { sql: string; params: unknown[] } {
  const q = dialect.sqlToQuery(sql);
  return { sql: q.sql, params: q.params };
}
function capturedWhereAt(i: number): { sql: string; params: unknown[] } {
  const arg = whereArg.mock.calls[i]?.[0] as SQL;
  return render(arg.getSQL ? arg.getSQL() : arg);
}

const CID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

beforeEach(() => {
  calls.length = 0;
  whereArg.mockReset();
  deletePhotoFile.mockReset().mockImplementation(async () => { calls.push('photo.file'); });
  deleteClipFile.mockReset().mockImplementation(async () => { calls.push('clip.file'); });
  deleteGeminiFile.mockReset().mockImplementation(async () => { calls.push('gemini.delete'); });
  warn.mockReset();
  selectQueue = [];
});

describe('deleteClipAndFrames', () => {
  it('removes frame photos (files + rows), the Gemini file, and the clip (row + file)', async () => {
    selectQueue = [
      [{ id: CID, userId: 'u1', mime: 'video/mp4', geminiFileName: 'files/abc' }], // owned clip
      [ // frame photos
        { id: 'p1', mime: 'image/jpeg' },
        { id: 'p2', mime: 'image/png' },
      ],
    ];
    await deleteClipAndFrames('u1', CID);

    expect(deletePhotoFile).toHaveBeenCalledWith('/data', 'u1', 'p1', 'image/jpeg');
    expect(deletePhotoFile).toHaveBeenCalledWith('/data', 'u1', 'p2', 'image/png');
    expect(deleteGeminiFile).toHaveBeenCalledWith('files/abc');
    expect(deleteClipFile).toHaveBeenCalledWith('/data', 'u1', CID, 'video/mp4');
    expect(calls).toContain('db.delete.photos');
    expect(calls).toContain('db.delete.clips');
    // Frame photo rows are deleted before the clip row; the clip file last.
    expect(calls.indexOf('db.delete.photos')).toBeLessThan(calls.indexOf('db.delete.clips'));
  });

  it('scopes every read/delete to userId (frame rows by source_clip_id)', async () => {
    selectQueue = [
      [{ id: CID, userId: 'u1', mime: 'video/mp4', geminiFileName: null }],
      [],
    ];
    await deleteClipAndFrames('u1', CID);
    // 0: select clip (id + userId); 1: select frames (userId + sourceClipId);
    // 2: delete frame rows (userId + sourceClipId); 3: delete clip (id + userId).
    expect(capturedWhereAt(0)).toEqual(render(and(eq(clips.id, CID), eq(clips.userId, 'u1'))!.getSQL()));
    expect(capturedWhereAt(1)).toEqual(render(and(eq(photos.userId, 'u1'), eq(photos.sourceClipId, CID))!.getSQL()));
    expect(capturedWhereAt(2)).toEqual(render(and(eq(photos.userId, 'u1'), eq(photos.sourceClipId, CID))!.getSQL()));
    expect(capturedWhereAt(3)).toEqual(render(and(eq(clips.id, CID), eq(clips.userId, 'u1'))!.getSQL()));
  });

  it('no-ops when the clip is not owned by the user', async () => {
    selectQueue = [[]]; // no owned clip
    await deleteClipAndFrames('u1', CID);
    expect(deletePhotoFile).not.toHaveBeenCalled();
    expect(deleteGeminiFile).not.toHaveBeenCalled();
    expect(deleteClipFile).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('skips the Gemini delete when the clip has no cached file', async () => {
    selectQueue = [
      [{ id: CID, userId: 'u1', mime: 'video/mp4', geminiFileName: null }],
      [],
    ];
    await deleteClipAndFrames('u1', CID);
    expect(deleteGeminiFile).not.toHaveBeenCalled();
    expect(calls).toContain('db.delete.clips');
  });

  it('best-effort: a failing frame-file delete does not block the row + clip cleanup', async () => {
    selectQueue = [
      [{ id: CID, userId: 'u1', mime: 'video/mp4', geminiFileName: 'files/abc' }],
      [{ id: 'p1', mime: 'image/jpeg' }],
    ];
    deletePhotoFile.mockRejectedValueOnce(new Error('EACCES'));
    await expect(deleteClipAndFrames('u1', CID)).resolves.toBeUndefined();
    expect(calls).toContain('db.delete.photos');
    expect(calls).toContain('db.delete.clips');
    expect(warn).toHaveBeenCalled();
  });

  it('best-effort: a failing clip-file delete does not throw (row already gone)', async () => {
    selectQueue = [
      [{ id: CID, userId: 'u1', mime: 'video/mp4', geminiFileName: null }],
      [],
    ];
    deleteClipFile.mockRejectedValueOnce(new Error('EACCES'));
    await expect(deleteClipAndFrames('u1', CID)).resolves.toBeUndefined();
    expect(calls).toContain('db.delete.clips');
    expect(warn).toHaveBeenCalled();
  });
});
