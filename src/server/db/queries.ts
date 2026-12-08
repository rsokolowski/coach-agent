import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, notExists, sql } from 'drizzle-orm';
import { db } from './client';
import { TERMS_VERSION } from '@/server/legal';
import { pendingMaxMs, RECOVERY_STALE_MS } from '@/server/jobs/constants';
import type { ChatMessageMetadata } from '@/server/agent/types';
import { loadOfTarget } from '@/server/agent/safety';
import {
  agentJobEvents,
  agentJobs,
  charts,
  chatMessages,
  daySummaries,
  goalProfile,
  goals,
  goalWorkbook,
  legalAcceptances,
  llmCalls,
  planItems,
  PLAN_ITEM_TRAINING_TYPES,
  pushSubscriptions,
  sentNotifications,
  userProfile,
  userState,
  workbookNotes,
} from './schema';

// Total USD the user has spent on LLM calls since `since` (rolling-window cost guard).
// numeric columns come back as strings from pg; coalesce + Number gives a clean 0-or-sum.
export async function getUserLlmSpendSince(userId: string, since: Date): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`coalesce(sum(${llmCalls.costUsd}), 0)` })
    .from(llmCalls)
    .where(and(eq(llmCalls.userId, userId), gt(llmCalls.ts, since)));
  return Number(rows[0]?.total ?? 0);
}

// App-wide LLM spend since `since` — the aggregate ceiling's input (all users).
export async function getTotalLlmSpendSince(since: Date): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`coalesce(sum(${llmCalls.costUsd}), 0)` })
    .from(llmCalls)
    .where(gt(llmCalls.ts, since));
  return Number(rows[0]?.total ?? 0);
}

export async function getActiveGoal(userId: string) {
  const rows = await db
    .select()
    .from(goals)
    .where(and(eq(goals.userId, userId), eq(goals.status, 'active')))
    .limit(1);
  return rows[0] ?? null;
}

export async function getGoalById(userId: string, goalId: string) {
  const rows = await db
    .select()
    .from(goals)
    .where(and(eq(goals.id, goalId), eq(goals.userId, userId)))
    .limit(1);
  return rows[0] ?? null;
}

// Case-insensitive exact-name match, SCOPED to the user (never resolves across users).
// May return 0, 1, or >1 rows — callers disambiguate.
export async function getGoalsByName(userId: string, name: string) {
  return db
    .select()
    .from(goals)
    .where(and(eq(goals.userId, userId), sql`lower(${goals.name}) = lower(${name})`));
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

type Goal = Awaited<ReturnType<typeof getGoalById>>;

// Resolve a goal by id OR by case-insensitive exact name, always scoped to userId.
// A UUID-shaped input is looked up by id; anything else by name. Returns a discriminated
// result so callers render their own (localized) errors:
//  - 'ok'        → exactly one match
//  - 'not_found' → 0 matches (unknown id or name)
//  - 'ambiguous' → >1 name matches; `ids` lists the candidates for disambiguation
export type GoalResolution =
  | { kind: 'ok'; goal: NonNullable<Goal> }
  | { kind: 'not_found' }
  | { kind: 'ambiguous'; ids: string[] };

export async function getGoalByIdOrName(userId: string, idOrName: string): Promise<GoalResolution> {
  // [OTHER_GOALS] renders the id wrapped in brackets (`- [<uuid>] <name> …`); the model
  // sometimes passes it back WITH the brackets. Strip a single surrounding [...] (+ stray
  // whitespace) so the bracketed form still trips UUID detection instead of falling through
  // to a name lookup that can't match → not_found.
  const cleaned = idOrName.trim().replace(/^\[(.*)\]$/, '$1').trim();
  if (UUID_RE.test(cleaned)) {
    const goal = await getGoalById(userId, cleaned);
    return goal ? { kind: 'ok', goal } : { kind: 'not_found' };
  }
  const matches = await getGoalsByName(userId, idOrName);
  if (matches.length === 0) return { kind: 'not_found' };
  if (matches.length > 1) return { kind: 'ambiguous', ids: matches.map((g) => g.id) };
  return { kind: 'ok', goal: matches[0]! };
}

// The user's in-progress new-goal draft, if any. At most one exists per user
// (goals_one_draft_per_user). Distinct from getActiveGoal — a draft is never active.
export async function getDraftGoal(userId: string) {
  const rows = await db
    .select()
    .from(goals)
    .where(and(eq(goals.userId, userId), eq(goals.status, 'draft')))
    .limit(1);
  return rows[0] ?? null;
}

// True iff the goal has any LOGGED TRAINING — a finished day (day_summaries row) OR a
// plan_item with a non-empty `actual` payload (a logged session, even a draft). Used by
// revise_goal's freshness gate: a goal with logged training is "established" and must NOT
// be rewritten in place (that would clobber a real journey) — it routes to "Nowy cel"
// instead. A fresh just-created goal (only planned items, no logged work) returns false.
// One round-trip: two EXISTS subqueries OR'd together (the fresh-goal common case would
// otherwise pay both serially).
export async function goalHasLoggedTraining(goalId: string): Promise<boolean> {
  const rows = await db.execute<{ trained: boolean }>(sql`
    SELECT (
      EXISTS (SELECT 1 FROM ${planItems} WHERE ${planItems.goalId} = ${goalId} AND ${planItems.actual} IS NOT NULL)
      OR EXISTS (SELECT 1 FROM ${daySummaries} WHERE ${daySummaries.goalId} = ${goalId})
    ) AS trained
  `);
  return rows.rows[0]?.trained ?? false;
}

export async function readUserState(userId: string) {
  const rows = await db.select().from(userState).where(eq(userState.userId, userId)).limit(1);
  return rows[0] ?? null;
}

export async function setSelectedGoalId(userId: string, goalId: string | null) {
  await db
    .insert(userState)
    .values({ userId, selectedGoalId: goalId, updatedAt: new Date() })
    .onConflictDoUpdate({ target: userState.userId, set: { selectedGoalId: goalId, updatedAt: new Date() } });
}

// Whether the user has muted the in-chat notifications opt-in offer (C1b). Null
// notifyPromptMutedAt — or no user_state row yet — means "not muted".
export async function isNotifyPromptMuted(userId: string): Promise<boolean> {
  const rows = await db
    .select({ mutedAt: userState.notifyPromptMutedAt })
    .from(userState)
    .where(eq(userState.userId, userId))
    .limit(1);
  return rows[0]?.mutedAt != null;
}

export async function muteNotifyPrompt(userId: string, at: Date): Promise<void> {
  await db
    .insert(userState)
    .values({ userId, notifyPromptMutedAt: at, updatedAt: at })
    .onConflictDoUpdate({
      target: userState.userId,
      set: { notifyPromptMutedAt: at, updatedAt: at },
    });
}

// "What the user is viewing." The pointer may name a draft or the active goal; if it's
// unset or dangling we fall back to the status-based active goal. Lifecycle paths use
// getActiveGoal directly — this is for VIEW paths only.
export async function getSelectedGoal(userId: string) {
  const st = await readUserState(userId);
  if (st?.selectedGoalId) {
    const g = await getGoalById(userId, st.selectedGoalId);
    if (g) return g;
  }
  return getActiveGoal(userId);
}

// Switcher list: every non-draft goal, active pinned first, then most-recently-active.
export async function listUserGoals(userId: string) {
  return db
    .select()
    .from(goals)
    .where(and(eq(goals.userId, userId), sql`${goals.status} <> 'draft'`))
    .orderBy(sql`(${goals.status} = 'active') desc`, desc(goals.lastActivityAt));
}

// Top-N non-active, non-draft goals for the [OTHER_GOALS] context block.
export async function listOtherGoals(userId: string, limit: number) {
  return db
    .select()
    .from(goals)
    .where(
      and(eq(goals.userId, userId), sql`${goals.status} not in ('active','draft')`),
    )
    .orderBy(desc(goals.lastActivityAt))
    .limit(limit);
}

// Same as listOtherGoals but left-joined to goal_profile, extracting the one-line
// outcome/statement summary so the [OTHER_GOALS] context block can describe each goal
// without loading its full workbook. `outcome` is written by the close_day job; until
// then (or for paused goals) it's null and the renderer falls back to `statement`.
export async function listOtherGoalsWithOutcome(userId: string, limit: number) {
  return db
    .select({
      id: goals.id,
      name: goals.name,
      status: goals.status,
      completedAt: goals.completedAt,
      lastActivityAt: goals.lastActivityAt,
      outcome: sql<string | null>`${goalProfile.data}->>'outcome'`,
      statement: sql<string | null>`${goalProfile.data}->>'statement'`,
    })
    .from(goals)
    .leftJoin(goalProfile, eq(goalProfile.goalId, goals.id))
    .where(
      and(eq(goals.userId, userId), sql`${goals.status} not in ('active','draft')`),
    )
    .orderBy(desc(goals.lastActivityAt))
    .limit(limit);
}

export async function touchGoalActivity(goalId: string) {
  await db.update(goals).set({ lastActivityAt: new Date() }).where(eq(goals.id, goalId));
}

// ---- Terms acceptance ----

// True iff the user has an acceptance row at the CURRENT TERMS_VERSION. A row at any
// older version does not count — bumping TERMS_VERSION re-gates everyone.
export async function hasAcceptedCurrentTerms(userId: string): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(legalAcceptances)
    .where(
      and(eq(legalAcceptances.userId, userId), eq(legalAcceptances.version, TERMS_VERSION)),
    )
    .limit(1);
  return rows.length > 0;
}

