import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  deletePhotoFile,
  photoAbsPath,
  readPhotoFile,
  writePhotoFile,
} from '@/server/photos/fs';

const UID = 'user-1';
const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'photos-test-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('photoAbsPath', () => {
  it('builds {root}/users/{uid}/photos/{id}.{ext}', () => {
    expect(photoAbsPath(root, UID, PID, 'image/jpeg')).toBe(
      path.join(root, 'users', UID, 'photos', `${PID}.jpg`),
    );
    expect(photoAbsPath(root, UID, PID, 'image/webp').endsWith('.webp')).toBe(true);
  });

  it('rejects non-uuid ids (path traversal can never reach the fs)', () => {
    expect(() => photoAbsPath(root, UID, '../../etc/passwd', 'image/jpeg')).toThrow(/invalid photo id/);
    expect(() => photoAbsPath(root, UID, 'abc', 'image/jpeg')).toThrow(/invalid photo id/);
  });

  it('rejects unsupported mimes', () => {
    expect(() => photoAbsPath(root, UID, PID, 'image/gif')).toThrow(/unsupported photo mime/);
  });
});

describe('write / read / delete round-trip', () => {
  it('writes, reads back identical bytes, deletes', async () => {
    const data = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    await writePhotoFile(root, UID, PID, 'image/jpeg', data);
    const back = await readPhotoFile(root, UID, PID, 'image/jpeg');
    expect(back).not.toBeNull();
    expect(Buffer.compare(back!, data)).toBe(0);
    await deletePhotoFile(root, UID, PID, 'image/jpeg');
    expect(await readPhotoFile(root, UID, PID, 'image/jpeg')).toBeNull();
  });

  it('readPhotoFile returns null for a missing file; delete of missing is a no-op', async () => {
    expect(await readPhotoFile(root, UID, PID, 'image/png')).toBeNull();
    await expect(deletePhotoFile(root, UID, PID, 'image/png')).resolves.toBeUndefined();
  });
});
