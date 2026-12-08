import { describe, it, expect, vi, beforeEach } from 'vitest';

// Captured state for each call so tests can assert on the actual query arguments,
// not just call counts.
const { captured } = vi.hoisted(() => ({
  captured: {
    op: null as 'select' | 'insert' | 'update' | null,
    where: null as unknown,
    setValues: null as unknown,
    insertValues: null as unknown,
    onConflict: false,
    limit: null as number | null,
    orderBy: null as unknown,
    // What the next select/returning resolves to.
    selectRows: [] as unknown[],
    returningRows: [] as unknown[],
  },
}));

vi.mock('@/server/db/client', () => {
  // resetCaptured() runs at the start of EACH statement (select/update/insert), so
  // a store function issuing multiple statements would clobber earlier captures —
  // the functions tested here are single-statement, which keeps this valid.
  const resetCaptured = () => {
    captured.op = null;
    captured.where = null;
    captured.setValues = null;
    captured.insertValues = null;
    captured.onConflict = false;
    captured.limit = null;
    captured.orderBy = null;
  };

  // A select() chain: select().from().where()[.limit()] resolving to selectRows.
  const selectChain = () => {
    const chain = {
      from: () => chain,
      where: (cond: unknown) => {
        captured.where = cond;
        return chain;
      },
      orderBy: (...order: unknown[]) => {
        captured.orderBy = order;
        return chain;
      },
      limit: (n: number) => {
        captured.limit = n;
        return Promise.resolve(captured.selectRows);
      },
      then: (resolve: (v: unknown) => unknown) => resolve(captured.selectRows),
    };
    return chain;
  };

  // An update() chain: update().set().where()[.returning()].
  const updateChain = () => {
    const chain = {
      set: (values: unknown) => {
        captured.setValues = values;
        return chain;
      },
      where: (cond: unknown) => {
        captured.where = cond;
        return chain;
      },
      returning: () => Promise.resolve(captured.returningRows),
      then: (resolve: (v: unknown) => unknown) => resolve(undefined),
    };
    return chain;
  };

  // An insert() chain: insert().values().onConflictDoNothing().returning().
  const insertChain = () => {
    const chain = {
      values: (values: unknown) => {
        captured.insertValues = values;
        return chain;
      },
      onConflictDoNothing: () => {
        captured.onConflict = true;
        return chain;
      },
      returning: () => Promise.resolve(captured.returningRows),
    };
    return chain;
  };

  return {
    db: {
      select: () => {
        resetCaptured();
        captured.op = 'select';
        return selectChain();
      },
      update: () => {
        resetCaptured();
        captured.op = 'update';
        return updateChain();
      },
      insert: () => {
        resetCaptured();
        captured.op = 'insert';
        return insertChain();
      },
    },
  };
});

import {
  normalizeExerciseName,
  sanitizeVideo,
  getVideosBySlugs,
  getVideoBySlug,
  getVideoByNamePl,
  createPendingVideos,
  touchPendingVideo,
  failPendingVideo,
  markVideoResearchStarted,
  markVideoResearched,
  listStalePendingVideos,
  failExhaustedPendingVideos,
  resurrectFailedVideos,
} from '@/server/exercises/store';

// Single traversal of a drizzle SQL condition tree. `pick` receives each visited
// node-record and returns the values to collect from it (one node can yield several,
// e.g. an operators StringChunk whose `value` is a string[]). The three wrappers below
// differ only in their pick — keep them thin so there's one walker to maintain.
function collect<T>(
  node: unknown,
  pick: (rec: { queryChunks?: unknown[]; value?: unknown }) => T[],
): T[] {
  const out: T[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== 'object') return;
    // inArray nests its bound Param objects inside a plain array chunk.
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    const rec = n as { queryChunks?: unknown[]; value?: unknown };
    out.push(...pick(rec));
    if (Array.isArray(rec.queryChunks)) rec.queryChunks.forEach(walk);
  };
  walk(node);
  return out;
}

// Bound string/number param values (slugs, status enums, the attempts bound).
function paramValues(node: unknown): unknown[] {
  return collect(node, (rec) =>
    'value' in rec && (typeof rec.value === 'string' || typeof rec.value === 'number')
      ? [rec.value]
      : [],
  );
}

// Bound Date params (the cutoff in the stale-window queries).
function dateParams(node: unknown): Date[] {
  return collect(node, (rec) => ('value' in rec && rec.value instanceof Date ? [rec.value] : []));
}

// Raw SQL operator fragments so tests can pin the '<' vs '>=' distinction between the
// two stale-window queries. drizzle stores literal SQL (operators, parens, ' and ') in
// StringChunk nodes whose `value` is a string[].
function operators(node: unknown): string {
  return collect(node, (rec) =>
    Array.isArray(rec.value) && rec.value.every((v) => typeof v === 'string')
      ? (rec.value as string[])
      : [],
  ).join('');
}

