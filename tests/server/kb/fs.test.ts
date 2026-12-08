import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildKbIndex,
  deleteKbFile,
  getDataRoot,
  readKbFile,
  writeKbFile,
  walkKb,
  type KbIndexEntry,
} from '@/server/kb/fs';

let dataRoot: string;
const userId = 'u1';

beforeEach(() => {
  dataRoot = mkdtempSync(path.join(tmpdir(), 'kbtest-'));
});

function cleanup() {
  rmSync(dataRoot, { recursive: true, force: true });
}

describe('writeKbFile', () => {
  it('writes a file with frontmatter description', async () => {
    await writeKbFile(dataRoot, userId, 'calisthenics/oac.md', 'progresje OAC', '# OAC\n\nNotatki…');
    const r = await readKbFile(dataRoot, userId, 'calisthenics/oac.md');
    expect(r.description).toBe('progresje OAC');
    expect(r.content).toContain('# OAC');
    cleanup();
  });

  it('rejects path traversal (..)', async () => {
    await expect(writeKbFile(dataRoot, userId, '../../escape.md', 'x', 'y')).rejects.toThrow(/path/i);
    cleanup();
  });

  it('rejects absolute paths', async () => {
    await expect(writeKbFile(dataRoot, userId, '/etc/passwd', 'x', 'y')).rejects.toThrow(/path/i);
    cleanup();
  });

  it('rejects non-.md extensions', async () => {
    await expect(writeKbFile(dataRoot, userId, 'note.txt', 'x', 'y')).rejects.toThrow(/\.md/);
    cleanup();
  });

  it('overwrites an existing file and updates frontmatter description', async () => {
    await writeKbFile(dataRoot, userId, 'a.md', 'first', 'one');
    await writeKbFile(dataRoot, userId, 'a.md', 'second', 'two');
    const r = await readKbFile(dataRoot, userId, 'a.md');
    expect(r.description).toBe('second');
    expect(r.content.trim()).toBe('two');
    cleanup();
  });
});

describe('readKbFile', () => {
  it('throws if file missing', async () => {
    await expect(readKbFile(dataRoot, userId, 'missing.md')).rejects.toThrow(/not found/i);
    cleanup();
  });
});

describe('deleteKbFile', () => {
  it('removes the file', async () => {
    await writeKbFile(dataRoot, userId, 'x.md', 'd', 'body');
    await deleteKbFile(dataRoot, userId, 'x.md');
    await expect(readKbFile(dataRoot, userId, 'x.md')).rejects.toThrow(/not found/i);
    cleanup();
  });

  it('is idempotent on missing files', async () => {
    await expect(deleteKbFile(dataRoot, userId, 'missing.md')).resolves.toBeUndefined();
    cleanup();
  });
});

describe('walkKb + buildKbIndex', () => {
  it('walks nested dirs and returns entries with description', async () => {
    await writeKbFile(dataRoot, userId, 'a.md', 'top-level', 'a');
    await writeKbFile(dataRoot, userId, 'sub/b.md', 'nested', 'b');
    await writeKbFile(dataRoot, userId, 'sub/c.md', 'also nested', 'c');
    const entries = await walkKb(dataRoot, userId);
    expect(entries.map((e) => e.relPath).sort()).toEqual(['a.md', 'sub/b.md', 'sub/c.md']);
    const index: KbIndexEntry[] = await buildKbIndex(dataRoot, userId);
    expect(index.find((e) => e.relPath === 'sub/b.md')?.description).toBe('nested');
    cleanup();
  });

  it('returns empty list when no kb dir exists yet', async () => {
    const entries = await walkKb(dataRoot, 'new-user');
    expect(entries).toEqual([]);
    cleanup();
  });
});

describe('getDataRoot', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns DATA_ROOT when set', () => {
    vi.stubEnv('DATA_ROOT', '/data');
    expect(getDataRoot()).toBe('/data');
  });

  it('throws in production when DATA_ROOT is unset (fail closed)', () => {
    vi.stubEnv('DATA_ROOT', undefined);
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => getDataRoot()).toThrow(/DATA_ROOT/);
  });

  it('falls back to a cwd-local dir outside production', () => {
    vi.stubEnv('DATA_ROOT', undefined);
    vi.stubEnv('NODE_ENV', 'development');
    expect(getDataRoot()).toMatch(/local-data$/);
  });
});
