import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import { users } from '@/server/db/schema';

// Module-boundary mocks (project convention: no real DB, no real fs).
const calls: string[] = [];
let deletedTable: unknown = null;
let whereCalls = 0;
let whereCond: unknown;

vi.mock('@/server/db/client', () => ({
  db: {
    delete: (table: unknown) => {
      deletedTable = table;
      calls.push('db.delete');
      return {
        where: (cond: unknown) => {
          whereCalls += 1;
          whereCond = cond;
          return Promise.resolve();
        },
      };
    },
  },
}));

let rmShouldThrow = false;
let rmArgs: { path: unknown; opts: unknown } | null = null;
vi.mock('node:fs/promises', () => {
  const rm = (p: unknown, opts: unknown) => {
    calls.push('fs.rm');
    rmArgs = { path: p, opts };
    return rmShouldThrow ? Promise.reject(new Error('EACCES')) : Promise.resolve();
  };
  return { rm, default: { rm } };
});

vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/data' }));
vi.mock('@/server/log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { deleteUserAccount } from '@/server/account/delete';

// Walk a drizzle SQL condition to assert what it actually targets — so a regression
// that deletes by the wrong column or a hardcoded id is caught at the unit level
// (not only by the e2e happy path). eq(users.id, x) exposes the column's `name` and
// the bound param's `value` somewhere in its node tree.
function condColumns(cond: unknown): string[] {
  const names: string[] = [];
  const seen = new Set<unknown>();
  const walk = (o: unknown, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 6 || seen.has(o)) return;
    seen.add(o);
    const rec = o as Record<string, unknown>;
    if (typeof rec.name === 'string') names.push(rec.name);
    for (const k of Object.keys(rec)) walk(rec[k], depth + 1);
  };
  walk(cond, 0);
  return names;
}
function condHasValue(cond: unknown, value: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (o: unknown, depth: number): boolean => {
    if (!o || typeof o !== 'object' || depth > 6 || seen.has(o)) return false;
    seen.add(o);
    const rec = o as Record<string, unknown>;
    if ('value' in rec && rec.value === value) return true;
    return Object.keys(rec).some((k) => walk(rec[k], depth + 1));
  };
  return walk(cond, 0);
}

beforeEach(() => {
  calls.length = 0;
  deletedTable = null;
  whereCalls = 0;
  whereCond = undefined;
  rmShouldThrow = false;
  rmArgs = null;
});

describe('deleteUserAccount', () => {
  it('deletes from users targeting users.id = the given id, exactly once', async () => {
    await deleteUserAccount('u1');
    expect(deletedTable).toBe(users);
    expect(calls.filter((c) => c === 'db.delete')).toHaveLength(1);
    expect(whereCalls).toBe(1);
    // Pin the condition to users.id = 'u1', not a wrong column or a hardcoded id.
    expect(condColumns(whereCond)).toContain('id');
    expect(condHasValue(whereCond, 'u1')).toBe(true);
  });

  it('removes the on-disk user data dir recursively and forcefully', async () => {
    await deleteUserAccount('u1');
    expect(rmArgs?.path).toBe(path.join('/data', 'users', 'u1'));
    expect(rmArgs?.opts).toEqual({ recursive: true, force: true });
  });

  it('deletes the DB row before touching the filesystem', async () => {
    await deleteUserAccount('u1');
    expect(calls).toEqual(['db.delete', 'fs.rm']);
  });

  it('swallows filesystem removal failures (the row is already gone)', async () => {
    rmShouldThrow = true;
    await expect(deleteUserAccount('u1')).resolves.toBeUndefined();
    expect(calls).toEqual(['db.delete', 'fs.rm']);
  });

  it('rejects an empty userId before touching the db or fs', async () => {
    await expect(deleteUserAccount('')).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it.each(['a/b', '..\\x', '../etc', '..', '.'])(
    'rejects a path-traversal userId %j before touching the db or fs',
    async (bad) => {
      await expect(deleteUserAccount(bad)).rejects.toThrow();
      expect(calls).toEqual([]);
    },
  );
});
