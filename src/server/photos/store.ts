import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { photos, photoAnalysis } from '@/server/db/schema';
import { PHOTO_ID_RE } from './validate';

export type PhotoRow = typeof photos.$inferSelect;

// Total bytes the user is currently storing (draft + sent). Backs the per-user quota.
export async function getUserPhotoBytes(userId: string): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`coalesce(sum(${photos.bytes}), 0)` })
    .from(photos)
    .where(eq(photos.userId, userId));
  return Number(rows[0]?.total ?? 0);
}

export async function insertDraftPhoto(args: {
  userId: string;
  goalId: string | null;
  mime: string;
  width: number;
  height: number;
  bytes: number;
}): Promise<string> {
  const rows = await db
    .insert(photos)
    .values({ ...args, status: 'draft' })
    .returning({ id: photos.id });
  const id = rows[0]?.id;
  if (!id) throw new Error('photo insert returned no id');
  return id;
}

// Insert a fully-populated 'sent' photo row for an agent-extracted highlight frame
// (analyze_clip). describedAt/describerModel are pre-set so the photo describer's backfill
// (which filters on null description) never re-processes it — these rows already have a
// description and live outside the user-upload flow.
export async function insertSentPhotoRow(args: {
  userId: string;
  goalId: string | null;
  mime: string;
  bytes: number;
  width: number;
  height: number;
  kind: string;
  agentNote: string;
  description: string;
  sourceClipId: string;
}): Promise<string> {
  const rows = await db
    .insert(photos)
    .values({ ...args, status: 'sent', describedAt: new Date(), describerModel: 'clip_analyze' })
    .returning({ id: photos.id });
  const id = rows[0]?.id;
  if (!id) throw new Error('frame photo insert returned no id');
  return id;
}

export async function getOwnedPhotos(userId: string, ids: string[]): Promise<PhotoRow[]> {
  // A non-uuid id in an eq/inArray predicate raises Postgres 22P02; filter first.
  const valid = ids.filter((id) => PHOTO_ID_RE.test(id));
  if (valid.length === 0) return [];
  return db
    .select()
    .from(photos)
    .where(and(eq(photos.userId, userId), inArray(photos.id, valid)));
}

export async function markPhotosSent(userId: string, ids: string[]): Promise<void> {
  const valid = ids.filter((id) => PHOTO_ID_RE.test(id));
  if (valid.length === 0) return;
  await db
    .update(photos)
    .set({ status: 'sent' })
    .where(and(eq(photos.userId, userId), inArray(photos.id, valid)));
}

// Drafts only — sent photos are permanent. Returns the row so the caller can delete the file.
// The row is deleted before the caller removes the file, so a crash in between leaks a file
// (accepted for n=1; the reverse order has a worse failure mode for serving — a row with no file).
export async function deleteDraftPhoto(userId: string, id: string): Promise<PhotoRow | null> {
  if (!PHOTO_ID_RE.test(id)) return null;
  const rows = await db
    .delete(photos)
    .where(and(eq(photos.id, id), eq(photos.userId, userId), eq(photos.status, 'draft')))
    .returning();
  return rows[0] ?? null;
}

// Drafts older than 24h were uploaded but never sent. Returns deleted rows for file cleanup.
export async function reapStaleDrafts(userId: string): Promise<PhotoRow[]> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return db
    .delete(photos)
    .where(and(eq(photos.userId, userId), eq(photos.status, 'draft'), lt(photos.createdAt, cutoff)))
    .returning();
}

// Persist a describer result onto a sent photo. The index line lands in agent_note
// (kept short for [PHOTOS_INDEX]); the fuller description rides in its own column.
export async function savePhotoDescription(
  userId: string,
  id: string,
  d: { kind: string; indexNote: string; description: string; describerModel: string },
): Promise<boolean> {
  if (!PHOTO_ID_RE.test(id)) return false;
  const rows = await db
    .update(photos)
    .set({
      kind: d.kind,
      agentNote: d.indexNote.slice(0, 300),
      description: d.description,
      describedAt: new Date(),
      describerModel: d.describerModel,
    })
    .where(and(eq(photos.id, id), eq(photos.userId, userId), eq(photos.status, 'sent')))
    .returning({ id: photos.id });
  return rows.length > 0;
}

// Backfill helper: sent photos that predate the describer (no description yet).
export async function listSentPhotosWithoutDescription(userId: string): Promise<PhotoRow[]> {
  return db
    .select()
    .from(photos)
    .where(and(eq(photos.userId, userId), eq(photos.status, 'sent'), isNull(photos.description)));
}

export async function listRecentPhotos(userId: string, limit: number): Promise<PhotoRow[]> {
  return db
    .select()
    .from(photos)
    .where(and(eq(photos.userId, userId), eq(photos.status, 'sent')))
    .orderBy(desc(photos.createdAt))
    .limit(limit);
}

export type PhotoAnalysisRow = { photoId: string; question: string; answer: string; createdAt: Date };

// All analyses for the given photos, newest-first. Per-photo cap + char budget are
// applied by the context renderer, not here — the data set is small (bounded by the
// PHOTOS_INDEX photo window).
export async function listAnalysesForPhotos(photoIds: string[]): Promise<PhotoAnalysisRow[]> {
  const valid = photoIds.filter((id) => PHOTO_ID_RE.test(id));
  if (valid.length === 0) return [];
  return db
    .select({
      photoId: photoAnalysis.photoId,
      question: photoAnalysis.question,
      answer: photoAnalysis.answer,
      createdAt: photoAnalysis.createdAt,
    })
    .from(photoAnalysis)
    .where(inArray(photoAnalysis.photoId, valid))
    .orderBy(desc(photoAnalysis.createdAt));
}

// Persist one pass-2 analysis row per photo. photoIds are already user-scoped by the
// caller (it filtered to owned 'sent' photos); FK integrity is on photo_id.
export async function insertPhotoAnalysis(args: {
  photoIds: string[];
  question: string;
  answer: string;
  model: string;
}): Promise<void> {
  const valid = args.photoIds.filter((id) => PHOTO_ID_RE.test(id));
  if (valid.length === 0) return;
  await db.insert(photoAnalysis).values(
    valid.map((photoId) => ({
      photoId,
      question: args.question,
      answer: args.answer,
      model: args.model,
    })),
  );
}
