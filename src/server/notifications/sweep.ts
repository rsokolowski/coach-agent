import { formatUserDateTime } from '@/lib/format';
import type { NagKind } from '@/server/notifications/copy';

// The orchestration below pulls in the DB query layer (→ db/client, which throws without
// DATABASE_URL) and the LLM-backed copy generator. Those are loaded LAZILY inside the
// async functions so that merely importing the pure `dueSweeps`/types (e.g. from the
// timing unit test) does not drag in a live DB connection. (No real DB in tests.)

export type SweepKind = NagKind;
export type SweepRun = { kind: SweepKind; missedDate: string };
export type SweepState = { lastEvening: string | null; lastMorning: string | null };

const EVENING_HOUR = 20;
const MORNING_HOUR = 8;

// Calendar arithmetic on a YYYY-MM-DD string (anchored at UTC noon to dodge DST edges).
function addDaysIso(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

// Pure: given the current instant and the last-run markers, decide which slots are due.
// Evening (>=20:00) nags about yesterday; morning (>=08:00) about two days ago. Both are
// gated to once-per-Warsaw-date via the markers; correctness against restarts comes from
// the sent_notifications dedup, so these markers are only an optimization.
export function dueSweeps(now: Date, state: SweepState): { runs: SweepRun[]; next: SweepState } {
  const local = formatUserDateTime(now); // "YYYY-MM-DD HH:MM" in Europe/Warsaw
  const today = local.slice(0, 10);
  const hour = Number(local.slice(11, 13));

  const runs: SweepRun[] = [];
  let { lastEvening, lastMorning } = state;

  if (hour >= EVENING_HOUR && lastEvening !== today) {
    runs.push({ kind: 'missed_report_evening', missedDate: addDaysIso(today, -1) });
    lastEvening = today;
  }
  if (hour >= MORNING_HOUR && lastMorning !== today) {
    runs.push({ kind: 'missed_report_morning', missedDate: addDaysIso(today, -2) });
    lastMorning = today;
  }
  return { runs, next: { lastEvening, lastMorning } };
}

// plan_items.planned is jsonb; the title lives at planned.title (see shapes.ts).
function planItemTitle(item: { planned: unknown }): string {
  const planned = item.planned as { title?: string } | null;
  return planned?.title?.trim() || 'Trening';
}

async function nagUser(userId: string, run: SweepRun): Promise<void> {
  const {
    deletePushSubscriptionByEndpoint,
    findUnreportedTraining,
    getActiveGoal,
    listPushSubscriptions,
    recordSentNotification,
    touchPushSubscription,
    wasNotificationSent,
  } = await import('@/server/db/queries');
  const { generateNagCopy } = await import('@/server/notifications/copy');
  const { sendPush } = await import('@/server/notifications/webpush');

  const goal = await getActiveGoal(userId);
  if (!goal) return;
  const item = await findUnreportedTraining(goal.id, run.missedDate);
  if (!item) return;
  if (await wasNotificationSent(userId, run.missedDate, run.kind)) return;

  const copy = await generateNagCopy({
    userId,
    goalName: goal.name,
    itemTitle: planItemTitle(item),
    kind: run.kind,
  });
  const subs = await listPushSubscriptions(userId);
  const payload = {
    title: copy.title,
    body: copy.body,
    url: '/today',
    tag: `${run.missedDate}:${run.kind}`,
  };

  let anyOk = false;
  for (const sub of subs) {
    const res = await sendPush({ endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }, payload);
    if (res === 'ok') {
      anyOk = true;
      await touchPushSubscription(sub.endpoint);
    } else if (res === 'gone') {
      await deletePushSubscriptionByEndpoint(sub.endpoint);
    }
  }
  // Only record (and thus suppress future retries) if at least one device received it.
  if (anyOk) {
    await recordSentNotification({
      userId,
      goalId: goal.id,
      missedDate: run.missedDate,
      kind: run.kind,
    });
  }
}

export async function runMissedReportSweep(run: SweepRun): Promise<void> {
  const { listUsersWithPushSubscriptions } = await import('@/server/db/queries');
  const { log } = await import('@/server/log');
  const userIds = await listUsersWithPushSubscriptions();
  for (const userId of userIds) {
    try {
      await nagUser(userId, run);
    } catch (err) {
      log.error({ err, userId, run }, 'missed-report nag failed for user');
    }
  }
}

let sweepState: SweepState = { lastEvening: null, lastMorning: null };

// Called once per runner tick. Cheap when no slot is due (just a tz format + compares).
export async function maybeRunMissedReportSweep(now: Date = new Date()): Promise<void> {
  const { runs, next } = dueSweeps(now, sweepState);
  sweepState = next; // advance BEFORE running so a slow sweep can't double-fire next tick
  for (const run of runs) {
    await runMissedReportSweep(run);
  }
}

export function __resetSweepState(): void {
  sweepState = { lastEvening: null, lastMorning: null };
}
