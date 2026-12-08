import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { extForMime, PHOTO_ID_RE } from './validate';

// Same DATA_ROOT layout as the KB: photos live at /users/{uid}/photos/ next to kb/.
export function photosDir(dataRoot: string, userId: string): string {
  return path.join(dataRoot, 'users', userId, 'photos');
}

// Photo ids are server-generated uuids, but validate anyway so a corrupted DB row
// can never produce a path outside the user's photos dir.
export function photoAbsPath(dataRoot: string, userId: string, photoId: string, mime: string): string {
  if (!PHOTO_ID_RE.test(photoId)) throw new Error(`invalid photo id: ${photoId}`);
  const ext = extForMime(mime);
  if (!ext) throw new Error(`unsupported photo mime: ${mime}`);
  return path.join(photosDir(dataRoot, userId), `${photoId}.${ext}`);
}

export async function writePhotoFile(
  dataRoot: string,
  userId: string,
  photoId: string,
  mime: string,
  data: Buffer,
): Promise<void> {
  const abs = photoAbsPath(dataRoot, userId, photoId, mime);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, data);
}

export async function readPhotoFile(
  dataRoot: string,
  userId: string,
  photoId: string,
  mime: string,
): Promise<Buffer | null> {
  try {
    return await readFile(photoAbsPath(dataRoot, userId, photoId, mime));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

export async function deletePhotoFile(
  dataRoot: string,
  userId: string,
  photoId: string,
  mime: string,
): Promise<void> {
  try {
    await rm(photoAbsPath(dataRoot, userId, photoId, mime));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}