beforeEach(() => {
  captured.op = null;
  captured.where = null;
  captured.setValues = null;
  captured.insertValues = null;
  captured.onConflict = false;
  captured.limit = null;
  captured.orderBy = null;
  captured.selectRows = [];
  captured.returningRows = [];
});

describe('normalizeExerciseName', () => {
  it('trims, collapses internal whitespace, and folds case', () => {
    expect(normalizeExerciseName('  Podciąganie   klasyczne ')).toBe('podciąganie klasyczne');
  });

  it('maps trailing-space + casing variants to one key', () => {
    expect(normalizeExerciseName('Podciąganie ')).toBe(normalizeExerciseName('podciąganie'));
  });
});

describe('sanitizeVideo', () => {
  const good = {
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    title: 'Tutorial',
    author: 'Coach',
    demoStartSec: 42,
  };

  it('passes a valid video through', () => {
    expect(sanitizeVideo(good)).toEqual(good);
  });

  it('rejects a non-allowlisted url', () => {
    expect(sanitizeVideo({ ...good, url: 'https://vimeo.com/123456' })).toBeNull();
  });

  it('zeroes a non-integer or out-of-range demoStartSec', () => {
    expect(sanitizeVideo({ ...good, demoStartSec: 12.5 })?.demoStartSec).toBe(0);
    expect(sanitizeVideo({ ...good, demoStartSec: -3 })?.demoStartSec).toBe(0);
    expect(sanitizeVideo({ ...good, demoStartSec: 99999 })?.demoStartSec).toBe(0);
  });

  it('truncates absurdly long title/author', () => {
    const v = sanitizeVideo({ ...good, title: 'x'.repeat(1000), author: 'y'.repeat(1000) });
    expect(v?.title.length).toBeLessThanOrEqual(500);
    expect(v?.author.length).toBeLessThanOrEqual(500);
  });
});

describe('getVideosBySlugs', () => {
  it('returns [] without querying for empty input', async () => {
    const out = await getVideosBySlugs([]);
    expect(out).toEqual([]);
    expect(captured.op).toBeNull();
  });

  it('returns [] without querying when all slugs are empty strings', async () => {
    const out = await getVideosBySlugs(['', '']);
    expect(out).toEqual([]);
    expect(captured.op).toBeNull();
  });

  it('dedupes and drops empty slugs, querying on the unique non-empty set', async () => {
    captured.selectRows = [{ slug: 'pull-up' }];
    const out = await getVideosBySlugs(['pull-up', 'pull-up', '', 'dip']);
    expect(out).toEqual([{ slug: 'pull-up' }]);
    expect(captured.op).toBe('select');
    const params = paramValues(captured.where);
    expect(params).toContain('pull-up');
    expect(params).toContain('dip');
    // Deduped: 'pull-up' appears exactly once; empty dropped.
    expect(params.filter((p) => p === 'pull-up')).toHaveLength(1);
    expect(params).not.toContain('');
  });
});

describe('getVideoBySlug', () => {
  it('returns null without querying for empty slug', async () => {
    const out = await getVideoBySlug('');
    expect(out).toBeNull();
    expect(captured.op).toBeNull();
  });

  it('returns the row when found', async () => {
    captured.selectRows = [{ slug: 'pike-push-up', namePl: 'pompki w staniu' }];
    const out = await getVideoBySlug('pike-push-up');
    expect(out).toEqual({ slug: 'pike-push-up', namePl: 'pompki w staniu' });
    expect(captured.op).toBe('select');
    expect(captured.limit).toBe(1);
    expect(paramValues(captured.where)).toContain('pike-push-up');
  });

  it('returns null when no row matches', async () => {
    captured.selectRows = [];
    const out = await getVideoBySlug('unknown-move');
    expect(out).toBeNull();
    expect(paramValues(captured.where)).toContain('unknown-move');
  });
});

describe('getVideoByNamePl', () => {
  it('returns null without querying for empty namePl', async () => {
    const out = await getVideoByNamePl('');
    expect(out).toBeNull();
    expect(captured.op).toBeNull();
  });

  it('queries by namePl, orders by recency, limits to one', async () => {
    captured.selectRows = [{ slug: 'pull-up-overhand', namePl: 'podciąganie nachwytem' }];
    const out = await getVideoByNamePl('podciąganie nachwytem');
    expect(out).toEqual({ slug: 'pull-up-overhand', namePl: 'podciąganie nachwytem' });
    expect(captured.op).toBe('select');
    expect(captured.limit).toBe(1);
    expect(paramValues(captured.where)).toContain('podciąganie nachwytem');
    // A row that actually has a video outranks dead siblings (the CASE), then freshest.
    expect(captured.orderBy).not.toBeNull();
    const order = operators(captured.orderBy);
    expect(order).toContain('done');
    expect(order).toContain('case');
  });

  it('returns null when no row matches', async () => {
    captured.selectRows = [];
    const out = await getVideoByNamePl('nieznane');
    expect(out).toBeNull();
  });
});