// The consents granted at acceptance time; persisted verbatim to legal_acceptances.consents.
export type GrantedConsents = { terms: boolean; health: boolean; adult18: boolean };

// Idempotent: re-accepting the same version keeps the first acceptedAt and consents (the
// meaningful consent record), enforced by the unique (user, version) index.
export async function recordTermsAcceptance(
  userId: string,
  consents: GrantedConsents,
): Promise<void> {
  await db
    .insert(legalAcceptances)
    .values({ userId, version: TERMS_VERSION, consents })
    .onConflictDoNothing({ target: [legalAcceptances.userId, legalAcceptances.version] });
}

export async function readUserProfile(userId: string) {
  const rows = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  return rows[0] ?? null;
}

export async function readGoalProfile(goalId: string) {
  const rows = await db.select().from(goalProfile).where(eq(goalProfile.goalId, goalId)).limit(1);
  return rows[0] ?? null;
}

export async function readGoalWorkbook(goalId: string) {
  const rows = await db.select().from(goalWorkbook).where(eq(goalWorkbook.goalId, goalId)).limit(1);
  return rows[0] ?? null;
}

// Plan items for a goal within an inclusive [fromIso, toIso] date range, oldest first.
export async function listPlanItemsInRange(goalId: string, fromIso: string, toIso: string) {
  return db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        gte(planItems.plannedDate, fromIso),
        lte(planItems.plannedDate, toIso),
      ),
    )
    .orderBy(planItems.plannedDate);
}

// The plan window shown to the model as [PLAN] — see planWindowBounds in context.ts. A
// thin range read; the caller decides the span (now the start of this week through ~2
// weeks ahead, so already-planned NEXT-week days are always visible).
export async function listPlanWindow(goalId: string, startIso: string, endIso: string) {
  return listPlanItemsInRange(goalId, startIso, endIso);
}

export async function listPlanItemsForDay(goalId: string, dateIso: string) {
  return db
    .select()
    .from(planItems)
    .where(and(eq(planItems.goalId, goalId), eq(planItems.plannedDate, dateIso)))
    .orderBy(planItems.plannedDate);
}

// ---- Plan-safety lookups (feed src/server/agent/safety.ts validatePlanMutation) ----

// Shapes for the slices of planned/actual payloads we walk. Soft on purpose: stored
// payloads may predate current schema fields, so everything is optional and we read
// defensively rather than re-validating with the Zod schema here.
type LoadEx = { exercise_name?: string; exercise_slug?: string; weight_kg?: number | 'BW' | { min: number; max: number } };
type WalkBlocks = { blocks?: Array<{ exercises?: Array<Record<string, unknown>> }> } | null | undefined;

// The map key validatePlanMutation looks up by — slug first, name fallback, both trimmed.
// MUST match safety.ts's key derivation exactly, or the load check silently no-ops.
function loadKey(ex: { exercise_slug?: string; exercise_name?: string }): string | null {
  return ex.exercise_slug?.trim() || ex.exercise_name?.trim() || null;
}

// Most-recent numeric prior load per exercise key, for the goal's days BEFORE beforeDate.
// Walk newest-first; per row prefer `actual` (logged truth) over `planned`; keep the FIRST
// (most recent) numeric load seen per key. loadOfTarget gives identical number/range/'BW'
// semantics to the new-candidate side in validatePlanMutation, so the baseline and the
// candidate are derived the same way.
//
// Keying must match the CANDIDATE's slug-first key (validatePlanMutation), or the lookup
// silently misses. The catch: an `actual`-logged exercise carries no exercise_slug (it's a
// plain logged sets list keyed by name), while planned/candidate exercises usually DO carry
// a slug. To stop the logged truth from being orphaned under a name key the slug-bearing
// candidate never looks up, we map each row's planned exercise_name → exercise_slug and key
// the actual load under that slug (falling back to the actual's own name when the day had no
// matching planned slug). Its load is the max numeric set weight (most conservative).
export async function getPriorExerciseLoads(
  goalId: string,
  beforeDate: string,
): Promise<Record<string, number>> {
  const rows = await db
    .select({ planned: planItems.planned, actual: planItems.actual })
    .from(planItems)
    .where(and(eq(planItems.goalId, goalId), lt(planItems.plannedDate, beforeDate)))
    .orderBy(desc(planItems.plannedDate));

  const out: Record<string, number> = {};
  const remember = (key: string | null, load: number | null) => {
    if (key == null || load == null) return;
    if (!(key in out)) out[key] = load; // first seen wins (rows are newest-first)
  };

  for (const row of rows) {
    // Within this row, the slug the candidate would use for a given movement name (planned
    // exercises hold the slug; actual ones don't). First planned slug per name wins.
    const slugByName = new Map<string, string>();
    for (const block of (row.planned as WalkBlocks)?.blocks ?? []) {
      for (const ex of block.exercises ?? []) {
        const e = ex as { exercise_name?: string; exercise_slug?: string };
        const name = e.exercise_name?.trim();
        const slug = e.exercise_slug?.trim();
        if (name && slug && !slugByName.has(name)) slugByName.set(name, slug);
      }
    }
    // Logged truth first: each actual exercise's load is the max numeric set weight, keyed
    // by the day's planned slug for that movement (so a slug-bearing candidate matches it).
    for (const block of (row.actual as WalkBlocks)?.blocks ?? []) {
      for (const ex of block.exercises ?? []) {
        const e = ex as { exercise_name?: string; exercise_slug?: string; sets?: Array<{ weight_kg?: unknown }> };
        let maxLoad: number | null = null;
        for (const set of e.sets ?? []) {
          const w = loadOfTarget({ weight_kg: set.weight_kg as LoadEx['weight_kg'] });
          if (w != null && (maxLoad == null || w > maxLoad)) maxLoad = w;
        }
        const name = e.exercise_name?.trim();
        const key = e.exercise_slug?.trim() || (name ? slugByName.get(name) : undefined) || name || null;
        remember(key, maxLoad);
      }
    }
    // Then planned targets.
    for (const block of (row.planned as WalkBlocks)?.blocks ?? []) {
      for (const ex of block.exercises ?? []) {
        const e = ex as { exercise_name?: string; exercise_slug?: string; target?: { weight_kg?: LoadEx['weight_kg'] } };
        remember(loadKey(e), loadOfTarget({ weight_kg: e.target?.weight_kg }));
      }
    }
  }
  return out;
}

