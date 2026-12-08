import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const statMock = vi.fn();
const readFileMock = vi.fn();

vi.mock('node:fs/promises', () => {
  const mod = {
    stat: (...args: unknown[]) => statMock(...args),
    readFile: (...args: unknown[]) => readFileMock(...args),
  };
  return { ...mod, default: mod };
});

vi.mock('@/server/log', () => ({
  log: { warn: vi.fn(), error: vi.fn() },
}));

const FILE = '/data/allowed-emails.txt';

// vi.resetModules() re-imports the config module too, so set the override on the fresh
// instance (before importing allowlist, which captures its own getConfig binding).
async function load(allowedEmailsFile: string | null) {
  // Module-level mtime cache: re-import fresh per test for isolation.
  vi.resetModules();
  const { __setConfigForTests } = await import('@/server/config');
  const { testConfig } = await import('../helpers/config');
  __setConfigForTests(testConfig({ auth: { allowedEmailsFile } }));
  return import('@/server/allowlist');
}

beforeEach(() => {
  statMock.mockReset();
  readFileMock.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('isEmailAllowed', () => {
  it('allows any email when the env var is unset (non-production)', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const { isEmailAllowed } = await load(null);
    expect(await isEmailAllowed('anyone@example.com')).toBe(true);
    expect(statMock).not.toHaveBeenCalled();
  });

  it('denies all when the env var is unset in production (fail closed)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { isEmailAllowed } = await load(null);
    expect(await isEmailAllowed('anyone@example.com')).toBe(false);
    expect(statMock).not.toHaveBeenCalled();
  });

  it('honors comments, blank lines, and case-insensitive membership', async () => {
    statMock.mockResolvedValue({ mtimeMs: 1 });
    readFileMock.mockResolvedValue('# header\n\nAlice@Example.com\n  bob@x.com  \n');
    const { isEmailAllowed } = await load(FILE);
    expect(await isEmailAllowed('alice@example.com')).toBe(true);
    expect(await isEmailAllowed('ALICE@EXAMPLE.COM')).toBe(true);
    expect(await isEmailAllowed('bob@x.com')).toBe(true);
    expect(await isEmailAllowed('# header')).toBe(false);
    expect(await isEmailAllowed('carol@x.com')).toBe(false);
  });

  it('denies all when the file is missing/ENOENT (fail closed)', async () => {
    statMock.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ENOENT' }));
    const { isEmailAllowed } = await load(FILE);
    expect(await isEmailAllowed('alice@example.com')).toBe(false);
  });

  it('denies when readFile fails with no warm cache', async () => {
    statMock.mockResolvedValue({ mtimeMs: 1 });
    readFileMock.mockRejectedValue(Object.assign(new Error('eio'), { code: 'EIO' }));
    const { isEmailAllowed } = await load(FILE);
    expect(await isEmailAllowed('alice@example.com')).toBe(false);
  });

  it('serves the stale set on a transient stat failure with a warm cache', async () => {
    statMock.mockResolvedValue({ mtimeMs: 1 });
    readFileMock.mockResolvedValue('a@x.com\n');
    const { isEmailAllowed } = await load(FILE);
    expect(await isEmailAllowed('a@x.com')).toBe(true); // warms the cache

    statMock.mockRejectedValue(Object.assign(new Error('emfile'), { code: 'EMFILE' }));
    expect(await isEmailAllowed('a@x.com')).toBe(true);
    expect(await isEmailAllowed('carol@x.com')).toBe(false);
  });

  it('re-reads the file when the mtime changes', async () => {
    statMock.mockResolvedValue({ mtimeMs: 1 });
    readFileMock.mockResolvedValue('a@x.com\n');
    const { isEmailAllowed } = await load(FILE);
    expect(await isEmailAllowed('a@x.com')).toBe(true);

    statMock.mockResolvedValue({ mtimeMs: 2 });
    readFileMock.mockResolvedValue('b@x.com\n');
    expect(await isEmailAllowed('a@x.com')).toBe(false);
    expect(await isEmailAllowed('b@x.com')).toBe(true);
  });

  it('does not re-read the file when the mtime is unchanged', async () => {
    statMock.mockResolvedValue({ mtimeMs: 1 });
    readFileMock.mockResolvedValue('a@x.com\n');
    const { isEmailAllowed } = await load(FILE);
    await isEmailAllowed('a@x.com');
    await isEmailAllowed('a@x.com');
    await isEmailAllowed('b@x.com');
    expect(readFileMock).toHaveBeenCalledTimes(1);
  });

  it('denies null/undefined/empty emails when the env var is set', async () => {
    statMock.mockResolvedValue({ mtimeMs: 1 });
    readFileMock.mockResolvedValue('a@x.com\n');
    const { isEmailAllowed } = await load(FILE);
    expect(await isEmailAllowed(null)).toBe(false);
    expect(await isEmailAllowed(undefined)).toBe(false);
    expect(await isEmailAllowed('')).toBe(false);
  });

  describe('Gmail canonicalization (dots and +tags are insignificant)', () => {
    it('matches a dotted Gmail variant against an undotted allowlist entry', async () => {
      statMock.mockResolvedValue({ mtimeMs: 1 });
      readFileMock.mockResolvedValue('alicesmith@gmail.com\n');
      const { isEmailAllowed } = await load(FILE);
      expect(await isEmailAllowed('alice.smith@gmail.com')).toBe(true);
      expect(await isEmailAllowed('a.l.i.c.e.smith@gmail.com')).toBe(true);
    });

    it('matches an undotted Gmail variant against a dotted allowlist entry', async () => {
      statMock.mockResolvedValue({ mtimeMs: 1 });
      readFileMock.mockResolvedValue('alice.smith@gmail.com\n');
      const { isEmailAllowed } = await load(FILE);
      expect(await isEmailAllowed('alicesmith@gmail.com')).toBe(true);
    });

    it('ignores a +tag suffix on Gmail addresses', async () => {
      statMock.mockResolvedValue({ mtimeMs: 1 });
      readFileMock.mockResolvedValue('alicesmith@gmail.com\n');
      const { isEmailAllowed } = await load(FILE);
      expect(await isEmailAllowed('alice.smith+fitness@gmail.com')).toBe(true);
    });

    it('ignores dots and a +tag together on the same Gmail address', async () => {
      statMock.mockResolvedValue({ mtimeMs: 1 });
      readFileMock.mockResolvedValue('alicesmith@gmail.com\n');
      const { isEmailAllowed } = await load(FILE);
      expect(await isEmailAllowed('a.lice.smith+fitness@gmail.com')).toBe(true);
    });

    it('treats googlemail.com as gmail.com (both fold directions)', async () => {
      statMock.mockResolvedValue({ mtimeMs: 1 });
      readFileMock.mockResolvedValue('alice@googlemail.com\nbob@gmail.com\n');
      const { isEmailAllowed } = await load(FILE);
      expect(await isEmailAllowed('al.ice@gmail.com')).toBe(true); // googlemail entry, gmail login
      expect(await isEmailAllowed('b.ob@googlemail.com')).toBe(true); // gmail entry, googlemail login
    });

    it('keeps dots significant for non-Gmail domains', async () => {
      statMock.mockResolvedValue({ mtimeMs: 1 });
      readFileMock.mockResolvedValue('john.doe@example.com\n');
      const { isEmailAllowed } = await load(FILE);
      expect(await isEmailAllowed('john.doe@example.com')).toBe(true);
      expect(await isEmailAllowed('johndoe@example.com')).toBe(false);
    });
  });
});