describe('createPendingVideos', () => {
  it('returns [] without querying when all slugs are empty', async () => {
    const out = await createPendingVideos([{ slug: '', namePl: 'x' }], 'u1');
    expect(out).toEqual([]);
    expect(captured.op).toBeNull();
  });

  it('skips an entry with a slug but empty namePl (would poison the shared row)', async () => {
    captured.returningRows = [{ slug: 'dip' }];
    const out = await createPendingVideos(
      [
        { slug: 'pull-up', namePl: '' }, // authored slug, whitespace-only name → skip
        { slug: 'dip', namePl: 'dipy' },
      ],
      'user-7',
    );
    expect(out).toEqual(['dip']);
    expect(captured.op).toBe('insert');
    expect(captured.insertValues).toEqual([{ slug: 'dip', namePl: 'dipy', createdBy: 'user-7' }]);
  });

  it('dedupes by slug (first namePl wins), skips empty slugs, uses onConflictDoNothing', async () => {
    captured.returningRows = [{ slug: 'pull-up' }, { slug: 'dip' }];
    const out = await createPendingVideos(
      [
        { slug: 'pull-up', namePl: 'podciąganie' },
        { slug: 'pull-up', namePl: 'podciąganie nachwytem' }, // dup slug, ignored name
        { slug: '', namePl: 'skip me' },
        { slug: 'dip', namePl: 'dipy' },
      ],
      'user-7',
    );
    expect(out).toEqual(['pull-up', 'dip']);
    expect(captured.op).toBe('insert');
    expect(captured.onConflict).toBe(true);
    expect(captured.insertValues).toEqual([
      { slug: 'pull-up', namePl: 'podciąganie', createdBy: 'user-7' },
      { slug: 'dip', namePl: 'dipy', createdBy: 'user-7' },
    ]);
  });
});

describe('markVideoResearched', () => {
  it('writes no_video and nulls video fields when video is null; leaves descriptionPl untouched', async () => {
    await markVideoResearched({ slug: 'dead-hang', video: null });
    const set = captured.setValues as Record<string, unknown>;
    expect(set.researchStatus).toBe('no_video');
    expect(set.videoUrl).toBeNull();
    expect(set.videoTitle).toBeNull();
    expect(set.videoAuthor).toBeNull();
    expect(set.demoStartSec).toBe(0);
    expect('descriptionPl' in set).toBe(false);
    const where = paramValues(captured.where);
    expect(where).toContain('dead-hang');
    // The terminal write is gated on 'pending' so a slow duplicate researcher can't
    // clobber an already-resolved row.
    expect(where).toContain('pending');
  });

  it('writes done with sanitized video fields when video is valid', async () => {
    await markVideoResearched({
      slug: 'pull-up',
      video: {
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: 'How to pull up',
        author: 'Coach',
        demoStartSec: 30,
      },
    });
    const set = captured.setValues as Record<string, unknown>;
    expect(set.researchStatus).toBe('done');
    expect(set.videoUrl).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(set.demoStartSec).toBe(30);
  });

  it('treats an off-platform url as no_video (sanitize rejects it)', async () => {
    await markVideoResearched({
      slug: 'pull-up',
      video: {
        url: 'https://vimeo.com/123456',
        title: 'x',
        author: 'y',
        demoStartSec: 5,
      },
    });
    const set = captured.setValues as Record<string, unknown>;
    expect(set.researchStatus).toBe('no_video');
    expect(set.videoUrl).toBeNull();
  });

  it('writes descriptionPl when supplied', async () => {
    await markVideoResearched({ slug: 'pull-up', video: null, descriptionPl: 'opis ruchu' });
    const set = captured.setValues as Record<string, unknown>;
    expect(set.descriptionPl).toBe('opis ruchu');
  });
});

describe('touchPendingVideo', () => {
  it('sets only updatedAt and filters on the slug', async () => {
    await touchPendingVideo('pull-up');
    expect(captured.op).toBe('update');
    const set = captured.setValues as Record<string, unknown>;
    expect(Object.keys(set)).toEqual(['updatedAt']);
    expect(set.updatedAt).toBeInstanceOf(Date);
    expect(paramValues(captured.where)).toContain('pull-up');
  });
});

