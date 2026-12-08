import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

// §16 M1 / B4 / C1: the durable-agent-turns schema additions. On the durable branch these were
// four separate migrations (0021–0024); the origin/main merge re-generated them as a SINGLE
// consolidated migration (0021/0022 belong to origin's work, so the durable diff lands as one
// new file). This test pins the consolidated migration's shape so a regeneration that drops a
// column/index — or smuggles an unrelated/destructive change into it — is caught in review.
//
// Resolve by CONTENT (drizzle assigns a random name suffix), pinned to the 0023 prefix so it
// can't accidentally match an earlier migration.
const DRIZZLE_DIR = resolve(__dirname, '../../../drizzle');

function findDurableMigration(): string {
  const files = readdirSync(DRIZZLE_DIR)
    .filter((f) => f.startsWith('0023') && f.endsWith('.sql'))
    .sort();
  const match = files
    .map((f) => readFileSync(resolve(DRIZZLE_DIR, f), 'utf8'))
    .find((sql) => sql.includes('chat_messages_assistant_turn_uq'));
  if (!match) throw new Error('0023 durable-agent-turns migration not found');
  return match;
}

const SQL = findDurableMigration();

describe('migration 0023 (durable-agent-turns schema)', () => {
  it('adds the heartbeat/attempt columns to agent_jobs', () => {
    expect(SQL).toMatch(/ALTER TABLE "agent_jobs" ADD COLUMN "heartbeat_at" timestamp with time zone/);
    expect(SQL).toMatch(/ALTER TABLE "agent_jobs" ADD COLUMN "attempt" integer DEFAULT 0 NOT NULL/);
  });

  it('adds the turn_id/source_job_id columns to chat_messages', () => {
    expect(SQL).toMatch(/ALTER TABLE "chat_messages" ADD COLUMN "turn_id" uuid/);
    expect(SQL).toMatch(/ALTER TABLE "chat_messages" ADD COLUMN "source_job_id" uuid/);
  });

  it('adds the turn_id/attempt columns to llm_calls', () => {
    expect(SQL).toMatch(/ALTER TABLE "llm_calls" ADD COLUMN "turn_id" uuid/);
    expect(SQL).toMatch(/ALTER TABLE "llm_calls" ADD COLUMN "attempt" integer/);
  });

  it('creates the one-active-chat_turn-per-user partial unique index', () => {
    expect(SQL).toMatch(
      /CREATE UNIQUE INDEX "agent_jobs_one_active_per_user" ON "agent_jobs"[\s\S]*"user_id"/,
    );
    expect(SQL).toMatch(/WHERE "agent_jobs"\."status" in \('pending','running'\)/);
    expect(SQL).toMatch(/"agent_jobs"\."type" = 'chat_turn'/);
  });

  it('creates the proactive source_job_id dedup index (clean on existing NULL rows)', () => {
    expect(SQL).toMatch(
      /CREATE UNIQUE INDEX "chat_messages_proactive_job_uq" ON "chat_messages"[\s\S]*"source_job_id"/,
    );
    expect(SQL).toMatch(/WHERE "chat_messages"\."source" = 'proactive'/);
    expect(SQL).toMatch(/"chat_messages"\."source_job_id" is not null/);
  });

  it('creates the assistant turn_id upsert index (clean on existing NULL rows)', () => {
    expect(SQL).toMatch(
      /CREATE UNIQUE INDEX "chat_messages_assistant_turn_uq" ON "chat_messages"[\s\S]*"turn_id"/,
    );
    expect(SQL).toMatch(/WHERE "chat_messages"\."role" = 'assistant'/);
    expect(SQL).toMatch(/"chat_messages"\."turn_id" is not null/);
  });

  it('is columns + indexes only — no destructive DDL', () => {
    // 6 column adds + 3 partial unique indexes = 9 statements.
    const statements = SQL.split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(9);
    expect(SQL).not.toMatch(/DROP\b/i);
  });
});
