import {
  pgTable,
  text,
  timestamp,
  primaryKey,
  integer,
  uuid,
  jsonb,
  numeric,
  bigserial,
  index,
  date,
  uniqueIndex,
  customType,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { AdapterAccountType } from 'next-auth/adapters';
import type { ChatMessageMetadata } from '@/server/agent/types';
import type { GrantedConsents } from './queries';

// ---- NextAuth tables (Drizzle adapter shape) ----

export const users = pgTable('user', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: text('name'),
  email: text('email').notNull().unique(),
  emailVerified: timestamp('emailVerified', { mode: 'date' }),
  image: text('image'),
});

export const accounts = pgTable(
  'account',
  {
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').$type<AdapterAccountType>().notNull(),
    provider: text('provider').notNull(),
    providerAccountId: text('providerAccountId').notNull(),
    refresh_token: text('refresh_token'),
    access_token: text('access_token'),
    expires_at: integer('expires_at'),
    token_type: text('token_type'),
    scope: text('scope'),
    id_token: text('id_token'),
    session_state: text('session_state'),
  },
  (a) => [primaryKey({ columns: [a.provider, a.providerAccountId] })],
);

export const sessions = pgTable('session', {
  sessionToken: text('sessionToken').primaryKey(),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expires: timestamp('expires', { mode: 'date' }).notNull(),
});

export const verificationTokens = pgTable(
  'verificationToken',
  {
    identifier: text('identifier').notNull(),
    token: text('token').notNull(),
    expires: timestamp('expires', { mode: 'date' }).notNull(),
  },
  (vt) => [primaryKey({ columns: [vt.identifier, vt.token] })],
);

// ---- App tables (P1 subset) ----

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    goalId: uuid('goal_id'),
    role: text('role').notNull(), // 'user' | 'assistant'
    source: text('source').notNull().default('chat'), // 'chat' | 'proactive'
    content: text('content').notNull(),
    metadata: jsonb('metadata').$type<ChatMessageMetadata>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp('read_at', { withTimezone: true }),
    turnId: uuid('turn_id'),
    // The background job that authored this row. Set only on proactive rows (close_day);
    // nullable + no FK, matching goalId/turnId. The dedup key for idempotent
    // proactive_chat_message: a re-run close_day carries the SAME job id, so the partial
    // unique index below collapses the re-insert to a no-op (§16 M1).
    sourceJobId: uuid('source_job_id'),
  },
  (t) => [
    index('chat_messages_user_goal_created_idx').on(t.userId, t.goalId, t.createdAt),
    // One proactive row per (close_day) job. Partial so it constrains ONLY proactive
    // rows with a job id — every existing row has source_job_id NULL, so it creates
    // trivially clean. proactive_chat_message inserts onConflictDoNothing on this key.
    uniqueIndex('chat_messages_proactive_job_uq')
      .on(t.sourceJobId)
      .where(sql`${t.source} = 'proactive' and ${t.sourceJobId} is not null`),
    // One assistant reply per chat turn (C1 / §7). The runner's terminal handler writes the
    // turn's reply via upsertAssistantTurnMessage, keyed on turn_id, so a recovered re-run
    // REPLACES the reply instead of duplicating it. Partial so it constrains ONLY assistant
    // rows carrying a turn id — every existing row has turn_id NULL, so it creates trivially
    // clean. The onConflictDoUpdate must repeat this predicate to infer the index.
    uniqueIndex('chat_messages_assistant_turn_uq')
      .on(t.turnId)
      .where(sql`${t.role} = 'assistant' and ${t.turnId} is not null`),
  ],
);

export const agentAudit = pgTable('agent_audit', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  // set null (not cascade) + nullable so the mutation-audit trail survives a user
  // deletion, de-identified — same pattern as llm_calls. See the account-deletion spec.
  userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
  goalId: uuid('goal_id'),
  ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
  tool: text('tool').notNull(),
  input: jsonb('input').notNull(),
  result: jsonb('result'),
});

