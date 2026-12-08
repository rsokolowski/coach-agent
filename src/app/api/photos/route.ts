import { auth } from '@/server/auth';
import { getActiveGoal } from '@/server/db/queries';
import { getDataRoot } from '@/server/kb/fs';
import { deletePhotoFile, writePhotoFile } from '@/server/photos/fs';
import { getUserPhotoBytes, insertDraftPhoto, reapStaleDrafts } from '@/server/photos/store';
import { MAX_PHOTO_BYTES, maxPhotoBytesPerUser, sniffImageMime } from '@/server/photos/validate';
import { jsonError } from '@/lib/api-errors';
import { rateLimit } from '@/server/ratelimit';
import { log } from '@/server/log';

export const runtime = 'nodejs';

// Client-reported dimensions are advisory (display only); clamp to something sane.
function advisoryDim(v: FormDataEntryValue | null): number {
  const n = typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 10_000 ? Math.round(n) : 0;
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;
  if (!rateLimit(`photos:${userId}`, { limit: 20, windowMs: 60_000 }))
    return jsonError(429, 'Too Many Requests', { code: 'rate_limited' });

  // req.formData() buffers the whole body before file.size is ever consulted —
  // reject obviously-oversized requests from the header first. Chunked requests
  // without the header still get the post-parse size check below.
  const contentLength = Number(req.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_PHOTO_BYTES + 64 * 1024) {
    return jsonError(413, 'file too large', { code: 'too_large' });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonError(400, 'expected multipart form data', { code: 'bad_form' });
  }
  const file = form.get('file');
  if (!(file instanceof Blob)) return jsonError(400, 'file field is required', { code: 'missing_file' });
  if (file.size > MAX_PHOTO_BYTES) return jsonError(400, 'file too large', { code: 'too_large' });

  const data = Buffer.from(await file.arrayBuffer());
  const mime = sniffImageMime(data);
  if (!mime) return jsonError(400, 'unsupported image format', { code: 'bad_type' });

  const cap = maxPhotoBytesPerUser();
  // Intentionally read-then-write (not transactional): concurrent uploads can marginally
  // overshoot the cap. It's a cost backstop bounded by the per-user rate limit above, not
  // a hard storage boundary.
  if (cap > 0 && (await getUserPhotoBytes(userId)) + data.byteLength > cap) {
    return jsonError(413, 'storage quota exceeded', { code: 'quota_exceeded' });
  }

  const active = await getActiveGoal(userId);
  const id = await insertDraftPhoto({
    userId,
    goalId: active?.id ?? null,
    mime,
    width: advisoryDim(form.get('width')),
    height: advisoryDim(form.get('height')),
    bytes: data.byteLength,
  });
  await writePhotoFile(getDataRoot(), userId, id, mime, data);

  // Opportunistic cleanup of abandoned drafts; never fail the upload over it.
  try {
    const stale = await reapStaleDrafts(userId);
    for (const p of stale) {
      try {
        await deletePhotoFile(getDataRoot(), userId, p.id, p.mime);
      } catch (e) {
        log.warn({ err: e, userId, photoId: p.id }, 'stale draft file delete failed');
      }
    }
  } catch (e) {
    log.warn({ err: e, userId }, 'draft photo reap failed');
  }

  return Response.json({ id });
}