// Count distinct training-day dates in the Mon-Sun week of `anyDateInWeek`, EXCLUDING that
// date itself. The validator runs BEFORE the upsert, so a plain count neither sees a new
// candidate date nor double-counts a replaced one; the caller adds the candidate back as
// +1 (its date is a training day after the mutation, whether new or replacing). One
// plan_item per (goal, date), so a distinct-date count is a day count.
export async function countTrainingDaysInWeek(goalId: string, anyDateInWeek: string): Promise<number> {
  const { start, end } = mondayToSunday(anyDateInWeek);
  const rows = await db
    .select({ d: planItems.plannedDate })
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        gte(planItems.plannedDate, start),
        lte(planItems.plannedDate, end),
        ne(planItems.plannedDate, anyDateInWeek),
        inArray(planItems.type, [...PLAN_ITEM_TRAINING_TYPES]),
      ),
    );
  return new Set(rows.map((r) => r.d)).size;
}

// Mon-Sun ISO bounds for the local week containing `dateIso` (YYYY-MM-DD). Pure calendar
// arithmetic on the already-local date string — no timezone needed (the date is the user's
// local day). Mirrors context.ts currentWeekBounds (Monday start, Polish convention) but
// keyed on a date string, not a Date.
function mondayToSunday(dateIso: string): { start: string; end: string } {
  const base = new Date(`${dateIso}T00:00:00Z`);
  const dow = base.getUTCDay() === 0 ? 7 : base.getUTCDay(); // Sunday=7
  const monday = new Date(base);
  monday.setUTCDate(monday.getUTCDate() - (dow - 1));
  const sunday = new Date(monday);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  return { start: fmt(monday), end: fmt(sunday) };
}

// Past TRAINING plan_items (planned_date strictly before today) for a goal that have NO
// day_summaries row — i.e. training days the user never reported. "Unclosed" deliberately
// means an unreported TRAINING day: a `rest` day is nothing to close, so the same
// PLAN_ITEM_TRAINING_TYPES filter as findUnreportedTraining (the push nag) excludes it —
// keeping the /today banner, the agent's [UNCLOSED_DAYS] block, and the nag in agreement.
// A day with zero plan_items (never scheduled) is excluded by construction. Ordered
// oldest-first so callers can derive distinct dates and "earliest" cheaply. todayIso is the
// user's local (Europe/Warsaw) date — pass it in so callers/tests stay deterministic.
export async function listUnclosedDays(goalId: string, todayIso: string) {
  return db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        lt(planItems.plannedDate, todayIso),
        inArray(planItems.type, [...PLAN_ITEM_TRAINING_TYPES]),
        notExists(
          db
            .select({ one: sql`1` })
            .from(daySummaries)
            .where(
              and(
                eq(daySummaries.goalId, planItems.goalId),
                eq(daySummaries.date, planItems.plannedDate),
              ),
            ),
        ),
      ),
    )
    .orderBy(planItems.plannedDate);
}

// Recent chat history (newest-first), for seeding agent context on a server-initiated
// turn that has no incoming user message of its own.
export async function listRecentChatMessages(userId: string, goalId: string | null, limit = 10) {
  const cond = goalId
    ? and(eq(chatMessages.userId, userId), eq(chatMessages.goalId, goalId))
    : and(eq(chatMessages.userId, userId), isNull(chatMessages.goalId));
  return db
    .select({ role: chatMessages.role, content: chatMessages.content, createdAt: chatMessages.createdAt, metadata: chatMessages.metadata })
    .from(chatMessages)
    .where(cond)
    .orderBy(desc(chatMessages.createdAt))
    .limit(limit);
}

// The chat thread as the UI renders it: the newest 40 rows for the goal (NULL-goal fallback
// during onboarding), returned ASCENDING (oldest first) with the exact projection
// chatItemsFromRows consumes. Shared by the /chat page loader and GET /api/chat/history — the
// visibility re-sync must return byte-identical threads to a fresh page load, so the query
// lives in one place.
export async function listChatThreadRows(userId: string, goalId: string | null) {
  const cond = goalId
    ? and(eq(chatMessages.userId, userId), eq(chatMessages.goalId, goalId))
    : and(eq(chatMessages.userId, userId), isNull(chatMessages.goalId));
  const rows = await db
    .select({
      role: chatMessages.role,
      content: chatMessages.content,
      metadata: chatMessages.metadata,
      source: chatMessages.source,
      createdAt: chatMessages.createdAt,
      // The durable turn that authored this row, or NULL. Carried
      // onto the ChatItem so a history-merge can reconcile against a still-live in-session
      // turn — the live bubble and the persisted row share a turn_id, render once (D2).
      turnId: chatMessages.turnId,
    })
    .from(chatMessages)
    .where(cond)
    .orderBy(desc(chatMessages.createdAt))
    .limit(40);
  return rows.reverse();
}

export async function listRecentSessions(goalId: string, limit = 5) {
  return db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        eq(planItems.status, 'done'),
        isNotNull(planItems.completedAt),
      ),
    )
    .orderBy(desc(planItems.completedAt))
    .limit(limit);
}

export async function listChartDefs(goalId: string) {
  return db.select().from(charts).where(eq(charts.goalId, goalId)).orderBy(desc(charts.createdAt));
}

// ---- P3: job + unread-proactive helpers ----

export async function enqueueJob(args: {
  userId: string;
  goalId?: string | null;
  type: 'chat_turn' | 'close_day' | 'comeback_turn' | 'exercise_research' | 'manual' | 'compact_workbook';
  payload: Record<string, unknown>;
}): Promise<string> {
  const rows = await db
    .insert(agentJobs)
    .values({
      userId: args.userId,
      goalId: args.goalId ?? null,
      type: args.type,
      payload: args.payload,
      status: 'pending',
    })
    .returning({ id: agentJobs.id });
  const id = rows[0]?.id;
  if (!id) throw new Error('failed to enqueue job');
  return id;
}

