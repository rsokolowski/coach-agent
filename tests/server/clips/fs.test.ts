import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const execFileMock = vi.fn();
vi.mock('node:child_process', () => {
  const execFile = (...a: unknown[]) => execFileMock(...a);
  return { execFile, default: { execFile } };
});

import {
  clipAbsPath, writeClipFile, readClipFile, deleteClipFile, probeDurationSec,
} from '@/server/clips/fs';

const UID = 'user-1';
const CID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'clips-test-')); execFileMock.mockReset(); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('clipAbsPath', () => {
  it('builds {root}/users/{uid}/clips/{id}.{ext}', () => {
    expect(clipAbsPath(root, UID, CID, 'video/mp4')).toBe(
      path.join(root, 'users', UID, 'clips', `${CID}.mp4`),
    );
  });
  it('rejects non-uuid ids (no path traversal)', () => {
    expect(() => clipAbsPath(root, UID, '../../etc/passwd', 'video/mp4')).toThrow(/invalid clip id/);
  });
  it('rejects unsupported mimes', () => {
    expect(() => clipAbsPath(root, UID, CID, 'video/avi')).toThrow(/unsupported clip mime/);
  });
});

describe('write/read/delete round-trip', () => {
  it('writes, reads identical bytes, deletes', async () => {
    const data = Buffer.from([0x00, 0x00, 0x00, 0x18, 1, 2, 3]);
    await writeClipFile(root, UID, CID, 'video/mp4', data);
    const back = await readClipFile(root, UID, CID, 'video/mp4');
    expect(back && Buffer.compare(back, data)).toBe(0);
    await deleteClipFile(root, UID, CID, 'video/mp4');
    expect(await readClipFile(root, UID, CID, 'video/mp4')).toBeNull();
  });
});

describe('probeDurationSec', () => {
  it('parses ffprobe stdout into whole seconds', async () => {
    execFileMock.mockImplementation((_cmd, _args, cb: (e: unknown, r: { stdout: string }) => void) =>
      cb(null, { stdout: '23.81\n' }),
    );
    expect(await probeDurationSec('/x/clip.mp4')).toBe(24);
  });
  it('returns null when ffprobe errors', async () => {
    execFileMock.mockImplementation((_cmd, _args, cb: (e: unknown) => void) => cb(new Error('boom')));
    expect(await probeDurationSec('/x/clip.mp4')).toBeNull();
  });
  it('returns null on unparseable stdout', async () => {
    execFileMock.mockImplementation((_cmd, _args, cb: (e: unknown, r: { stdout: string }) => void) =>
      cb(null, { stdout: 'N/A\n' }),
    );
    expect(await probeDurationSec('/x/clip.mp4')).toBeNull();
  });
});
