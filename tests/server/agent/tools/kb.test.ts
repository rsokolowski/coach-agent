import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/kb/fs', () => ({
  readKbFile: vi.fn(),
  writeKbFile: vi.fn(),
  deleteKbFile: vi.fn(),
  getDataRoot: vi.fn(() => '/tmp/kb-test'),
}));

import { readKbFile, writeKbFile, deleteKbFile } from '@/server/kb/fs';
import { kbReadTool, kbWriteTool, kbDeleteTool } from '@/server/agent/tools/kb';

beforeEach(() => {
  vi.mocked(readKbFile).mockReset();
  vi.mocked(writeKbFile).mockReset();
  vi.mocked(deleteKbFile).mockReset();
});

describe('kb_read', () => {
  it('returns description + content', async () => {
    vi.mocked(readKbFile).mockResolvedValueOnce({ description: 'd', content: '# c' });
    const r = await kbReadTool.execute({ path: 'a.md' }, { userId: 'u1', invocationContext: 'chat' });
    expect(r).toEqual({ description: 'd', content: '# c' });
  });

  it('rejects empty path', async () => {
    await expect(kbReadTool.execute({}, { userId: 'u1', invocationContext: 'chat' })).rejects.toThrow();
  });
});

describe('kb_write', () => {
  it('forwards description and content to writeKbFile', async () => {
    await kbWriteTool.execute(
      { path: 'sub/a.md', description: 'd', content: 'body' },
      { userId: 'u1', invocationContext: 'chat' },
    );
    expect(writeKbFile).toHaveBeenCalledWith('/tmp/kb-test', 'u1', 'sub/a.md', 'd', 'body');
  });

  it('enforces description length cap (<= 400 chars)', async () => {
    await expect(
      kbWriteTool.execute(
        { path: 'a.md', description: 'x'.repeat(401), content: 'b' },
        { userId: 'u1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow(/400/);
  });
});

describe('kb_delete', () => {
  it('forwards to deleteKbFile', async () => {
    await kbDeleteTool.execute({ path: 'a.md' }, { userId: 'u1', invocationContext: 'chat' });
    expect(deleteKbFile).toHaveBeenCalledWith('/tmp/kb-test', 'u1', 'a.md');
  });
});