// Thrown by enqueueChatTurnWithUserMessage when the `chat_turn`-only unique index
// (agent_jobs_one_active_per_user) rejects a second active chat turn. The ack maps this to
// `409 { rejected:'busy' }` (design Z, §6.1). A typed marker so the route doesn't sniff pg
// error codes itself — the DB-layer detail (SQLSTATE 23505) stays in this module.
export class ChatTurnForkConflictError extends Error {
  constructor() {
    super('a chat turn is already active for this user');
    this.name = 'ChatTurnForkConflictError';
  }
}

// Postgres unique-violation SQLSTATE. node-postgres surfaces it on the error's `code`, but
// drizzle (and other layers) may wrap the driver error, so walk the `cause` chain too —
// mirrors isForeignKeyViolation in src/server/exercises/reconcile.ts.
const UNIQUE_VIOLATION = '23505';
function isUniqueViolation(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && e != null; depth += 1) {
    if (typeof e === 'object' && 'code' in e && (e as { code?: unknown }).code === UNIQUE_VIOLATION) {
      return true;
    }
    e = typeof e === 'object' && 'cause' in e ? (e as { cause?: unknown }).cause : undefined;
  }
  return false;
}

// True when the user has an active (pending|running) `close_day` job. The ack rejects a chat
// send with `409 busy` while a close_day is active (design Z §6.1: composing is mutually
// exclusive with close_day, even though execution is serialized by the advisory lock). Not
// scoped to a goal/date — ANY active close_day blocks chat composition.
export async function hasActiveCloseDayJob(userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.userId, userId),
        eq(agentJobs.type, 'close_day'),
        sql`${agentJobs.status} in ('pending','running')`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

// True when the user has an active (pending|running) `comeback_turn` job. Fork-prevention for
// the comeback opener: unlike chat_turn there is NO DB unique index — the opener queues behind
// chat_turn/close_day via the runner's per-user advisory lock, so duplicate-suppression is an
// explicit ack guard (mirroring hasActiveCloseDayJob — same has*-returns-boolean convention).
// The n=1 check-then-enqueue race is accepted (same as findActiveCloseDayJob): at worst a
// second opener is enqueued in the narrow window before this commits, and the handler re-checks
// unclosed days at run time.
export async function hasActiveComebackJob(userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.userId, userId),
        eq(agentJobs.type, 'comeback_turn'),
        sql`${agentJobs.status} in ('pending','running')`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

// The C3 ack's single atomic write: insert the `chat_turn` job AND the user `chat_messages`
// row (stamped with `turn_id` = the new job id) in ONE transaction. Either both land or
// neither — a partial failure must never strand a user row without a job (history would show
// an unanswered message) or a job without its user message (the runner would drop-newest the
// wrong row and double the live message — see chat-turn.ts's "CONTRACT C3 MUST HONOR").
//
// The job insert hits agent_jobs_one_active_per_user first; a concurrent second chat's insert
// fails the constraint (SQLSTATE 23505) and we rethrow as ChatTurnForkConflictError → the ack
// rolls back (nothing committed) and returns 409 busy. `touchGoalActivity` runs in-tx too so
// recency advances atomically with the message.
export async function enqueueChatTurnWithUserMessage(args: {
  userId: string;
  goalId: string | null;
  // The job payload the runner reads. `goalId` here MUST equal the user row's goalId (the
  // start-of-turn selected goal) — the runner scopes history/comeback to payload.goalId.
  payload: Record<string, unknown>;
  userContent: string;
  // Same shape the chat ack route stores on the user row (photos / formAnswers /
  // exerciseContext), or null when empty. Typed as the metadata column accepts it.
  userMetadata: Record<string, unknown> | null;
}): Promise<string> {
  return db.transaction(async (tx) => {
    let jobId: string;
    try {
      const jobRows = await tx
        .insert(agentJobs)
        .values({
          userId: args.userId,
          goalId: args.goalId,
          type: 'chat_turn',
          payload: args.payload,
          status: 'pending',
        })
        .returning({ id: agentJobs.id });
      const id = jobRows[0]?.id;
      if (!id) throw new Error('failed to enqueue chat_turn job');
      jobId = id;
    } catch (err) {
      // The chat_turn-only partial unique index is the ONLY unique constraint reachable from
      // this insert (the chat_turn row carries no other uniquely-indexed column), so a 23505
      // here unambiguously means a concurrent active chat turn → fork conflict.
      if (isUniqueViolation(err)) throw new ChatTurnForkConflictError();
      throw err;
    }

    await tx.insert(chatMessages).values({
      userId: args.userId,
      role: 'user',
      source: 'chat',
      content: args.userContent,
      metadata: args.userMetadata,
      goalId: args.goalId,
      turnId: jobId,
    });

    if (args.goalId) {
      await tx.update(goals).set({ lastActivityAt: new Date() }).where(eq(goals.id, args.goalId));
    }

    return jobId;
  });
}

// The idempotency-key re-attach lookup (§16 m7). A lost ack (the tx committed but the HTTP
// response never reached a flaky client) → the client retries the SAME logical send carrying
// the SAME client-generated `requestId`. Without this, the retry's insert fails the
// one-active-chat unique index → a spurious 409 busy on the user's OWN in-flight turn; and once
// the original turn has FINISHED there is no active row to collide with, so the retry silently
// forks a brand-new turn — a duplicate user message + a second LLM-billed run. So the lookup
// must cover a chat_turn whose payload carries that requestId whether it is still active OR
// already terminal, and re-attach (return its id) instead of inserting a second turn.
//
// Terminal is safe to re-attach to: the turn-stream SSE replays a done/failed job's persisted
// agent_job_events (including the final reply) and closes cleanly (src/server/jobs/turn-stream.ts),
// so a retry that lands after completion still gets the full reply. Status set:
//   - 'pending','running' — the original active case.
//   - 'done','failed'     — a lost ack that landed after the turn finished. 'failed' is INCLUDED
//     because the client's deliberate retryFailedTurn (useChatStream) mints a FRESH requestId, so
//     a same-requestId hit on a failed turn is always a lost ack, never a user-initiated retry —
//     re-attaching lets the client re-stream the failure rather than re-run the turn.
//   - 'cancelled' is EXCLUDED — a superseded turn produced no reply worth re-tailing.
//
// Bounded to a recent window (10 min, comfortably past turnMaxMs()) so a stale requestId from a
// much-later reload can't match an old turn, and the scan stays over the user's few recent jobs
// (userId is indexed; at n=1 the `payload->>'requestId'` filter over that is fine — no new index).
// The window is computed SERVER-SIDE (now() - interval) to avoid a JS-Date-vs-PG-µs comparison.
//
// Race note: the ack's check-then-insert is NOT atomic, so an exact concurrent race (the
// retry arrives before the original tx commits) can still 409 — accepted; the common case
// (a lost ack retried seconds after commit) re-attaches.
export async function findRecentChatTurnByRequestId(
  userId: string,
  requestId: string,
): Promise<string | null> {
  const rows = await db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.userId, userId),
        eq(agentJobs.type, 'chat_turn'),
        sql`${agentJobs.status} in ('pending','running','done','failed')`,
        sql`${agentJobs.payload}->>'requestId' = ${requestId}`,
        sql`${agentJobs.createdAt} > now() - interval '10 minutes'`,
      ),
    )
    .orderBy(desc(agentJobs.createdAt))
    .limit(1);
  return rows[0]?.id ?? null;
}