describe('failPendingVideo', () => {
  it('sets researchStatus failed and filters on slug + pending', async () => {
    await failPendingVideo('orphan');
    expect(captured.op).toBe('update');
    expect((captured.setValues as Record<string, unknown>).researchStatus).toBe('failed');
    const params = paramValues(captured.where);
    expect(params).toContain('orphan');
    expect(params).toContain('pending');
  });
});

describe('markVideoResearchStarted (atomic claim)', () => {
  it('returns true and filters on slug + pending when a row is claimed', async () => {
    captured.returningRows = [{ slug: 'pull-up' }];
    const out = await markVideoResearchStarted('pull-up');
    expect(out).toBe(true);
    expect(captured.op).toBe('update');
    // The claim bumps the attempt counter (the mechanism that eventually
    // exhausts a slug to 'failed'); pin it so a dropped increment fails here.
    expect('researchAttempts' in (captured.setValues as Record<string, unknown>)).toBe(true);
    // Claim is conditional on the row still being pending.
    const params = paramValues(captured.where);
    expect(params).toContain('pull-up');
    expect(params).toContain('pending');
  });

  it('returns false when no pending row matched (returning yields nothing)', async () => {
    captured.returningRows = [];
    const out = await markVideoResearchStarted('pull-up');
    expect(out).toBe(false);
  });
});

describe('listStalePendingVideos', () => {
  it('selects slug + createdBy + researchAttempts with the pending/attempts conditions', async () => {
    captured.selectRows = [{ slug: 'pull-up', createdBy: 'u1', researchAttempts: 1 }];
    const out = await listStalePendingVideos(60_000);
    expect(out).toEqual([{ slug: 'pull-up', createdBy: 'u1', researchAttempts: 1 }]);
    expect(captured.op).toBe('select');
    const params = paramValues(captured.where);
    expect(params).toContain('pending');
    expect(params).toContain(3); // MAX_RESEARCH_ATTEMPTS bound on the attempts condition
    // A Date cutoff is bound for the stale-window comparison.
    expect(dateParams(captured.where)).toHaveLength(1);
    // Stale-window query keeps rows still under the attempt budget: '<'.
    expect(operators(captured.where)).toContain('<');
    expect(operators(captured.where)).not.toContain('>=');
  });
});

describe('failExhaustedPendingVideos', () => {
  it('flips exhausted pending rows to failed and returns the flipped-row count', async () => {
    captured.returningRows = [{ id: 'a' }, { id: 'b' }];
    const out = await failExhaustedPendingVideos(60_000);
    expect(out).toBe(2);
    expect((captured.setValues as Record<string, unknown>).researchStatus).toBe('failed');
    const params = paramValues(captured.where);
    expect(params).toContain('pending');
    expect(params).toContain(3);
    // A Date cutoff is bound for the stale-window comparison.
    expect(dateParams(captured.where)).toHaveLength(1);
    // Exhaustion query targets rows at/over the attempt budget: '>='.
    expect(operators(captured.where)).toContain('>=');
  });
});

describe('resurrectFailedVideos', () => {
  it('flips cooled-off failed rows back to pending with a fresh attempt budget', async () => {
    captured.returningRows = [{ id: 'a' }, { id: 'b' }];
    const out = await resurrectFailedVideos(60 * 60_000, 3 * 24 * 60 * 60_000);
    expect(out).toBe(2);
    const set = captured.setValues as Record<string, unknown>;
    // Back to pending so the normal stale-pending sweep re-enqueues it...
    expect(set.researchStatus).toBe('pending');
    // ...with the attempt counter reset so it isn't immediately re-exhausted to failed.
    expect(set.researchAttempts).toBe(0);
    expect(set.updatedAt).toBeInstanceOf(Date);
    // Targets failed rows only.
    expect(paramValues(captured.where)).toContain('failed');
    // Two date bounds: updatedAt < cool-off cutoff ('<') AND createdAt > age floor ('>').
    expect(dateParams(captured.where)).toHaveLength(2);
    expect(operators(captured.where)).toContain('<');
    expect(operators(captured.where)).toContain('>');
    // Only attributable rows (createdBy not null) are revived — no user to bill the
    // re-research to otherwise (matches the reconciler's stale-pending rule).
    expect(operators(captured.where)).toContain('not null');
    // And the creator must still EXIST: reviving a row whose user was deleted would just
    // FK-fail on enqueue (agent_jobs.user_id → user) and churn every cool-off.
    expect(operators(captured.where)).toContain('exists');
  });

  it('returns 0 when no failed row qualifies', async () => {
    captured.returningRows = [];
    const out = await resurrectFailedVideos(60 * 60_000, 3 * 24 * 60 * 60_000);
    expect(out).toBe(0);
  });
});
