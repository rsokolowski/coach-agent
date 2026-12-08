import { z } from 'zod';
import { auth } from '@/server/auth';
import { getDataRoot } from '@/server/kb/fs';
import { deleteClipFile, readClipFile } from '@/server/clips/fs';
import { deleteDraftClip, getOwnedClips } from '@/server/clips/store';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

const BASE_HEADERS = {
  // A clip's content never changes for a given id.
  'Cache-Control': 'private, max-age=31536000, immutable',
  // The sniffer validates magic-byte prefixes only; never let a polyglot file be
  // content-sniffed away from its stored mime.
  'X-Content-Type-Options': 'nosniff',
  'Accept-Ranges': 'bytes',
} as const;

type RangeResult =
  | { kind: 'none' } // absent or unparseable header → serve the full body
  | { kind: 'unsatisfiable' } // valid syntax but out of bounds → 416
  | { kind: 'range'; start: number; end: number };

// "bytes=start-end" (end optional). A missing/malformed header is treated as no Range
// (full body); a well-formed but out-of-bounds range is unsatisfiable (RFC 7233 → 416).
function parseRange(header: string | null, size: number): RangeResult {
  if (!header) return { kind: 'none' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return { kind: 'none' };
  const start = m[1] ? Number(m[1]) : 0;
  const end = m[2] ? Number(m[2]) : size - 1;
  if (Number.isNaN(start) || Number.isNaN(end) || start > end) return { kind: 'none' };
  if (start >= size) return { kind: 'unsatisfiable' };
  return { kind: 'range', start, end: Math.min(end, size - 1) };
}

export async function GET(req: Request, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return jsonError(404, 'Not found', { code: 'not_found' });

  const [clip] = await getOwnedClips(session.user.id, [id]);
  if (!clip) return jsonError(404, 'Not found', { code: 'not_found' });
  const data = await readClipFile(getDataRoot(), session.user.id, clip.id, clip.mime);
  if (!data) return jsonError(404, 'Not found', { code: 'not_found' });

  const range = parseRange(req.headers.get('Range'), data.byteLength);
  if (range.kind === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { ...BASE_HEADERS, 'Content-Range': `bytes */${data.byteLength}` },
    });
  }
  if (range.kind === 'range') {
    const slice = data.subarray(range.start, range.end + 1);
    return new Response(new Uint8Array(slice), {
      status: 206,
      headers: {
        ...BASE_HEADERS,
        'Content-Type': clip.mime,
        'Content-Length': String(slice.byteLength),
        'Content-Range': `bytes ${range.start}-${range.end}/${data.byteLength}`,
      },
    });
  }
  return new Response(new Uint8Array(data), {
    headers: { ...BASE_HEADERS, 'Content-Type': clip.mime, 'Content-Length': String(data.byteLength) },
  });
}

export async function DELETE(_req: Request, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return jsonError(404, 'Not found', { code: 'not_found' });

  const deleted = await deleteDraftClip(session.user.id, id);
  if (!deleted) return jsonError(404, 'Not found', { code: 'not_found' });
  await deleteClipFile(getDataRoot(), session.user.id, deleted.id, deleted.mime);
  return Response.json({ ok: true });
}
