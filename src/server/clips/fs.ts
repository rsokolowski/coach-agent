import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { extForClipMime, CLIP_ID_RE } from './validate';

const execFileAsync = promisify(execFile);

// Clips live at /users/{uid}/clips/ next to photos/ and kb/.
export function clipsDir(dataRoot: string, userId: string): string {
  return path.join(dataRoot, 'users', userId, 'clips');
}

// Clip ids are server-generated uuids, but validate anyway so a corrupted DB row can
// never produce a path outside the user's clips dir (same discipline as photos/fs.ts).
export function clipAbsPath(dataRoot: string, userId: string, clipId: string, mime: string): string {
  if (!CLIP_ID_RE.test(clipId)) throw new Error(`invalid clip id: ${clipId}`);
  const ext = extForClipMime(mime);
  if (!ext) throw new Error(`unsupported clip mime: ${mime}`);
  return path.join(clipsDir(dataRoot, userId), `${clipId}.${ext}`);
}

export async function writeClipFile(
  dataRoot: string, userId: string, clipId: string, mime: string, data: Buffer,
): Promise<void> {
  const abs = clipAbsPath(dataRoot, userId, clipId, mime);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, data);
}

export async function readClipFile(
  dataRoot: string, userId: string, clipId: string, mime: string,
): Promise<Buffer | null> {
  try {
    return await readFile(clipAbsPath(dataRoot, userId, clipId, mime));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

export async function deleteClipFile(
  dataRoot: string, userId: string, clipId: string, mime: string,
): Promise<void> {
  try {
    await rm(clipAbsPath(dataRoot, userId, clipId, mime));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}

// Read the true container duration via ffprobe (the client value is advisory only). Whole
// seconds, rounded up so a 23.81s clip caps as 24s. Returns null on any ffprobe/parse
// failure — the caller decides how to degrade (the upload route rejects on null, since an
// un-probeable file can't be duration-capped).
export async function probeDurationSec(absPath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      absPath,
    ]);
    const n = Number(String(stdout).trim());
    return Number.isFinite(n) && n > 0 ? Math.ceil(n) : null;
  } catch {
    return null;
  }
}