export const llmCalls = pgTable(
  'llm_calls',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
    model: text('model').notNull(),
    inTokens: integer('in_tokens').notNull(),
    outTokens: integer('out_tokens').notNull(),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    cacheCreationTokens: integer('cache_creation_tokens').notNull().default(0),
    costUsd: numeric('cost_usd', { precision: 10, scale: 4 }).notNull().default('0'),
    // Activity attribution for the admin usage panel. NULL = pre-migration legacy row.
    source: text('source'),
    turnId: uuid('turn_id'),
    attempt: integer('attempt'),
  },
  // The daily-budget guard sums a user's spend over a rolling window on every trainer
  // turn (getUserLlmSpendSince): composite (user_id, ts) seeks the user then range-scans ts.
  // The app-wide ceiling (getTotalLlmSpendSince) filters on ts alone — re-summed after every
  // loop iteration — so it needs a leading-ts index the composite can't serve.
  (t) => [
    index('llm_calls_user_ts_idx').on(t.userId, t.ts),
    index('llm_calls_ts_idx').on(t.ts),
  ],
);

// ---- P2 app tables ----

export const goals = pgTable(
  'goals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: text('status').notNull().default('active'), // 'active' | 'paused' | 'archived' | 'draft' ('completed' is no longer a status — completion is the orthogonal completed_at timestamp)
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    targetDate: date('target_date'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // At most one row per user_id with status='active'
    uniqueIndex('goals_one_active_per_user')
      .on(t.userId)
      .where(sql`${t.status} = 'active'`),
    index('goals_user_status_idx').on(t.userId, t.status),
    index('goals_user_lastactivity_idx').on(t.userId, t.lastActivityAt),
    // At most one draft (in-progress new goal) per user, mirroring the one-active index.
    uniqueIndex('goals_one_draft_per_user').on(t.userId).where(sql`${t.status} = 'draft'`),
  ],
);