// The user's active (pending|running) chat_turn id for the SELECTED goal, for the chat page
// loader to re-attach the resumable stream + show the in-bubble working card on reopen (spec §11,
// the "looked lost" fix). chat_turn ONLY — background turns (close_day/comeback_turn) surface via
// the bottom running-jobs strip, not an in-bubble bubble.
//
// MUST be goal-scoped to match the page loader's goal-scoped history read (the unique index is
// per-USER, not per-(user,goal), so the single active chat_turn may belong to a different goal —
// or to the pre-goal NULL bucket — than the one currently selected). Seeding an in-flight turn
// from goal A into goal B's thread would render a lone working bubble whose user message was
// filtered out of `initial` (the "selected vs active goal" gotcha). `selectedGoalId === null`
// (onboarding / between goals) matches only the NULL bucket, mirroring the history `goalCond`.
export async function findActiveChatTurn(
  userId: string,
  selectedGoalId: string | null,
): Promise<string | null> {
  const rows = await db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(and(
      eq(agentJobs.userId, userId),
      eq(agentJobs.type, 'chat_turn'),
      sql`${agentJobs.status} in ('pending','running')`,
      selectedGoalId ? eq(agentJobs.goalId, selectedGoalId) : isNull(agentJobs.goalId),
    ))
    .orderBy(desc(agentJobs.createdAt))
    .limit(1);
  return rows[0]?.id ?? null;
}

// The close-day enqueue guard: an existing PENDING close_day job for the same
// (user, goal, date) is reused instead of duplicated. Only pending — a running job
// snapshotted the day's items at claim time, so it cannot see a save that landed
// mid-run; reusing it would review stale state and the reconcile step could mark
// the just-saved session skipped. Not transactional with the insert — at n=1 the
// residual race is accepted.
export async function findActiveCloseDayJob(
  userId: string,
  goalId: string,
  dateIso: string,
): Promise<string | null> {
  const rows = await db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.userId, userId),
        eq(agentJobs.goalId, goalId),
        eq(agentJobs.type, 'close_day'),
        eq(agentJobs.status, 'pending'),
        sql`${agentJobs.payload}->>'date' = ${dateIso}`,
      ),
    )
    .limit(1);
  return rows[0]?.id ?? null;
}

export async function appendWorkbookNote(goalId: string, userId: string, note: string): Promise<void> {
  await db.insert(workbookNotes).values({ goalId, userId, note });
}

// "Live" notes = created strictly after the goal's watermark, oldest-first. The watermark is
// read SERVER-SIDE (a correlated subquery on goal_workbook.last_compacted_at), NOT passed in as
// a JS Date: node-postgres truncates timestamptz µs→ms on read, so a Date param would compare a
// just-folded note's µs created_at as still `> watermark` and re-surface (re-fold) it every
// cycle. Comparing in-SQL keeps full precision. NULL watermark (never compacted) → epoch = all live.
function liveNoteWhere(goalId: string) {
  const watermark = db
    .select({ w: goalWorkbook.lastCompactedAt })
    .from(goalWorkbook)
    .where(eq(goalWorkbook.goalId, goalId));
  return and(
    eq(workbookNotes.goalId, goalId),
    gt(workbookNotes.createdAt, sql`coalesce(${watermark}, 'epoch'::timestamptz)`),
  );
}

export async function listLiveWorkbookNotes(goalId: string) {
  return db.select().from(workbookNotes).where(liveNoteWhere(goalId)).orderBy(asc(workbookNotes.createdAt));
}

export async function liveWorkbookNoteChars(goalId: string): Promise<number> {
  const rows = await db
    .select({ n: sql<string>`coalesce(sum(length(${workbookNotes.note})), 0)` })
    .from(workbookNotes)
    .where(liveNoteWhere(goalId));
  return Number(rows[0]?.n ?? 0);
}

// Optimistic fold: write the rewritten A and advance the watermark to the newest folded note's
// EXACT created_at (read server-side by id to keep µs precision; null = prune-only, watermark
// left unchanged), but ONLY if the row's watermark still matches `expectedWatermark` at ms
// precision (no concurrent compaction won first). Returns false when a concurrent run advanced it.
export async function foldWorkbook(
  goalId: string,
  newMarkdown: string,
  newestFoldedNoteId: string | null,
  expectedWatermark: Date | null,
): Promise<boolean> {
  const res = await db
    .update(goalWorkbook)
    .set({
      markdown: newMarkdown,
      updatedAt: new Date(),
      // Advance the watermark to the newest FOLDED note's EXACT created_at, read server-side so
      // it keeps microsecond precision. A JS Date round-trip truncates µs→ms; storing the ms
      // value would leave that note's created_at (µs) strictly > the watermark, so the strict-`>`
      // live-notes filter would re-surface and re-fold it on the next run — every cycle
      // double-applying its boundary note. COALESCE guards the impossible missing-note case.
      // When no note was folded (prune-only), omit lastCompactedAt entirely so it's left as-is.
      ...(newestFoldedNoteId !== null
        ? {
            lastCompactedAt: sql`coalesce((select ${workbookNotes.createdAt} from ${workbookNotes} where ${workbookNotes.id} = ${newestFoldedNoteId}), ${goalWorkbook.lastCompactedAt})`,
          }
        : {}),
    })
    .where(
      and(
        eq(goalWorkbook.goalId, goalId),
        expectedWatermark === null
          ? isNull(goalWorkbook.lastCompactedAt)
          // Compare at MILLISECOND precision. `last_compacted_at` is timestamptz
          // (microsecond precision in Postgres — e.g. a now()/migration-backfilled value like
          // ...918059), but node-postgres parses it into a JS Date (millisecond precision, .918)
          // on read, so `expectedWatermark` has already lost the microseconds. A plain
          // `= expectedWatermark` then never matches a sub-millisecond stored value, so the
          // optimistic CAS spuriously reports "superseded" and the fold silently no-ops. Truncate
          // the stored column to milliseconds so the round-tripped Date compares equal.
          : sql`date_trunc('milliseconds', ${goalWorkbook.lastCompactedAt}) = ${expectedWatermark}`,
      ),
    )
    .returning({ goalId: goalWorkbook.goalId });
  return res.length > 0;
}

// An already-active (pending|running) compaction job for this goal, for enqueue dedup.
export async function findActiveCompactionJob(goalId: string): Promise<string | null> {
  const rows = await db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.goalId, goalId),
        eq(agentJobs.type, 'compact_workbook'),
        inArray(agentJobs.status, ['pending', 'running']),
      ),
    )
    .limit(1);
  return rows[0]?.id ?? null;
}

// Count of DISTINCT exercise-research slugs a user enqueued since `since` (the per-user
// daily-cap input). Reads agent_jobs payload->>'slug'; distinct so re-enqueues of the
// same exercise (reconciler heals) don't inflate the count toward the cap.
export async function countDistinctResearchSlugsSince(userId: string, since: Date): Promise<number> {
  const rows = await db
    .select({ n: sql<string>`count(distinct ${agentJobs.payload}->>'slug')` })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.userId, userId),
        eq(agentJobs.type, 'exercise_research'),
        gt(agentJobs.createdAt, since),
      ),
    );
  return Number(rows[0]?.n ?? 0);
}

