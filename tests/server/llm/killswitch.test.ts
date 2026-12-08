// @vitest-environment node
// Node env: this suite mocks node:fs and exercises pure server code (no DOM).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { statSync, writeFileSync, rmSync } from 'node:fs';
import {
  isLlmKilled,
  isKillSwitchActiveNow,
  setKillSwitch,
  killSwitchPath,
  __resetKillSwitchCache,
} from '@/server/llm/killswitch';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

vi.mock('node:fs', () => ({ statSync: vi.fn(), writeFileSync: vi.fn(), rmSync: vi.fn() }));

const mockStat = vi.mocked(statSync);
const mockWrite = vi.mocked(writeFileSync);
const mockRm = vi.mocked(rmSync);

// Point config.budgets.killSwitchFile at the given path (or null = feature off).
function setKillSwitchFile(path: string | null): void {
  __setConfigForTests(testConfig({ budgets: { killSwitchFile: path } }));
}

beforeEach(() => {
  __resetKillSwitchCache();
  mockStat.mockReset();
  mockWrite.mockReset();
  mockRm.mockReset();
  setKillSwitchFile(null);
});
afterEach(() => {
  __setConfigForTests(null);
});

describe('isLlmKilled', () => {
  it('is disabled (false, no stat) when the kill-switch file is unconfigured', () => {
    expect(isLlmKilled()).toBe(false);
    expect(mockStat).not.toHaveBeenCalled();
  });

  it('treats a missing file (ENOENT) as allowed', () => {
    setKillSwitchFile('/data/kill-switch');
    mockStat.mockImplementation(() => {
      throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
    });
    expect(isLlmKilled()).toBe(false);
    expect(mockStat).toHaveBeenCalledTimes(1);
  });

  it('fails closed (killed) on a non-ENOENT stat error (EACCES)', () => {
    setKillSwitchFile('/data/kill-switch');
    mockStat.mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    expect(isLlmKilled()).toBe(true);
  });

  it('is killed when the file exists (stat succeeds)', () => {
    setKillSwitchFile('/data/kill-switch');
    mockStat.mockReturnValue({} as ReturnType<typeof statSync>);
    expect(isLlmKilled()).toBe(true);
  });

  it('caches the result within the TTL and re-checks after it expires', () => {
    setKillSwitchFile('/data/kill-switch');
    mockStat.mockReturnValue({} as ReturnType<typeof statSync>);

    // Two calls inside the 5s TTL → only one stat.
    expect(isLlmKilled(1000)).toBe(true);
    expect(isLlmKilled(2000)).toBe(true);
    expect(mockStat).toHaveBeenCalledTimes(1);

    // Advancing past the TTL consults the file again.
    expect(isLlmKilled(1000 + 5_000)).toBe(true);
    expect(mockStat).toHaveBeenCalledTimes(2);

    // So does an explicit cache reset.
    __resetKillSwitchCache();
    expect(isLlmKilled(1000 + 5_000)).toBe(true);
    expect(mockStat).toHaveBeenCalledTimes(3);
  });
});

describe('killSwitchPath', () => {
  it('returns null when unconfigured, the configured path when set', () => {
    expect(killSwitchPath()).toBeNull();
    setKillSwitchFile('/data/kill-switch');
    expect(killSwitchPath()).toBe('/data/kill-switch');
  });
});

describe('isKillSwitchActiveNow (fresh, uncached)', () => {
  it('is false (no stat) when unconfigured', () => {
    expect(isKillSwitchActiveNow()).toBe(false);
    expect(mockStat).not.toHaveBeenCalled();
  });

  it('reflects the file: present → true, ENOENT → false, EACCES → fail-closed true', () => {
    setKillSwitchFile('/data/kill-switch');
    mockStat.mockReturnValue({} as ReturnType<typeof statSync>);
    expect(isKillSwitchActiveNow()).toBe(true);
    mockStat.mockImplementation(() => {
      throw Object.assign(new Error('x'), { code: 'ENOENT' });
    });
    expect(isKillSwitchActiveNow()).toBe(false);
    mockStat.mockImplementation(() => {
      throw Object.assign(new Error('x'), { code: 'EACCES' });
    });
    expect(isKillSwitchActiveNow()).toBe(true);
  });
});

describe('setKillSwitch', () => {
  it('throws when unconfigured, writing/removing nothing', () => {
    expect(() => setKillSwitch(true)).toThrow();
    expect(mockWrite).not.toHaveBeenCalled();
    expect(mockRm).not.toHaveBeenCalled();
  });

  it('on=false removes the file and invalidates the cache; on=true writes it', () => {
    setKillSwitchFile('/data/kill-switch');

    // Prime the TTL cache to "killed", then prove the toggle invalidates it.
    mockStat.mockReturnValue({} as ReturnType<typeof statSync>);
    expect(isLlmKilled(1000)).toBe(true);

    setKillSwitch(false);
    expect(mockRm).toHaveBeenCalledWith('/data/kill-switch', { force: true });

    // Cache was dropped → the next read re-stats; now ENOENT → no longer killed.
    mockStat.mockImplementation(() => {
      throw Object.assign(new Error('x'), { code: 'ENOENT' });
    });
    expect(isLlmKilled(1000)).toBe(false);

    setKillSwitch(true);
    expect(mockWrite).toHaveBeenCalledTimes(1);
    expect(mockWrite.mock.calls[0]?.[0]).toBe('/data/kill-switch');
  });
});
