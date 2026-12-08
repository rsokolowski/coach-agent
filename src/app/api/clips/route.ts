import { auth } from '@/server/auth';
import { getActiveGoal } from '@/server/db/queries';
import { getDataRoot } from '@/server/kb/fs';
import { clipAbsPath, deleteClipFile, probeDurationSec, writeClipFile } from '@/server/clips/fs';
import { deleteDraftClip, insertDraftClip, reapStaleDraftClips, setClipDuration } from '@/server/clips/store';
import { MAX_CLIP_BYTES, MAX_CLIP_DURATION_SEC, sniffClipMime } from '@/server/clips/validate';
import { isEmailAllowed } from '@/server/allowlist';
import { rateLimit } from '@/server/ratelimit';
import { jsonError } from '@/lib/api-errors';
import { log } from '@/server/log';

export const runtime = 'nodejs';

// Client-reported dimensions are advisory (display only); clamp to something sane.
function advisoryDim(v: FormDataEntryValue | null): number | null {
  const n = typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 10_000 ? Math.round(n) : null;
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;

  // This route is excluded from the middleware gate so a 100 MB upload bypasses the Next 16
  // proxy's ~10 MB request-body buffer (which only applies to middleware-matched paths). Re-run
  // the two checks middleware would have done: allowlist revocation, then a per-user upload
  // throttle (the one upload-family route that previously lacked one — each upload buffers the
  // whole body + spawns ffprobe, so it needs the backstop its siblings already have).
  if (!(await isEmailAllowed(session.user.email)))
    return jsonError(403, 'Forbidden', { code: 'forbidden' });
  if (!rateLimit(`clips:${userId}`, { limit: 5, windowMs: 60_000 }))
    return jsonError(429, 'Too Many Requests', { code: 'rate_limited' });

  // req.formData() buffers the whole body before file.size is ever consulted —
  // reject obviously-oversized requests from the header first. Chunked requests
  // without the header still get the post-parse size check below.
  const contentLength = Number(req.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_CLIP_BYTES + 256 * 1024) {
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
  if (file.size > MAX_CLIP_BYTES) return jsonError(400, 'file too large', { code: 'too_large' });

  const data = Buffer.from(await file.arrayBuffer());
  const mime = sniffClipMime(data);
  if (!mime) return jsonError(400, 'unsupported video format', { code: 'bad_type' });

  // Insert the draft row FIRST (status 'draft', null duration — ffprobe needs a file path,
  // and the row must precede the file so a write failure can't strand an unreferenced file).
  const active = await getActiveGoal(userId);
  const id = await insertDraftClip({
    userId,
    goalId: active?.id ?? null,
    mime,
    bytes: data.byteLength,
    durationSec: null,
    width: advisoryDim(form.get('width')),
    height: advisoryDim(form.get('height')),
  });
  await writeClipFile(getDataRoot(), userId, id, mime, data);

  // Real server-side duration cap via ffprobe (the client value is advisory only). An
  // un-probeable file can't be capped → reject it rather than trust the client.
  const durationSec = await probeDurationSec(clipAbsPath(getDataRoot(), userId, id, mime));
  if (durationSec === null) {
    await deleteClipFile(getDataRoot(), userId, id, mime);
    await deleteDraftClip(userId, id);
    return jsonError(400, 'could not read clip duration', { code: 'bad_duration' });
  }
  if (durationSec > MAX_CLIP_DURATION_SEC) {
    await deleteClipFile(getDataRoot(), userId, id, mime);
    await deleteDraftClip(userId, id);
    return jsonError(400, 'clip too long', { code: 'too_long' });
  }
  // Persist the true ffprobe duration on the row.
  await setClipDuration({ userId, clipId: id, durationSec });

  // Opportunistic cleanup of abandoned drafts; never fail the upload over it.
  try {
    const stale = await reapStaleDraftClips(userId);
    for (const c of stale) {
      try {
        await deleteClipFile(getDataRoot(), userId, c.id, c.mime);
      } catch (e) {
        log.warn({ err: e, userId, clipId: c.id }, 'stale clip draft file delete failed');
      }
    }
  } catch (e) {
    log.warn({ err: e, userId }, 'clip draft reap failed');
  }

  return Response.json({ id });
}
