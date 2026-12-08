import { z } from 'zod';
import { auth } from '@/server/auth';
import { getDataRoot } from '@/server/kb/fs';
import { deletePhotoFile, readPhotoFile } from '@/server/photos/fs';
import { deleteDraftPhoto, getOwnedPhotos } from '@/server/photos/store';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return jsonError(404, 'Not found', { code: 'not_found' });

  const [photo] = await getOwnedPhotos(session.user.id, [id]);
  if (!photo) return jsonError(404, 'Not found', { code: 'not_found' });
  const data = await readPhotoFile(getDataRoot(), session.user.id, photo.id, photo.mime);
  if (!data) return jsonError(404, 'Not found', { code: 'not_found' });

  return new Response(new Uint8Array(data), {
    headers: {
      'Content-Type': photo.mime,
      'Content-Length': String(data.byteLength),
      // A photo's content never changes for a given id.
      'Cache-Control': 'private, max-age=31536000, immutable',
      // The sniffer validates magic-byte prefixes only; never let a polyglot file
      // (e.g. JPEG header + HTML body) be content-sniffed away from its stored mime.
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function DELETE(_req: Request, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return jsonError(404, 'Not found', { code: 'not_found' });

  const deleted = await deleteDraftPhoto(session.user.id, id);
  if (!deleted) return jsonError(404, 'Not found', { code: 'not_found' });
  await deletePhotoFile(getDataRoot(), session.user.id, deleted.id, deleted.mime);
  return Response.json({ ok: true });
}
