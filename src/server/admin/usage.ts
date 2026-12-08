import { sql } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { USER_TZ } from '@/lib/format';

export const WINDOW_DAYS = 30;
const USER_LIMIT = 50;

export type ActivityStat = { source: string | null; model: string; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number };
export type DayStat = { date: string; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number; activities: ActivityStat[] };
export type UserUsage = { userId: string; email: string; name: string | null; lastActive: Date | null; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number; messages: number; sessions: number; photos: number; goals: number; activeGoalName: string | null; days: DayStat[] };
export type AdminUsage = { users: UserUsage[]; totalUsers: number; orphanCostUsd: number };

type UserRow = { userId: string; email: string; name: string | null; lastActive: Date | null; messages: number; sessions: number; photos: number; goals: number; activeGoalName: string | null };
type LlmRow = { userId: string; day: string; source: string | null; model: string; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number };

export function buildUsageTree(userRows: UserRow[], llmRows: LlmRow[], orphanCostUsd: number, totalUsers: number): AdminUsage {
  const byUser = new Map<string, LlmRow[]>();
  for (const r of llmRows) {
    const arr = byUser.get(r.userId) ?? [];
    arr.push(r);
    byUser.set(r.userId, arr);
  }

  const users: UserUsage[] = userRows.map((u) => {
    const rows = byUser.get(u.userId) ?? [];
    // group by day (rows already sorted newest-day-first by SQL; preserve via Map insertion order)
    const dayMap = new Map<string, LlmRow[]>();
    for (const r of rows) {
      const arr = dayMap.get(r.day) ?? [];
      arr.push(r);
      dayMap.set(r.day, arr);
    }
    const days: DayStat[] = [...dayMap.entries()].map(([date, drows]) => {
      const activities: ActivityStat[] = drows.map((r) => ({
        source: r.source, model: r.model, costUsd: r.costUsd,
        inTokens: r.inTokens, outTokens: r.outTokens, cachedTokens: r.cachedTokens, calls: r.calls,
      }));
      return {
        date,
        costUsd: sum(activities, (a) => a.costUsd),
        inTokens: sum(activities, (a) => a.inTokens),
        outTokens: sum(activities, (a) => a.outTokens),
        cachedTokens: sum(activities, (a) => a.cachedTokens),
        calls: sum(activities, (a) => a.calls),
        activities,
      };
    });
    return {
      userId: u.userId, email: u.email, name: u.name, lastActive: u.lastActive,
      costUsd: sum(days, (d) => d.costUsd),
      inTokens: sum(days, (d) => d.inTokens),
      outTokens: sum(days, (d) => d.outTokens),
      cachedTokens: sum(days, (d) => d.cachedTokens),
      calls: sum(days, (d) => d.calls),
      messages: u.messages, sessions: u.sessions, photos: u.photos, goals: u.goals,
      activeGoalName: u.activeGoalName, days,
    };
  });

  return { users, totalUsers, orphanCostUsd };
}

function sum<T>(arr: T[], f: (t: T) => number): number {
  return arr.reduce((acc, t) => acc + f(t), 0);
}

export async function getAdminUsage(now: Date = new Date()): Promise<AdminUsage> {
  const cutoff = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);

  const userRowsRaw = await db.execute(sql`
    SELECT u.id AS user_id, u.email, u.name,
      GREATEST(
        (SELECT MAX(cm.created_at) FROM chat_messages cm WHERE cm.user_id = u.id),
        (SELECT MAX(lc.ts)        FROM llm_calls lc    WHERE lc.user_id = u.id),
        (SELECT MAX(g.last_activity_at) FROM goals g   WHERE g.user_id = u.id)
      ) AS last_active,
      (SELECT COUNT(*) FROM chat_messages cm WHERE cm.user_id = u.id AND cm.role = 'user' AND cm.created_at >= ${cutoff}) AS messages,
      (SELECT COUNT(*) FROM plan_items pi JOIN goals g ON g.id = pi.goal_id WHERE g.user_id = u.id AND pi.status = 'done' AND pi.completed_at >= ${cutoff}) AS sessions,
      (SELECT COUNT(*) FROM photos p WHERE p.user_id = u.id AND p.status = 'sent' AND p.created_at >= ${cutoff}) AS photos,
      (SELECT COUNT(*) FROM goals g WHERE g.user_id = u.id) AS goals,
      (SELECT g.name FROM goals g WHERE g.user_id = u.id AND g.status = 'active' LIMIT 1) AS active_goal_name
    FROM "user" u
    ORDER BY last_active DESC NULLS LAST
    LIMIT ${USER_LIMIT}
  `);

  const userRows: UserRow[] = (userRowsRaw.rows as Record<string, unknown>[]).map((r) => ({
    userId: String(r.user_id),
    email: String(r.email),
    name: (r.name as string | null) ?? null,
    lastActive: r.last_active ? new Date(r.last_active as string) : null,
    messages: Number(r.messages),
    sessions: Number(r.sessions),
    photos: Number(r.photos),
    goals: Number(r.goals),
    activeGoalName: (r.active_goal_name as string | null) ?? null,
  }));

  const ids = userRows.map((u) => u.userId);
  let llmRows: LlmRow[] = [];
  if (ids.length > 0) {
    const llmRaw = await db.execute(sql`
      SELECT lc.user_id,
        to_char((lc.ts AT TIME ZONE ${USER_TZ})::date, 'YYYY-MM-DD') AS day,
        lc.source, lc.model,
        COALESCE(SUM(lc.cost_usd), 0)          AS cost_usd,
        COALESCE(SUM(lc.in_tokens), 0)         AS in_tokens,
        COALESCE(SUM(lc.out_tokens), 0)        AS out_tokens,
        COALESCE(SUM(lc.cache_read_tokens), 0) AS cached_tokens,
        COUNT(*)                               AS calls
      FROM llm_calls lc
      WHERE lc.user_id = ANY(${sql.param(ids)}::text[]) AND lc.ts >= ${cutoff}
      GROUP BY lc.user_id, day, lc.source, lc.model
      ORDER BY day DESC
    `);
    llmRows = (llmRaw.rows as Record<string, unknown>[]).map((r) => ({
      userId: String(r.user_id),
      day: String(r.day),
      source: (r.source as string | null) ?? null,
      model: String(r.model),
      costUsd: Number(r.cost_usd),
      inTokens: Number(r.in_tokens),
      outTokens: Number(r.out_tokens),
      cachedTokens: Number(r.cached_tokens),
      calls: Number(r.calls),
    }));
  }

  const orphanRaw = await db.execute(sql`
    SELECT COALESCE(SUM(cost_usd), 0) AS orphan_cost FROM llm_calls WHERE user_id IS NULL AND ts >= ${cutoff}
  `);
  const orphanCostUsd = Number((orphanRaw.rows[0] as Record<string, unknown>)?.orphan_cost ?? 0);

  const totalRaw = await db.execute(sql`SELECT COUNT(*) AS n FROM "user"`);
  const totalUsers = Number((totalRaw.rows[0] as Record<string, unknown>)?.n ?? 0);

  return buildUsageTree(userRows, llmRows, orphanCostUsd, totalUsers);
}