// Claim the oldest pending job whose user has no other running job, atomically bumping its
// `attempt` and discarding any partial transcript from a prior (recovered) run.
//
// Why DELETE-then-UPDATE in one statement: a re-claim only ever happens PRE-terminal (the
// recovery sweep resets a stale 'running' row back to 'pending'; terminal rows are never
// re-claimed). The partial `agent_job_events` from the dead attempt are therefore garbage —
// clearing them restores a clean replay for the new attempt (§7). The CTE picks+locks the
// candidate, deletes its events, then flips it to 'running' with `attempt = attempt + 1`,
// all in one round-trip so RETURNING reflects the freshly-bumped attempt. A first claim
// deletes zero events and sets attempt 1; a re-claim deletes the stale transcript and bumps
// further. `attempt` is a monotonic counter (not an exact retry count).
//
// The advisory lock ensures at most one job per user runs concurrently; SKIP LOCKED lets
// other workers pick a different user's job in parallel.
//
// PER-USER EXCLUSION (bounded cross-user concurrency, JOB_CONCURRENCY): the runner holds a
// SESSION-scoped `pg_advisory_lock(hashtext(user_id))` on the SAME key for a running job's whole
// lifetime (src/server/jobs/exec-lock.ts). Session and xact advisory locks share one lock space,
// so the `pg_try_advisory_xact_lock(hashtext(j.user_id))` below FAILS for any user with a running
// job → that user's rows are skipped and the claimer picks a different user's job. The two key
// expressions MUST stay byte-identical (`hashtext(<the user_id text>)`); if you change one, change
// the other, or the exclusion breaks and a user could run two jobs at once.
// Raw SQL because Drizzle doesn't model SKIP LOCKED / CTE ergonomically. `db.execute`
// returns raw pg rows (snake_case), so we alias the columns to the camelCase names that
// match `agentJobs.$inferSelect`.
export async function claimNextJob(): Promise<typeof agentJobs.$inferSelect | null> {
  const result = await db.execute<typeof agentJobs.$inferSelect>(sql`
    WITH claimed AS (
      SELECT j.id
      FROM agent_jobs j
      WHERE j.status = 'pending'
        AND pg_try_advisory_xact_lock(hashtext(j.user_id))
      -- Chat-priority (C4): an interactive chat_turn is claimed before background types
      -- (exercise_research/close_day) when both are pending for any user, then oldest-first
      -- within a class. Keeps chat latency low without changing the SKIP LOCKED / advisory-
      -- lock claim semantics below (the priority is purely the row-ordering of candidates).
      ORDER BY (CASE WHEN j.type = 'chat_turn' THEN 0 ELSE 1 END), j.created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    ),
    cleared AS (
      DELETE FROM agent_job_events WHERE job_id = (SELECT id FROM claimed)
    )
    UPDATE agent_jobs
    SET status = 'running',
        started_at = now(),
        heartbeat_at = now(),
        attempt = agent_jobs.attempt + 1
    WHERE id = (SELECT id FROM claimed)
    RETURNING
      id,
      user_id        AS "userId",
      goal_id        AS "goalId",
      type,
      payload,
      status,
      created_at     AS "createdAt",
      started_at     AS "startedAt",
      completed_at   AS "completedAt",
      error,
      heartbeat_at   AS "heartbeatAt",
      attempt;
  `);
  return result.rows[0] ?? null;
}

// Terminal write, guarded on (id, attempt) AND status='running' (§16 M2). The attempt guard
// makes a superseded attempt's write a no-op (updates 0 rows); the status guard makes the
// FIRST terminal write win — once a row is done/failed, a later zombie that ran under the
// SAME attempt (e.g. after the turnMaxMs() timeout already marked it failed) cannot flip it
// back. DB `now()` for completed_at unifies the clock (the M2 note — not a JS Date).
export async function markJobDone(jobId: string, attempt: number): Promise<void> {
  await db.execute(sql`
    UPDATE agent_jobs
    SET status = 'done', completed_at = now()
    WHERE id = ${jobId} AND attempt = ${attempt} AND status = 'running'
  `);
}

export async function markJobFailed(jobId: string, attempt: number, error: string): Promise<void> {
  await db.execute(sql`
    UPDATE agent_jobs
    SET status = 'failed', completed_at = now(), error = ${error}
    WHERE id = ${jobId} AND attempt = ${attempt} AND status = 'running'
  `);
}

// Un-claim a job back to 'pending' without running it. Used when the runner claimed a
// serialized job but couldn't acquire the per-user execution lock (another flow for that
// user is already executing); the job is retried on a later claim. Also bumps `attempt` so
// a contended/exception requeue is counted (the A-LOCK Stage-B minor). claimNextJob bumps
// again on the next claim — that's fine: attempt is a monotonic counter, not an exact retry
// count, and a higher value only ever makes a stale zombie's guarded write more obviously
// stale.
export async function requeueJob(jobId: string): Promise<void> {
  await db.execute(sql`
    UPDATE agent_jobs
    SET status = 'pending', started_at = NULL, attempt = agent_jobs.attempt + 1
    WHERE id = ${jobId}
  `);
}

// Requeue a job to 'pending' ONLY if it is still the running attempt we think it is. Used by
// the graceful-shutdown drain: when the grace expires with a job still in flight, we requeue
// it so the NEXT boot re-claims it immediately instead of waiting out the ~90s stale sweep.
// Guarded on (id, attempt, status='running') EXACTLY like the terminal writes (markJobDone/
// markJobFailed) so the completed-then-requeued race is benign: if the in-flight dispatch
// reached its terminal state (done/failed) in the grace-expiry window, this matches 0 rows and
// leaves it alone — never resurrecting a finished turn. Distinct from requeueJob (unconditional),
// which is only used where the job was claimed-but-never-dispatched (exec-lock contention) so no
// terminal write can race it.
export async function requeueRunningJob(jobId: string, attempt: number): Promise<void> {
  await db.execute(sql`
    UPDATE agent_jobs
    SET status = 'pending', started_at = NULL, attempt = agent_jobs.attempt + 1
    WHERE id = ${jobId} AND attempt = ${attempt} AND status = 'running'
  `);
}

// Bump a running job's liveness marker. Called on a wall-clock setInterval by the runner
// (NOT loop-driven), so a long single tool call keeps the job alive and recovery never
// mistakes a slow-but-healthy worker for a dead one (§16 Md7).
export async function bumpHeartbeat(jobId: string): Promise<void> {
  await db.execute(sql`UPDATE agent_jobs SET heartbeat_at = now() WHERE id = ${jobId}`);
}

