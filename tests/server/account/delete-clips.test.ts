import { describe, it, expect, vi, beforeEach } from 'vitest';

// Module-boundary mocks (project convention: no real DB, no real fs, no network).
// This file covers the clip-specific Gemini-file sweep added to deleteUserAccount;
// the column/ordering invariants of the row delete itself live in delete.test.ts.
const calls: string[] = [];

const deleteGeminiFile = vi.fn(async (..._a: unknown[]) => { calls.push('gemini.delete'); });
vi.mock('@/server/clips/files-api', () => ({
  deleteGeminiFile: (...a: unknown[]) => deleteGeminiFile(...a),
}));

let handles: { geminiFileName: string }[] = [{ geminiFileName: 'files/abc' }];
const listHandles = vi.fn(async (..._a: unknown[]) => handles);
vi.mock('@/server/clips/store', () => ({
  listClipGeminiHandles: (...a: unknown[]) => listHandles(...a),
}));

vi.mock('@/server/db/client', () => ({
  db: { delete: () => ({ where: () => { calls.push('db.delete'); return Promise.resolve(); } }) },
}));

vi.mock('node:fs/promises', () => {
  const rm = vi.fn(async () => { calls.push('fs.rm'); });
  return { rm, default: { rm } };
});

vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/data' }));
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }));

import { deleteUserAccount } from '@/server/account/delete';

beforeEach(() => {
  calls.length = 0;
  deleteGeminiFile.mockClear();
  listHandles.mockClear();
  warn.mockClear();
  handles = [{ geminiFileName: 'files/abc' }];
});

describe('deleteUserAccount clip cleanup', () => {
  it('best-effort deletes every live Gemini file for the user', async () => {
    handles = [{ geminiFileName: 'files/abc' }, { geminiFileName: 'files/def' }];
    await deleteUserAccount('u1');
    expect(listHandles).toHaveBeenCalledWith('u1');
    expect(deleteGeminiFile).toHaveBeenCalledWith('files/abc');
    expect(deleteGeminiFile).toHaveBeenCalledWith('files/def');
  });

  it('sweeps the Gemini files BEFORE the row delete cascades the handles away', async () => {
    await deleteUserAccount('u1');
    // gemini.delete must precede db.delete (after the cascade we lose the handles).
    expect(calls.indexOf('gemini.delete')).toBeLessThan(calls.indexOf('db.delete'));
  });

  it('does not throw when listing handles fails — deletion still proceeds', async () => {
    listHandles.mockRejectedValueOnce(new Error('db down'));
    await expect(deleteUserAccount('u1')).resolves.toBeUndefined();
    expect(deleteGeminiFile).not.toHaveBeenCalled();
    expect(calls).toContain('db.delete');
    expect(warn).toHaveBeenCalled();
  });

  it('does not throw when the Gemini sweep raises — the row delete still runs', async () => {
    // deleteGeminiFile is best-effort internally, but harden the caller too: an
    // unexpected throw must not abort the account deletion.
    handles = [{ geminiFileName: 'files/abc' }, { geminiFileName: 'files/def' }];
    deleteGeminiFile.mockRejectedValueOnce(new Error('gemini 500'));
    await expect(deleteUserAccount('u1')).resolves.toBeUndefined();
    expect(calls).toContain('db.delete');
    expect(warn).toHaveBeenCalled();
  });

  it('skips the sweep cleanly when the user has no cached clip files', async () => {
    handles = [];
    await deleteUserAccount('u1');
    expect(deleteGeminiFile).not.toHaveBeenCalled();
    expect(calls).toContain('db.delete');
  });
});
