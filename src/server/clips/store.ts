import { and, desc, eq, inArray, lt } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { clips, clipAnalysis } from '@/server/db/schema';
import { CLIP_ID_RE } from './validate';

export type ClipRow = typeof clips.$inferSelect;

export async function insertDraftClip(args: {
  userId: string;
  goalId: string | null;
  mime: string;
  bytes: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
}): Promise<string> {
  const rows = await db
    .insert(clips)
    .values({ ...args, status: 'draft' })
    .returning({ id: clips.id });
  const id = rows[0]?.id;
  if (!id) throw new Error('clip insert returned no id');
  return id;
}

export async function getOwnedClips(userId: string, ids: string[]): Promise<ClipRow[]> {
  // A non-uuid id in an eq/inArray predicate raises Postgres 22P02; filter first.
  const valid = ids.filter((id) => CLIP_ID_RE.test(id));
  if (valid.length === 0) return [];
  return db
    .select()
    .from(clips)
    .where(and(eq(clips.userId, userId), inArray(clips.id, valid)));
}

export async function markClipSent(userId: string, id: string): Promise<void> {
  if (!CLIP_ID_RE.test(id)) return;
  await db
    .update(clips)
    .set({ status: 'sent' })
    .where(and(eq(clips.userId, userId), eq(clips.id, id)));
}

// Drafts only — sent clips are permanent. Returns the row so the caller can delete the file.
// The row is deleted before the caller removes the file, so a crash in between leaks a file
// (accepted for n=1; the reverse order has a worse failure mode for serving — a row with no file).
export async function deleteDraftClip(userId: string, id: string): Promise<ClipRow | null> {
  if (!CLIP_ID_RE.test(id)) return null;
  const rows = await db
    .delete(clips)
    .where(and(eq(clips.id, id), eq(clips.userId, userId), eq(clips.status, 'draft')))
    .returning();
  return rows[0] ?? null;
}

// Drafts older than 24h were uploaded but never sent. Returns deleted rows for file cleanup.
export async function reapStaleDraftClips(userId: string): Promise<ClipRow[]> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return db
    .delete(clips)
    .where(and(eq(clips.userId, userId), eq(clips.status, 'draft'), lt(clips.createdAt, cutoff)))
    .returning();
}

// Persist the pass-1 watch result (auto whole-clip overview) onto the clip row.
export async function saveClipOverview(
  userId: string,
  id: string,
  o: {
    exercise: string;
    segmentStart: number;
    segmentEnd: number;
    angle: string;
    angleNote: string;
    motion: string;
    observations: string[];
    watcherModel: string;
  },
): Promise<boolean> {
  if (!CLIP_ID_RE.test(id)) return false;
  const rows = await db
    .update(clips)
    .set({
      exercise: o.exercise,
      segmentStart: o.segmentStart,
      segmentEnd: o.segmentEnd,
      angle: o.angle,
      angleNote: o.angleNote,
      motion: o.motion,
      observations: o.observations,
      watchedAt: new Date(),
      watcherModel: o.watcherModel,
    })
    .where(and(eq(clips.id, id), eq(clips.userId, userId)))
    .returning({ id: clips.id });
  return rows.length > 0;
}

// Cache the Files-API handle (name + uri + expiry) so the deep analysis + follow-ups
// reuse one upload. We persist all three together: the uri lets analyze_clip pass
// `fileData.fileUri` straight through, the expiry gates whether it's still live.
export async function cacheClipGeminiHandle(
  userId: string,
  id: string,
  h: { geminiFileName: string; geminiFileUri: string; geminiFileExpiresAt: Date },
): Promise<void> {
  if (!CLIP_ID_RE.test(id)) return;
  await db
    .update(clips)
    .set({
      geminiFileName: h.geminiFileName,
      geminiFileUri: h.geminiFileUri,
      geminiFileExpiresAt: h.geminiFileExpiresAt,
    })
    .where(and(eq(clips.id, id), eq(clips.userId, userId)));
}

// Backfill the true duration from server-side ffprobe. Scoped by userId + clipId for parity
// with the other clip setters — the caller already owns the freshly-inserted clip id.
export async function setClipDuration(args: { userId: string; clipId: string; durationSec: number }): Promise<void> {
  if (!CLIP_ID_RE.test(args.clipId)) return;
  await db
    .update(clips)
    .set({ durationSec: args.durationSec })
    .where(and(eq(clips.id, args.clipId), eq(clips.userId, args.userId)));
}

export async function listRecentClips(userId: string, limit: number): Promise<ClipRow[]> {
  return db
    .select()
    .from(clips)
    .where(and(eq(clips.userId, userId), eq(clips.status, 'sent')))
    .orderBy(desc(clips.createdAt))
    .limit(limit);
}

// Live Files-API handles for every clip the user owns. Used by account deletion to
// best-effort delete cached Gemini files before the row cascade drops the handles.
// Rows with no cached name (never uploaded, or already expired-and-cleared) are dropped.
export async function listClipGeminiHandles(userId: string): Promise<{ geminiFileName: string }[]> {
  const rows = await db
    .select({ geminiFileName: clips.geminiFileName })
    .from(clips)
    .where(eq(clips.userId, userId));
  return rows.filter((r): r is { geminiFileName: string } => !!r.geminiFileName);
}

export type ClipAnalysisRow = { clipId: string; question: string; analysis: string; createdAt: Date };

// All analyses for the given clips, newest-first. Per-clip cap + char budget are applied
// by the context renderer, not here — the data set is small (bounded by the CLIPS_INDEX window).
export async function listAnalysesForClips(clipIds: string[]): Promise<ClipAnalysisRow[]> {
  const valid = clipIds.filter((id) => CLIP_ID_RE.test(id));
  if (valid.length === 0) return [];
  return db
    .select({
      clipId: clipAnalysis.clipId,
      question: clipAnalysis.question,
      analysis: clipAnalysis.analysis,
      createdAt: clipAnalysis.createdAt,
    })
    .from(clipAnalysis)
    .where(inArray(clipAnalysis.clipId, valid))
    .orderBy(desc(clipAnalysis.createdAt));
}

// One row per analyze_clip call (comprehensive critique or a targeted follow-up). The
// clipId is already user-scoped by the caller; FK integrity is on clip_id.
export async function insertClipAnalysis(args: {
  clipId: string;
  question: string;
  analysis: string;
  highlights: { t: number; label: string; kind: 'good' | 'fault'; description: string; photoId: string | null }[];
  fps: number | null;
  model: string;
  costUsd: string;
}): Promise<void> {
  await db.insert(clipAnalysis).values(args);
}

export async function clipHasAnalysis(clipId: string): Promise<boolean> {
  if (!CLIP_ID_RE.test(clipId)) return false;
  const rows = await db
    .select({ id: clipAnalysis.id })
    .from(clipAnalysis)
    .where(eq(clipAnalysis.clipId, clipId))
    .limit(1);
  return rows.length > 0;
}