export const userProfile = pgTable('user_profile', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  data: jsonb('data').notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Per-user UI state. `selectedGoalId` is "the goal the user is currently viewing" — it can
// point at the active goal OR a draft. Distinct from getActiveGoal() (status='active'),
// which the lifecycle paths still use. ON DELETE SET NULL so deleting a draft can't dangle it.
export const userState = pgTable('user_state', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  selectedGoalId: uuid('selected_goal_id').references(() => goals.id, { onDelete: 'set null' }),
  // Null = the user has not muted the in-chat notifications opt-in offer. Set by
  // POST /api/cta/mute. System/UI state, never touched by the LLM.
  notifyPromptMutedAt: timestamp('notify_prompt_muted_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const goalProfile = pgTable('goal_profile', {
  goalId: uuid('goal_id')
    .primaryKey()
    .references(() => goals.id, { onDelete: 'cascade' }),
  data: jsonb('data').notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const goalWorkbook = pgTable('goal_workbook', {
  goalId: uuid('goal_id')
    .primaryKey()
    .references(() => goals.id, { onDelete: 'cascade' }),
  markdown: text('markdown').notNull().default(''),
  // Watermark: notes with created_at > this are "live" (shown to the trainer, not yet
  // folded into `markdown`). NULL = never compacted (treat as epoch). See the workbook
  // A/B-compaction spec.
  lastCompactedAt: timestamp('last_compacted_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Part B: append-only trainer journal. Notes are never deleted; the goal_workbook
// watermark divides folded from live. goal_id is deliberately NOT FK'd so notes survive
// goal archival/deletion as an audit log (mirrors agent_jobs). user_id IS FK'd
// (ON DELETE CASCADE) so notes are erased with the account — GDPR right-to-erasure.
export const workbookNotes = pgTable(
  'workbook_notes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    goalId: uuid('goal_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    note: text('note').notNull(),
  },
  (t) => [index('workbook_notes_goal_created_idx').on(t.goalId, t.createdAt)],
);

export const planItems = pgTable(
  'plan_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    goalId: uuid('goal_id')
      .notNull()
      .references(() => goals.id, { onDelete: 'cascade' }),
    plannedDate: date('planned_date').notNull(),
    type: text('type').notNull(), // 'work'|'mobility'|'cardio'|'rest'|'close_day'|'custom'
    status: text('status').notNull().default('planned'), // 'planned'|'done'|'skipped'
    planned: jsonb('planned').notNull(),
    actual: jsonb('actual'),
    userNotes: text('user_notes'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // One plan item per day, per goal — DB-enforced so add_plan_item can upsert and
    // the LLM can never create same-day duplicates. Intra-day variety lives in
    // planned.blocks[], not multiple rows.
    uniqueIndex('plan_items_goal_date_uq').on(t.goalId, t.plannedDate),
    index('plan_items_done_completed_idx').on(t.goalId, t.completedAt),
  ],
);

// The plan_items.type values that actually carry exercises (vs rest/close_day, which
// legitimately hold no blocks). Single source of truth for "is this a training day":
// reused by both the DB-layer week-count query (queries.ts) and the safety-validator
// wiring in the plan tools (plan.ts) — backing plan.ts's TRAINING_TYPES set — so the two
// can never drift. Lives in schema.ts (the lowest layer both consumers already import) so
// neither has to depend on the other's module.
export const PLAN_ITEM_TRAINING_TYPES = ['work', 'mobility', 'cardio', 'custom'] as const;

export const charts = pgTable('charts', {
  id: uuid('id').defaultRandom().primaryKey(),
  goalId: uuid('goal_id')
    .notNull()
    .references(() => goals.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  spec: jsonb('spec').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---- Global exercise→video index (feedback item 8) ----
// One row per movement slug, shared across ALL users. Slugs are agent-authored
// (English kebab-case) with a deterministic fallback from the Polish name
// (src/server/exercises/slug.ts). Videos are written ONLY by the deterministic
// research job.
export const exerciseVideos = pgTable(
  'exercise_videos',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull(),
    // Polish display name; also the YouTube search input. First author wins.
    namePl: text('name_pl').notNull(),
    descriptionPl: text('description_pl'), // reserved; movement-generic only, never user-specific
    videoUrl: text('video_url'),
    videoTitle: text('video_title'),
    videoAuthor: text('video_author'),
    demoStartSec: integer('demo_start_sec').notNull().default(0),
    researchStatus: text('research_status').notNull().default('pending'), // 'pending'|'done'|'no_video'|'failed'
    researchAttempts: integer('research_attempts').notNull().default(0),
    // For LLM-cost attribution on reconciler re-research. Deliberately NOT an FK:
    // a deleted user must not cascade into the global library.
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('exercise_videos_slug_uq').on(t.slug)],
);

// ---- Chat photos (see docs/superpowers/specs/2026-06-11-chat-photos-design.md) ----

// 'draft' = uploaded from the composer but not yet attached to a sent message;
// reaped after 24h. 'sent' = referenced by a chat message; permanent.
export const photos = pgTable(
  'photos',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // Active goal at upload time; not FK'd so photos survive goal archival/deletion.
    goalId: uuid('goal_id'),
    status: text('status').notNull().default('draft'), // 'draft' | 'sent'
    caption: text('caption'), // reserved for a future captions UI
    kind: text('kind'), // 'equipment' | 'progress' | 'form' | 'other' — set by the agent
    agentNote: text('agent_note'), // short Polish index line; written by the describer at ingest
    description: text('description'), // fuller Polish description shown inline to the trainer
    describedAt: timestamp('described_at', { withTimezone: true }), // when the describer last ran
    describerModel: text('describer_model'), // model id that produced the description
    mime: text('mime').notNull(), // 'image/jpeg' | 'image/png' | 'image/webp'
    width: integer('width').notNull(), // advisory, reported by client
    height: integer('height').notNull(),
    bytes: integer('bytes').notNull(),
    // Provenance for agent-extracted highlight frames. NOT FK'd — frames survive clip
    // deletion (a deleted clip's cleanup helper removes them explicitly; account deletion
    // cascades via user_id). Set on highlight frames written by analyze_clip.
    sourceClipId: uuid('source_clip_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('photos_user_created_idx').on(t.userId, t.createdAt)],
);

export const photoAnalysis = pgTable(
  'photo_analysis',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    // CASCADE so a deleted photo drops its analyses (mirrors the photos→user cascade).
    photoId: uuid('photo_id').notNull().references(() => photos.id, { onDelete: 'cascade' }),
    question: text('question').notNull(), // the trainer's contextual prompt (Polish)
    answer: text('answer').notNull(), // combined Polish vision answer
    model: text('model').notNull(), // model id that produced the answer
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('photo_analysis_photo_created_idx').on(t.photoId, t.createdAt)],
);

// ---- User exercise clips (see docs/superpowers/specs/2026-06-21-user-video-upload-design.md) ----

// 'draft' = uploaded from the composer but not yet attached to a sent message; reaped
// after 24h. 'sent' = referenced by a chat message; permanent. Mirrors `photos`, plus the
// pass-1 overview fields (written by watchClip) and the cached Gemini Files-API handle
// (one upload per clip, reused by analyze_clip + follow-ups).
export const clips = pgTable(
  'clips',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // Active goal at upload; not FK'd so clips survive goal archival/deletion.
    goalId: uuid('goal_id'),
    status: text('status').notNull().default('draft'), // 'draft' | 'sent'
    caption: text('caption'), // reserved (no UI v1)
    mime: text('mime').notNull(), // 'video/mp4' | 'video/quicktime' | 'video/webm'
    bytes: integer('bytes').notNull(),
    durationSec: integer('duration_sec'), // true duration from server-side ffprobe
    width: integer('width'), // advisory
    height: integer('height'), // advisory
    // pass-1 overview (auto whole-clip watch; written by watchClip):
    exercise: text('exercise'), // short PL exercise name
    segmentStart: integer('segment_start'), // sec; start of exercise portion (pass-2 window)
    segmentEnd: integer('segment_end'), // sec; end of exercise portion
    angle: text('angle'), // 'front'|'side'|'45'|'back'|'overhead'|'other'
    angleNote: text('angle_note'), // short PL: what this angle shows / can't show
    motion: text('motion'), // 'static'|'dynamic'|'explosive' (→ pass-2 fps 5/10/25)
    observations: jsonb('observations').$type<string[]>(), // PL[] candidate areas
    watchedAt: timestamp('watched_at', { withTimezone: true }),
    watcherModel: text('watcher_model'),
    // cached Files-API handle (one upload, reused by the deep analysis + follow-ups). We
    // cache the uri (not just the name) so analyze_clip can pass `fileData.fileUri` straight
    // through without re-uploading a live clip.
    geminiFileName: text('gemini_file_name'),
    geminiFileUri: text('gemini_file_uri'),
    geminiFileExpiresAt: timestamp('gemini_file_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('clips_user_created_idx').on(t.userId, t.createdAt)],
);

// One row per analyze_clip call (the comprehensive critique + any later targeted
// follow-ups). Mirrors photo_analysis plus clip knobs (fps, highlights, cost_usd).
// `highlights` records each highlight's resulting frame photo_id (see §8 / Task 7).
export const clipAnalysis = pgTable(
  'clip_analysis',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    clipId: uuid('clip_id').notNull().references(() => clips.id, { onDelete: 'cascade' }),
    question: text('question').notNull(), // the trainer's context-rich focus (PL); '' if none
    analysis: text('analysis').notNull(), // freeform PL critique prose the coach reads
    highlights: jsonb('highlights')
      .$type<{ t: number; label: string; kind: 'good' | 'fault'; description: string; photoId: string | null }[]>()
      .notNull(),
    fps: integer('fps'), // sampling rate used for this call
    model: text('model').notNull(), // analyzer model id
    costUsd: numeric('cost_usd', { precision: 10, scale: 4 }).notNull().default('0'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('clip_analysis_clip_created_idx').on(t.clipId, t.createdAt)],
);

// ---- P3 async jobs ----

export const agentJobs = pgTable(
  'agent_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // goal_id is nullable so we can store agent-internal jobs that aren't goal-scoped later;
    // not FK'd because we want job history to survive goal archival/deletion.
    goalId: uuid('goal_id'),
    type: text('type').notNull(), // 'close_day' | 'exercise_research' | 'manual'
    payload: jsonb('payload').notNull(),
    status: text('status').notNull().default('pending'), // 'pending'|'running'|'done'|'failed'|'cancelled'
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    error: text('error'),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    attempt: integer('attempt').notNull().default(0),
    // Liveness pulse for the in-flight turn (working-card activity). Updated IN PLACE by the
    // runner (never appended to agent_job_events — no log bloat, no stale replay).
    activityAt: timestamp('activity_at', { withTimezone: true }),
    activityPhase: text('activity_phase'), // 'thinking' | 'writing'
  },
  (t) => [
    index('agent_jobs_status_created_idx').on(t.status, t.createdAt),
    index('agent_jobs_user_idx').on(t.userId),
    // Fork prevention: at most one active (pending|running) chat_turn per user.
    // NOT scoped to close_day — that is serialized at runtime by the execution
    // advisory lock (design Z), not by this index.
    uniqueIndex('agent_jobs_one_active_per_user')
      .on(t.userId)
      .where(sql`${t.status} in ('pending','running') and ${t.type} = 'chat_turn'`),
  ],
);

export const agentJobEvents = pgTable(
  'agent_job_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => agentJobs.id, { onDelete: 'cascade' }),
    ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
    type: text('type').notNull(), // 'tool_use' | 'tool_result' | 'final' | 'error'
    payload: jsonb('payload').notNull(),
  },
  (t) => [index('agent_job_events_job_id_idx').on(t.jobId, t.id)],
);

// ---- Day summaries (close_day commentary; see 2026-06-12-day-close-ux spec) ----

export const daySummaries = pgTable(
  'day_summaries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    goalId: uuid('goal_id')
      .notNull()
      .references(() => goals.id, { onDelete: 'cascade' }),
    date: date('date').notNull(),
    content: text('content').notNull(), // Polish markdown, written by write_day_summary
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('day_summaries_goal_date_uq').on(t.goalId, t.date)],
);

// ---- User feedback (see 2026-06-12-user-feedback spec) ----

// drizzle-orm has no built-in bytea; minimal custom type, Buffer in/out.
const bytea = customType<{ data: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

export const feedback = pgTable(
  'feedback',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    url: text('url').notNull(), // pathname + search at submit time
    viewport: text('viewport').notNull(), // e.g. '390x844'
    userAgent: text('user_agent').notNull(),
    screenshot: bytea('screenshot'), // PNG; null when client capture failed
    status: text('status').notNull().default('new'), // 'new' | 'processed'
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('feedback_status_created_idx').on(t.status, t.createdAt)],
);

// ---- Terms acceptance (see 2026-06-16-terms-acceptance spec) ----

// Append-only consent record: one row per (user, terms version). A row at the CURRENT
// TERMS_VERSION (src/server/legal.ts) means the user has accepted the current terms.
// Bumping TERMS_VERSION leaves old rows as history and re-gates the user. The unique
// index makes re-accepting the same version a no-op (onConflictDoNothing) and serves
// as the point-read index for the gate check.
export const legalAcceptances = pgTable(
  'legal_acceptances',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    // Proof-of-consent audit trail (GDPR Art. 7(1) demonstrability). Nullable, no default:
    // pre-existing rows are at older TERMS_VERSIONs and re-gate, so only new rows carry it.
    consents: jsonb('consents').$type<GrantedConsents>(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('legal_acceptances_user_version_uq').on(t.userId, t.version)],
);

// ---- Access requests (see 2026-06-20-access-requests spec) ----

// Public landing-form submissions from would-be users not yet on the allowlist. The author
// reviews each in /admin/access-requests; approving appends the email to the allowlist file.
// reviewed_at / reviewed_by ARE the audit trail here (no agent_audit row — that table is
// agent-tool-scoped).
export const accessRequests = pgTable(
  'access_requests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: text('email').notNull(), // as typed by the applicant
    name: text('name'),
    source: text('source').notNull(), // "how did you hear"
    // $type is a compile-time annotation only (no SQL change) so the status union flows to
    // $inferSelect and consumers (the admin label map) stay exhaustive over it.
    status: text('status').$type<'pending' | 'approved' | 'rejected'>().notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewedBy: text('reviewed_by'), // admin email
  },
  (t) => [index('access_requests_status_created_idx').on(t.status, t.createdAt)],
);

// ---- Push notifications (see 2026-06-20-missed-report-push-nag spec) ----

// One row per device subscription. Dead subscriptions (404/410 on send) are pruned
// by the sweep. No agent_audit — scheduled pushes are not agent-tool mutations.
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('push_subscriptions_endpoint_uq').on(t.endpoint)],
);

// Dedup + audit trail for sent notifications. The unique index is the correctness
// guard against double-sends across runner ticks / restarts. `kind` is generic so
// future notification kinds reuse this table.
export const sentNotifications = pgTable(
  'sent_notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    goalId: uuid('goal_id'),
    missedDate: date('missed_date').notNull(),
    kind: text('kind').notNull(), // 'missed_report_evening' | 'missed_report_morning'
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sent_notifications_user_date_kind_uq').on(t.userId, t.missedDate, t.kind)],
);
