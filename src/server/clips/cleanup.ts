import { and, eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { clips, photos } from '@/server/db/schema';
import { getDataRoot } from '@/server/kb/fs';
import { deleteClipFile } from '@/server/clips/fs';
import { deletePhotoFile } from '@/server/photos/fs';
import { deleteGeminiFile } from '@/server/clips/files-api';
import { log } from '@/server/log';

// Delete a clip the user owns + its extracted highlight frames (the source_clip_id
// photos: rows + files) + its live Gemini file. Best-effort on files; the rows are
// the source of truth. Highlight frames are NOT cascaded (source_clip_id is not FK'd
// to clips — frames outlive the clip on account deletion via the user_id cascade), so
// remove them explicitly here. The clip_analysis rows DO cascade off the clips row.
export async function deleteClipAndFrames(userId: string, clipId: string): Promise<void> {
  const [clip] = await db
    .select()
    .from(clips)
    .where(and(eq(clips.id, clipId), eq(clips.userId, userId)));
  if (!clip) return;

  const frames = await db
    .select()
    .from(photos)
    .where(and(eq(photos.userId, userId), eq(photos.sourceClipId, clipId)));
  for (const f of frames) {
    try {
      await deletePhotoFile(getDataRoot(), userId, f.id, f.mime);
    } catch (e) {
      log.warn({ e, photoId: f.id, clipId }, 'frame file delete failed');
    }
  }
  await db.delete(photos).where(and(eq(photos.userId, userId), eq(photos.sourceClipId, clipId)));

  if (clip.geminiFileName) await deleteGeminiFile(clip.geminiFileName);

  await db.delete(clips).where(and(eq(clips.id, clipId), eq(clips.userId, userId)));
  try {
    await deleteClipFile(getDataRoot(), userId, clip.id, clip.mime);
  } catch (e) {
    log.warn({ e, clipId }, 'clip file delete failed');
  }
}
