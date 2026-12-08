import { describe, it, expect, vi, beforeEach } from 'vitest';

let selectRows: unknown[] = [];
const eqCalls: Array<[unknown, unknown]> = [];
const insertValues: unknown[] = [];
let conflictTarget: unknown = null;

vi.mock('@/server/db/client', () => {
  const limit = vi.fn(() => Promise.resolve(selectRows));
  const where = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const onConflictDoNothing = vi.fn((cfg: { target?: unknown }) => {
    conflictTarget = cfg?.target ?? null;
    return Promise.resolve();
  });
  const values = vi.fn((v: unknown) => {
    insertValues.push(v);
    return { onConflictDoNothing };
  });
  const insert = vi.fn(() => ({ values }));
  return { db: { select: vi.fn(() => ({ from })), insert } };
});

vi.mock('drizzle-orm', async () => {
  const actual = await vi.importActual<typeof import('drizzle-orm')>('drizzle-orm');
  return {
    ...actual,
    eq: vi.fn((col: unknown, val: unknown) => {
      eqCalls.push([col, val]);
      return { __op: 'eq', col, val };
    }),
    and: vi.fn((...conds: unknown[]) => ({ __op: 'and', conds })),
  };
});

import { hasAcceptedCurrentTerms, recordTermsAcceptance } from '@/server/db/queries';
import { legalAcceptances } from '@/server/db/schema';
import { TERMS_VERSION } from '@/server/legal';

beforeEach(() => {
  selectRows = [];
  eqCalls.length = 0;
  insertValues.length = 0;
  conflictTarget = null;
});

describe('hasAcceptedCurrentTerms', () => {
  it('returns false when the user has no matching acceptance row', async () => {
    selectRows = [];
    expect(await hasAcceptedCurrentTerms('u1')).toBe(false);
  });

  it('returns true when a row for the current version exists', async () => {
    selectRows = [{ one: 1 }];
    expect(await hasAcceptedCurrentTerms('u1')).toBe(true);
  });

  it('filters by userId AND the current TERMS_VERSION (so a stale-version row cannot match)', async () => {
    await hasAcceptedCurrentTerms('u1');
    expect(eqCalls).toEqual(
      expect.arrayContaining([
        [legalAcceptances.userId, 'u1'],
        [legalAcceptances.version, TERMS_VERSION],
      ]),
    );
  });
});

describe('recordTermsAcceptance', () => {
  it('inserts the current version with the granted consents jsonb for the user', async () => {
    await recordTermsAcceptance('u1', { terms: true, health: true, adult18: true });
    expect(insertValues).toEqual([
      { userId: 'u1', version: TERMS_VERSION, consents: { terms: true, health: true, adult18: true } },
    ]);
  });

  it('persists the consents object verbatim (not coerced)', async () => {
    const consents = { terms: true, health: false, adult18: true };
    await recordTermsAcceptance('u1', consents);
    expect(insertValues).toEqual([{ userId: 'u1', version: TERMS_VERSION, consents }]);
  });

  it('is idempotent on (user, version) via onConflictDoNothing', async () => {
    await recordTermsAcceptance('u1', { terms: true, health: true, adult18: true });
    expect(conflictTarget).toEqual([legalAcceptances.userId, legalAcceptances.version]);
  });
});
