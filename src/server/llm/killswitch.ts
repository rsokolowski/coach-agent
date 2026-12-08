import { statSync, writeFileSync, rmSync } from 'node:fs';
import { getConfig } from '@/server/config';

// Emergency hard stop: if the configured kill-switch file exists, all LLM work is refused — hot,
// no redeploy. A ~5s wall-clock TTL cache (not mtime) keeps the stat off the per-call
// hot path; the kill takes effect within TTL_MS of touching the file.
// Fail direction: missing file = allowed; UNREADABLE (permission/IO error) = KILLED.
let cached: { exists: boolean; checkedMs: number } | null = null;
const TTL_MS = 5_000;

export function isLlmKilled(nowMs = Date.now()): boolean {
  const path = killSwitchPath();
  if (!path) return false; // feature disabled
  if (cached && nowMs - cached.checkedMs < TTL_MS) return cached.exists;
  let exists: boolean;
  try {
    statSync(path);
    exists = true;
  } catch (e) {
    // ENOENT = file genuinely absent → allowed. Anything else (EACCES, EIO) → fail closed.
    exists = (e as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
  cached = { exists, checkedMs: nowMs };
  return exists;
}

// Test-only: drop the TTL cache between cases.
export function __resetKillSwitchCache(): void {
  cached = null;
}

// Resolved kill-switch file path, or null when the feature isn't configured.
export function killSwitchPath(): string | null {
  return getConfig().budgets.killSwitchFile;
}

// Fresh, UNCACHED read of the current state — for the admin UI, which must show the true
// state rather than the ~5s TTL-cached value the hot path (isLlmKilled) uses.
export function isKillSwitchActiveNow(): boolean {
  const path = killSwitchPath();
  if (!path) return false;
  try {
    statSync(path);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code !== 'ENOENT'; // fail-closed, mirrors isLlmKilled
  }
}

// Admin toggle: create or remove the kill-switch file, then drop the TTL cache so the change is
// visible to the hot path immediately (same process). Throws when the feature isn't configured.
export function setKillSwitch(on: boolean): void {
  const path = killSwitchPath();
  if (!path) throw new Error('kill-switch file is not configured (budgets.killSwitchFile)');
  // The file's parent dir must pre-exist (prod: /data, a mounted volume) — writeFileSync won't mkdir.
  if (on) writeFileSync(path, `halted ${new Date().toISOString()}\n`);
  else rmSync(path, { force: true });
  __resetKillSwitchCache();
}