// Append a turn event, attempt-guarded (§16 M2): the insert lands ONLY if the job is still
// at the given attempt. A zombie old-attempt write (e.g. a turnMaxMs()-timed-out dispatch
// that kept running after the runner re-claimed the job) inserts 0 rows, so it cannot
// corrupt the new attempt's transcript. Conditional INSERT … SELECT … WHERE EXISTS rather
// than a check-then-insert so the guard is atomic with the write.
export async function appendJobEvent(
  jobId: string,
  attempt: number,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO agent_job_events (job_id, type, payload)
    SELECT ${jobId}, ${type}, ${JSON.stringify(payload)}::jsonb
    WHERE EXISTS (SELECT 1 FROM agent_jobs WHERE id = ${jobId} AND attempt = ${attempt})
  `);
}

// In-place liveness pulse for the in-flight turn's working card. Deliberately NOT appended to
// agent_job_events (no log bloat, no stale replay) — the turn stream re-emits changes as a
// non-resumable control frame. Callers treat it as best-effort and `.catch()` failures.
export async function updateJobActivity(jobId: string, phase: 'thinking' | 'writing'): Promise<void> {
  await db
    .update(agentJobs)
    .set({ activityAt: new Date(), activityPhase: phase })
    .where(eq(agentJobs.id, jobId));
}

export async function listJobEvents(jobId: string, sinceId = 0) {
  return db
    .select()
    .from(agentJobEvents)
    .where(and(eq(agentJobEvents.jobId, jobId), sql`${agentJobEvents.id} > ${sinceId}`))
    .orderBy(agentJobEvents.id);
}

// Recover stuck 'running' jobs whose lease has expired — they were claimed by a worker
// that died (crash, OOM, redeploy) without reaching a terminal state. Liveness keys off
// `heartbeat_at` (timer-driven, bumped every TURN_HEARTBEAT_MS by the running worker), so
// a slow-but-healthy job is NOT recovered regardless of how long a single tool call takes
// (§16 Md7). `heartbeat_at` is set at claim and on every bump; we COALESCE to `started_at`
// only as a legacy fallback for any pre-heartbeat row. Reset to 'pending' (clearing
// started_at) so a later claim re-runs it. The cutoff uses DB `now()` so there is one
// clock. Returns the count reset.
export async function recoverStuckJobs(maxStaleMs = RECOVERY_STALE_MS): Promise<number> {
  const result = await db.execute<{ id: string }>(sql`
    UPDATE agent_jobs
    SET status = 'pending', started_at = NULL
    WHERE status = 'running'
      AND coalesce(heartbeat_at, started_at) < now() - make_interval(secs => ${maxStaleMs / 1000})
    RETURNING id;
  `);
  return result.rows.length;
}

// Pending-age watchdog (§16 Md5). FAIL — not re-pend — a serialized-type turn
// (`chat_turn`/`close_day`/`comeback_turn`) that has sat in `status='pending'` longer than
// `maxAgeMs`: the
// runner thread that should have claimed it died while the web server kept running, so it's
// orphaned. Failing it (vs re-pending) is deliberate and load-bearing: a `failed` row drops
// out of the one-active-chat unique index (so a retry no longer 409s) AND out of the running-
// jobs poll (status IN pending,running), so the composer unlocks and the F1 failed-terminal /
// forceSettle UX applies. Re-pending would just re-arm the same lock with no worker to clear
// it. `exercise_research` is excluded by construction: it runs concurrently and can
// legitimately backlog — it's not a composer concern, and failing it would drop real work.
// The age cutoff and `completed_at` both use DB `now()` (one clock), mirroring
// recoverStuckJobs. Returns the count failed.
export async function recoverStuckPending(maxAgeMs = pendingMaxMs()): Promise<number> {
  const result = await db.execute<{ id: string }>(sql`
    UPDATE agent_jobs
    SET status = 'failed', completed_at = now(), error = ${'pending watchdog: not claimed within budget'}
    WHERE status = 'pending'
      AND type IN ('chat_turn', 'close_day', 'comeback_turn')
      AND created_at < now() - make_interval(secs => ${maxAgeMs / 1000})
    RETURNING id;
  `);
  return result.rows.length;
}

export async function countUnreadProactive(
  userId: string,
  goalId: string | null,
): Promise<number> {
  const cond = goalId
    ? and(
        eq(chatMessages.userId, userId),
        eq(chatMessages.source, 'proactive'),
        isNull(chatMessages.readAt),
        eq(chatMessages.goalId, goalId),
      )
    : and(
        eq(chatMessages.userId, userId),
        eq(chatMessages.source, 'proactive'),
        isNull(chatMessages.readAt),
        isNull(chatMessages.goalId),
      );
  const rows = await db.select({ n: count() }).from(chatMessages).where(cond);
  return rows[0]?.n ?? 0;
}

// Total proactive messages ever written for a user, across all goals. User-scoped (not
// goal-scoped) because its one consumer — the first-proactive install CTA — is a per-user/
// device concern, not a per-goal one.
export async function countProactiveForUser(userId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(chatMessages)
    .where(and(eq(chatMessages.userId, userId), eq(chatMessages.source, 'proactive')));
  return rows[0]?.n ?? 0;
}

export async function markProactiveRead(
  userId: string,
  goalId: string | null,
  ids?: string[],
): Promise<number> {
  // Mark ONLY the exact delivered rows read, matched by id. Do NOT bound by a read-back
  // `created_at` Date: node-postgres truncates timestamptz µs→ms on read, so the newest
  // delivered row's stored (µs-precise) created_at sits strictly > an ms-truncated
  // `lte(created_at, upTo)` bound and never matches — leaving it unread, so the proactive
  // poller (which leans on isNull(read_at) for idempotency) re-delivers it forever. Matching
  // by exact id sidesteps precision entirely. Same hazard the workbook compaction CAS
  // documents at ~queries.ts:786 (foldWorkbook / liveNoteWhere). The caller (the poller)
  // holds the delivered rows, so a row inserted between its SELECT and this UPDATE is simply
  // not in `ids` and stays unread for the next poll. When `ids` is omitted, mark ALL unread
  // proactive (the chat page-load caller clears the whole thread on view).
  const idMatch = ids ? [inArray(chatMessages.id, ids)] : [];
  const cond = goalId
    ? and(
        eq(chatMessages.userId, userId),
        eq(chatMessages.source, 'proactive'),
        isNull(chatMessages.readAt),
        eq(chatMessages.goalId, goalId),
        ...idMatch,
      )
    : and(
        eq(chatMessages.userId, userId),
        eq(chatMessages.source, 'proactive'),
        isNull(chatMessages.readAt),
        isNull(chatMessages.goalId),
        ...idMatch,
      );
  // Return the rows touched so callers can tell whether anything was actually
  // unread — the chat page uses this to refresh the layout's unread badge only
  // when it had something to clear.
  const marked = await db
    .update(chatMessages)
    .set({ readAt: new Date() })
    .where(cond)
    .returning({ id: chatMessages.id });
  return marked.length;
}

// The runner's terminal handler writes a chat turn's assistant reply EXACTLY ONCE, keyed on
// turn_id, idempotent under re-run (§7 / C1). A recovered/re-claimed chat_turn replays the
// agent loop and reaches `final` again; upserting on chat_messages_assistant_turn_uq makes
// the second write REPLACE the existing reply (latest content + metadata win) rather than
// inserting a duplicate. The onConflictDoUpdate's `targetWhere` (NOT `where`) MUST match the
// partial index predicate (role='assistant' AND turn_id IS NOT NULL) or Postgres errors at
// runtime with "no unique constraint matching the ON CONFLICT specification".
export async function upsertAssistantTurnMessage(args: {
  turnId: string;
  userId: string;
  goalId: string | null;
  content: string;
  metadata: ChatMessageMetadata;
  // Delivery channel for the reply row. Default 'chat' (a live chat_turn). The comeback
  // opener runs as a BACKGROUND comeback_turn and is surfaced by the proactive poller, so it
  // passes 'proactive' (mirroring close_day's proactive_chat_message). The turn_id-keyed
  // partial index is source-agnostic, so idempotency on re-run is unaffected.
  source?: 'chat' | 'proactive';
}): Promise<void> {
  await db
    .insert(chatMessages)
    .values({
      userId: args.userId,
      goalId: args.goalId,
      role: 'assistant',
      source: args.source ?? 'chat',
      content: args.content,
      metadata: args.metadata,
      turnId: args.turnId,
    })
    .onConflictDoUpdate({
      target: chatMessages.turnId,
      // targetWhere (NOT the deprecated `where`, which Drizzle renders as the trailing UPDATE
      // WHERE) carries the partial-index predicate into the conflict TARGET so Postgres can
      // infer chat_messages_assistant_turn_uq. With plain `where` the target has no predicate
      // and Postgres errors "no unique or exclusion constraint matching the ON CONFLICT
      // specification" — every chat turn fails. Must MATCH the index predicate exactly.
      targetWhere: sql`${chatMessages.role} = 'assistant' and ${chatMessages.turnId} is not null`,
      set: { content: args.content, metadata: args.metadata },
    });
}

// ---- Day summaries ----

export async function upsertDaySummary(args: {
  userId: string;
  goalId: string;
  date: string;
  content: string;
}): Promise<void> {
  await db
    .insert(daySummaries)
    .values({
      userId: args.userId,
      goalId: args.goalId,
      date: args.date,
      content: args.content,
    })
    .onConflictDoUpdate({
      target: [daySummaries.goalId, daySummaries.date],
      set: { content: args.content, updatedAt: new Date() },
    });
}

export async function getDaySummary(goalId: string, dateIso: string) {
  const rows = await db
    .select()
    .from(daySummaries)
    .where(and(eq(daySummaries.goalId, goalId), eq(daySummaries.date, dateIso)))
    .limit(1);
  return rows[0] ?? null;
}

export async function listDaySummaries(goalId: string, fromIso: string, toIso: string) {
  return db
    .select()
    .from(daySummaries)
    .where(
      and(
        eq(daySummaries.goalId, goalId),
        gte(daySummaries.date, fromIso),
        lte(daySummaries.date, toIso),
      ),
    )
    .orderBy(daySummaries.date);
}

// ---- Push notifications ----

export async function listUsersWithPushSubscriptions(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ userId: pushSubscriptions.userId })
    .from(pushSubscriptions);
  return rows.map((r) => r.userId);
}

export async function listPushSubscriptions(userId: string) {
  return db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
}

export async function upsertPushSubscription(args: {
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
}): Promise<void> {
  await db
    .insert(pushSubscriptions)
    .values({
      userId: args.userId,
      endpoint: args.endpoint,
      p256dh: args.p256dh,
      auth: args.auth,
      userAgent: args.userAgent ?? null,
    })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: {
        userId: args.userId,
        p256dh: args.p256dh,
        auth: args.auth,
        userAgent: args.userAgent ?? null,
      },
    });
}

export async function deletePushSubscriptionByEndpoint(endpoint: string): Promise<void> {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}

export async function deletePushSubscriptionByEndpointForUser(args: {
  userId: string;
  endpoint: string;
}): Promise<void> {
  await db
    .delete(pushSubscriptions)
    .where(and(eq(pushSubscriptions.userId, args.userId), eq(pushSubscriptions.endpoint, args.endpoint)));
}

export async function touchPushSubscription(endpoint: string): Promise<void> {
  await db
    .update(pushSubscriptions)
    .set({ lastUsedAt: new Date() })
    .where(eq(pushSubscriptions.endpoint, endpoint));
}

export async function userHasPushSubscription(userId: string): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId))
    .limit(1);
  return rows.length > 0;
}

// A non-rest training planned for `dateIso` that is still unreported AND not part of a
// closed day. status='planned' is authoritative (report → 'done', skip → 'skipped');
// the day_summaries check covers "the day was closed" (= cleared). Mirrors the
// listUnclosedDays pattern.
export async function findUnreportedTraining(goalId: string, dateIso: string) {
  const rows = await db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        eq(planItems.plannedDate, dateIso),
        eq(planItems.status, 'planned'),
        // Training types only — the positive filter, sharing the single
        // PLAN_ITEM_TRAINING_TYPES source so it can't drift from the safety week-count query
        // if a new plan_items.type is ever added.
        inArray(planItems.type, [...PLAN_ITEM_TRAINING_TYPES]),
        notExists(
          db
            .select({ one: sql`1` })
            .from(daySummaries)
            .where(and(eq(daySummaries.goalId, goalId), eq(daySummaries.date, dateIso))),
        ),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function wasNotificationSent(
  userId: string,
  missedDate: string,
  kind: string,
): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(sentNotifications)
    .where(
      and(
        eq(sentNotifications.userId, userId),
        eq(sentNotifications.missedDate, missedDate),
        eq(sentNotifications.kind, kind),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function recordSentNotification(args: {
  userId: string;
  goalId: string | null;
  missedDate: string;
  kind: string;
}): Promise<void> {
  // onConflictDoNothing: the unique (user, date, kind) index makes concurrent ticks safe.
  await db
    .insert(sentNotifications)
    .values({
      userId: args.userId,
      goalId: args.goalId,
      missedDate: args.missedDate,
      kind: args.kind,
    })
    .onConflictDoNothing();
}

// Earliest planned TRAINING day strictly after `afterIso` (skips rest/close_day via the
// shared training-types filter). Powers the /today "Nadchodzące" look-ahead when today is
// empty. Mirrors findUnreportedTraining's shape.
export async function getNextTrainingDay(goalId: string, afterIso: string) {
  const rows = await db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        gt(planItems.plannedDate, afterIso),
        inArray(planItems.type, [...PLAN_ITEM_TRAINING_TYPES]),
      ),
    )
    .orderBy(planItems.plannedDate)
    .limit(1);
  return rows[0] ?? null;
}

// Total plan_items for a goal. Used to detect the goal's FIRST plan (0 -> >0 across a turn)
// for the plan-ready CTA. Mirrors countProactiveForUser.
export async function countPlanItems(goalId: string): Promise<number> {
  const rows = await db.select({ n: count() }).from(planItems).where(eq(planItems.goalId, goalId));
  return rows[0]?.n ?? 0;
}

// Has the user ever logged (or drafted) a session, across any goal? Gates the one-time
// autosave reassurance on /today. `actual IS NOT NULL` = the logger has been touched.
export async function hasEverLoggedSet(userId: string): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(planItems)
    .innerJoin(goals, eq(planItems.goalId, goals.id))
    .where(and(eq(goals.userId, userId), isNotNull(planItems.actual)))
    .limit(1);
  return rows.length > 0;
}

// Has the user ever closed a day, across any goal? day_summaries carries user_id directly,
// so no join. Gates the one-time close-day explainer on /today.
export async function hasEverClosedDay(userId: string): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(daySummaries)
    .where(eq(daySummaries.userId, userId))
    .limit(1);
  return rows.length > 0;
}
