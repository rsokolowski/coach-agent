import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';

// C1: the turn_id-keyed assistant-reply upsert. The runner's terminal handler writes the
// assistant reply EXACTLY ONCE per chat turn, idempotent under re-run (§7). The partial
// unique index chat_messages_assistant_turn_uq (role='assistant' AND turn_id IS NOT NULL)
// is the conflict key; a re-run for the same turn_id REPLACES content+metadata, never
// duplicates.
//
// We model that index with an in-memory store + a lazy thenable mock (mirroring
// proactive-chat.test.ts): a bare insert path would duplicate, but the
// onConflictDoUpdate chain collapses a colliding (assistant, turn_id) to an UPDATE.
const { rows } = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));

// Records the onConflictDoUpdate args so we can assert the conflict target AND the
// matching partial predicate are passed. The predicate MUST ride on `targetWhere` (not the
// deprecated `where`, which Drizzle renders as the trailing UPDATE WHERE — leaving the
// conflict TARGET with no predicate, so Postgres can't infer the partial index and errors
// "no unique or exclusion constraint matching the ON CONFLICT specification" on every turn).
const conflictArgs: {
  current: {
    target?: unknown;
    set?: Record<string, unknown>;
    where?: unknown;
    targetWhere?: unknown;
  } | null;
} = {
  current: null,
};

function upsertAssistant(
  v: Record<string, unknown>,
  set: Record<string, unknown> | null,
): void {
  if (set) {
    const existing = rows.find(
      (r) => r.role === 'assistant' && r.turnId != null && r.turnId === v.turnId,
    );
    if (existing) {
      // ON CONFLICT … DO UPDATE SET content=…, metadata=… — replace in place.
      Object.assign(existing, set);
      return;
    }
  }
  rows.push(v);
}

vi.mock('@/server/db/client', () => ({
  db: {
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        // A LAZY thenable: a plain `await db.insert().values()` inserts unconditionally;
        // `.onConflictDoUpdate()` instead models the partial-index upsert. `then` is lazy so
        // the plain path does NOT fire when the chain ends in onConflictDoUpdate.
        return {
          onConflictDoUpdate: (args: {
            target?: unknown;
            set?: Record<string, unknown>;
            where?: unknown;
            targetWhere?: unknown;
          }) => {
            conflictArgs.current = args;
            return Promise.resolve().then(() => upsertAssistant(v, args.set ?? {}));
          },
          then: (resolve: (val: unknown) => unknown) => {
            upsertAssistant(v, null);
            return Promise.resolve().then(() => resolve(undefined));
          },
        };
      },
    }),
  },
}));

import { upsertAssistantTurnMessage } from '@/server/db/queries';
import { chatMessages } from '@/server/db/schema';

beforeEach(() => {
  rows.length = 0;
  conflictArgs.current = null;
});

describe('upsertAssistantTurnMessage (C1)', () => {
  it('inserts a role=assistant row stamped with turn_id', async () => {
    await upsertAssistantTurnMessage({
      turnId: 'turn-1',
      userId: 'u1',
      goalId: 'g1',
      content: 'Świetna robota!',
      metadata: { kind: 'comeback_opener' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      turnId: 'turn-1',
      userId: 'u1',
      goalId: 'g1',
      role: 'assistant',
      content: 'Świetna robota!',
      metadata: { kind: 'comeback_opener' },
    });
  });

  it('writes goalId=null when no active goal', async () => {
    await upsertAssistantTurnMessage({
      turnId: 'turn-null',
      userId: 'u1',
      goalId: null,
      content: 'cześć',
      metadata: {},
    });
    expect(rows[0]).toMatchObject({ goalId: null, role: 'assistant' });
  });

  it('onConflictDoUpdate targets turn_id and carries the matching partial predicate as targetWhere', async () => {
    await upsertAssistantTurnMessage({
      turnId: 'turn-2',
      userId: 'u1',
      goalId: 'g1',
      content: 'hej',
      metadata: {},
    });
    expect(conflictArgs.current).not.toBeNull();
    // Conflict target is the turn_id column (the partial unique index's column).
    expect(conflictArgs.current?.target).toBe(chatMessages.turnId);
    // REGRESSION GUARD (the durable-cutover bug): the partial-index predicate MUST ride on
    // `targetWhere`, NOT the deprecated `where`. Drizzle renders `where` as the trailing UPDATE
    // WHERE (after `do update set`), leaving the conflict TARGET without a predicate — so
    // Postgres can't infer chat_messages_assistant_turn_uq and fails EVERY chat turn with
    // "no unique or exclusion constraint matching the ON CONFLICT specification". A mock can't
    // see that rendering, so we assert the field name directly: targetWhere set, where unset.
    const expected = sql`${chatMessages.role} = 'assistant' and ${chatMessages.turnId} is not null`;
    expect(conflictArgs.current?.targetWhere).toEqual(expected);
    expect(conflictArgs.current?.where).toBeUndefined();
    // The SET clause replaces content + metadata on a re-run.
    expect(conflictArgs.current?.set).toMatchObject({ content: 'hej' });
    expect(conflictArgs.current?.set).toHaveProperty('metadata');
  });

  it('a second upsert with the same turn_id REPLACES the row — one row, no duplicate', async () => {
    await upsertAssistantTurnMessage({
      turnId: 'turn-rerun',
      userId: 'u1',
      goalId: 'g1',
      content: 'pierwsza odpowiedź',
      metadata: { kind: 'comeback_opener' },
    });
    await upsertAssistantTurnMessage({
      turnId: 'turn-rerun',
      userId: 'u1',
      goalId: 'g1',
      content: 'druga odpowiedź (re-run)',
      metadata: { citations: [] },
    });
    const forTurn = rows.filter((r) => r.role === 'assistant' && r.turnId === 'turn-rerun');
    expect(forTurn).toHaveLength(1);
    // content + metadata are replaced by the second (re-run) write.
    expect(forTurn[0]).toMatchObject({ content: 'druga odpowiedź (re-run)' });
    expect(forTurn[0]?.metadata).toMatchObject({ citations: [] });
  });

  it('distinct turn_ids each insert their own assistant row', async () => {
    await upsertAssistantTurnMessage({ turnId: 'tA', userId: 'u1', goalId: 'g1', content: 'a', metadata: {} });
    await upsertAssistantTurnMessage({ turnId: 'tB', userId: 'u1', goalId: 'g1', content: 'b', metadata: {} });
    expect(rows.filter((r) => r.role === 'assistant')).toHaveLength(2);
  });

  it('defaults source to chat when omitted', async () => {
    await upsertAssistantTurnMessage({
      turnId: 'turn-default-source',
      userId: 'u1',
      goalId: 'g1',
      content: 'cześć',
      metadata: {},
    });
    expect(rows[0]).toMatchObject({ source: 'chat' });
  });

  it('writes source=proactive when passed (the comeback opener background turn)', async () => {
    // The comeback opener runs as a BACKGROUND turn and is delivered by the proactive poller,
    // so its assistant row is stamped source='proactive' (like close_day's proactive message).
    // The turn_id-keyed index is source-agnostic, so idempotency still holds.
    await upsertAssistantTurnMessage({
      turnId: 'turn-proactive',
      userId: 'u1',
      goalId: 'g1',
      content: 'Cześć, co się działo?',
      metadata: { kind: 'comeback_opener' },
      source: 'proactive',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      turnId: 'turn-proactive',
      role: 'assistant',
      source: 'proactive',
      metadata: { kind: 'comeback_opener' },
    });
  });
});
