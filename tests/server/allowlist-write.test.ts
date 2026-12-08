import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@/server/log', () => ({
  log: { warn: vi.fn(), error: vi.fn() },
}));

let filePath: string;

// Fresh module per test: addEmailToAllowlist resets the module-level mtime cache, and we want
// each test isolated from the others' file state. vi.resetModules() also re-imports the config
// module, so set the override on the fresh instance before importing allowlist.
async function load(allowedEmailsFile: string | null) {
  vi.resetModules();
  const { __setConfigForTests } = await import('@/server/config');
  const { testConfig } = await import('../helpers/config');
  __setConfigForTests(testConfig({ auth: { allowedEmailsFile } }));
  return import('@/server/allowlist');
}

beforeEach(() => {
  filePath = join(tmpdir(), `allowlist-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(filePath, { force: true });
});

describe('addEmailToAllowlist', () => {
  it('returns {added:false} and writes nothing when the allowlist file is unset', async () => {
    const { addEmailToAllowlist } = await load(null);
    expect(await addEmailToAllowlist('new@x.com')).toEqual({ added: false });
  });

  it('creates the file and appends when it does not exist', async () => {
    const { addEmailToAllowlist } = await load(filePath);
    expect(await addEmailToAllowlist('new@x.com')).toEqual({ added: true });
    expect(await readFile(filePath, 'utf8')).toBe('new@x.com\n');
  });

  it('appends a trailing newline when the existing file lacks one', async () => {
    await writeFile(filePath, 'first@x.com', 'utf8'); // no trailing newline
    const { addEmailToAllowlist } = await load(filePath);
    expect(await addEmailToAllowlist('second@x.com')).toEqual({ added: true });
    expect(await readFile(filePath, 'utf8')).toBe('first@x.com\nsecond@x.com\n');
  });

  it('does not duplicate an email already present', async () => {
    await writeFile(filePath, 'dup@x.com\n', 'utf8');
    const { addEmailToAllowlist } = await load(filePath);
    expect(await addEmailToAllowlist('dup@x.com')).toEqual({ added: false });
    expect(await readFile(filePath, 'utf8')).toBe('dup@x.com\n');
  });

  it('dedups against a Gmail canonical variant already on the list', async () => {
    await writeFile(filePath, 'alicesmith@gmail.com\n', 'utf8');
    const { addEmailToAllowlist } = await load(filePath);
    // dotted + tag variant canonicalizes to the same mailbox → no append.
    expect(await addEmailToAllowlist('alice.smith+fit@gmail.com')).toEqual({ added: false });
    expect(await readFile(filePath, 'utf8')).toBe('alicesmith@gmail.com\n');
  });

  it('ignores comments and blank lines when deduping but preserves them on write', async () => {
    await writeFile(filePath, '# header\n\nalice@x.com\n', 'utf8');
    const { addEmailToAllowlist } = await load(filePath);
    expect(await addEmailToAllowlist('bob@x.com')).toEqual({ added: true });
    expect(await readFile(filePath, 'utf8')).toBe('# header\n\nalice@x.com\nbob@x.com\n');
  });

  it('refuses to write an email with an embedded newline (no injected allowlist line)', async () => {
    await writeFile(filePath, 'safe@x.com\n', 'utf8');
    const { addEmailToAllowlist } = await load(filePath);
    await expect(addEmailToAllowlist('a@b.com\nattacker@evil.com')).rejects.toThrow(/malformed/);
    // File is untouched — the injected second line never lands.
    expect(await readFile(filePath, 'utf8')).toBe('safe@x.com\n');
  });

  it('stores the email as typed (trimmed), not the canonical form', async () => {
    const { addEmailToAllowlist } = await load(filePath);
    await addEmailToAllowlist('  John.Doe@example.com  ');
    expect(await readFile(filePath, 'utf8')).toBe('John.Doe@example.com\n');
  });
});
