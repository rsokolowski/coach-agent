import 'dotenv/config';
import { mkdir, copyFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@/server/db/client';
import {
  users,
  accounts,
  userProfile,
  userState,
  goals,
  goalProfile,
  goalWorkbook,
  workbookNotes,
  planItems,
  charts,
  daySummaries,
  chatMessages,
  photos,
  photoAnalysis,
  clips,
  clipAnalysis,
  legalAcceptances,
  feedback,
  agentJobs,
  agentJobEvents,
  pushSubscriptions,
  sentNotifications,
} from '@/server/db/schema';
import { getDataRoot, walkKb } from '@/server/kb/fs';
import { photoAbsPath } from '@/server/photos/fs';
import { clipAbsPath } from '@/server/clips/fs';
import { extForMime } from '@/server/photos/validate';
import { extForClipMime } from '@/server/clips/validate';
import { log } from '@/server/log';

// Standalone GDPR data-export tool (Art. 15 access / Art. 20 portability). Run on the prod host
// against the prod DB, like scripts/migrate.ts:
//
//   DATABASE_URL=... DATA_ROOT=/data pnpm tsx scripts/export-user-data.ts <email|userId> [outDir]
//
// READ-ONLY on the database — only SELECTs, never a mutation. It is the operator-side
// fulfilment of the export channel promised on /privacy (email the controller; within the
// Art. 12(3) one-month window). The set of tables exported is the symmetric counterpart of
// account deletion (src/server/account/delete.ts): every personal table that a deletion
// wipes is exported here, so export and erasure cover the same data.
//
// Deliberately OUT of scope: the de-identified ledger (llm_calls, agent_audit). Those rows
// are pseudonymised operational telemetry (set-null on user delete, not cascaded), not the
// data subject's own content — exporting them would leak nothing useful and re-identify a
// ledger we intentionally severed. The NextAuth `session` rows also cascade on delete but
// are excluded: they are opaque auth tokens (a session secret), not subject content, and
// exporting a live token would be a security own-goal. The screenshot blob on feedback rows
// is excluded from the JSON too (a raw bytea is not portable content); a `hasScreenshot` flag
// records its presence.

// A single user's exported rows, grouped by source table. Each value is the array of that
// user's rows (JSON-serialisable; Date columns serialise to ISO strings via JSON.stringify).
export interface UserDataRows {
  user: unknown[];
  accounts: unknown[];
  userProfile: unknown[];
  userState: unknown[];
  goals: unknown[];
  goalProfiles: unknown[];
  goalWorkbooks: unknown[];
  workbookNotes: unknown[];
  planItems: unknown[];
  charts: unknown[];
  daySummaries: unknown[];
  chatMessages: unknown[];
  photos: unknown[];
  photoAnalysis: unknown[];
  clips: unknown[];
  clipAnalysis: unknown[];
  legalAcceptances: unknown[];
  feedback: unknown[];
  agentJobs: unknown[];
  agentJobEvents: unknown[];
  pushSubscriptions: unknown[];
  sentNotifications: unknown[];
}

export interface FileManifestEntry {
  category: 'kb' | 'photo' | 'clip';
  relPath: string; // path inside the export bundle (under files/)
  bytes: number;
}

export interface ExportBundle {
  exportedAt: string; // ISO timestamp
  schemaVersion: 1;
  subject: { userId: string; email: string | null };
  // GDPR note carried in the bundle itself so the recipient understands the scope.
  notice: string;
  tables: UserDataRows;
  files: FileManifestEntry[];
}

const EXCLUDED_TABLES_NOTE =
  'Excludes the de-identified operational ledger (llm_calls, agent_audit): pseudonymised ' +
  "telemetry severed from the account on deletion, not the subject's own content. " +
  'Feedback screenshot blobs are referenced (hasScreenshot) but not inlined.';

// Pure bundle assembly: given already-fetched rows + a file manifest, shape the JSON
// bundle. No DB, no fs — unit-tested in tests/server/account/export-user-data.test.ts.
export function assembleBundle(args: {
  userId: string;
  email: string | null;
  rows: UserDataRows;
  files: FileManifestEntry[];
  now?: Date;
}): ExportBundle {
  return {
    exportedAt: (args.now ?? new Date()).toISOString(),
    schemaVersion: 1,
    subject: { userId: args.userId, email: args.email },
    notice: EXCLUDED_TABLES_NOTE,
    tables: args.rows,
    files: args.files,
  };
}

// Strip the raw screenshot bytea out of feedback rows: a Buffer is not portable JSON
// content, and inlining it bloats the bundle. Replace it with a boolean presence flag.
export function redactFeedbackRows(rows: { screenshot?: unknown }[]): unknown[] {
  return rows.map((r) => {
    const { screenshot, ...rest } = r;
    return { ...rest, hasScreenshot: screenshot != null };
  });
}

// Strip OAuth bearer secrets out of account rows before they leave in an export emailed
// to the subject. GDPR Art. 15(4) lets the controller withhold security material (the
// tokens) while still disclosing THAT the link exists + its non-secret metadata. We keep
// userId/provider/providerAccountId/type/scope/token_type/expires_at (and any other
// non-secret column) and drop the four bearer fields.
export function redactAccountRows(
  rows: {
    refresh_token?: unknown;
    access_token?: unknown;
    id_token?: unknown;
    session_state?: unknown;
  }[],
): unknown[] {
  return rows.map((r) => {
    const { refresh_token, access_token, id_token, session_state, ...rest } = r;
    return rest;
  });
}

// Drop the Gemini Files-API handles from clip rows: ~48h-expiring opaque Google plumbing,
// not subject content. Keep every other clip column.
export function redactClipRows(
  rows: {
    geminiFileName?: unknown;
    geminiFileUri?: unknown;
    geminiFileExpiresAt?: unknown;
  }[],
): unknown[] {
  return rows.map((r) => {
    const { geminiFileName, geminiFileUri, geminiFileExpiresAt, ...rest } = r;
    return rest;
  });
}

// Defensive: userId feeds fs paths (kb/photos/clips dirs). Mirror the check in
// account/delete.ts so a malformed id can never escape `${dataRoot}/users/`.
function assertSafeUserId(userId: string): void {
  if (!userId || userId === '.' || userId === '..' || /[/\\]/.test(userId)) {
    throw new Error(`export-user-data: invalid userId: ${JSON.stringify(userId)}`);
  }
}

async function resolveUser(idOrEmail: string): Promise<{ id: string; email: string | null }> {
  // A user id is a UUID; an email contains '@'. Try id first, then email.
  const byId = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, idOrEmail))
    .limit(1);
  if (byId[0]) return byId[0];

  const byEmail = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.email, idOrEmail))
    .limit(1);
  if (byEmail[0]) return byEmail[0];

  throw new Error(`no user found for "${idOrEmail}" (tried id and email)`);
}

async function fetchRows(userId: string): Promise<UserDataRows> {
  // Goal-scoped tables key off the user's goals; gather the ids first. inArray keeps each
  // child fetch to a single round-trip (vs a per-goal loop); the empty-id guard avoids an
  // `IN ()` against an empty set — mirrors the photo/clip/job pattern below.
  const userGoals = await db.select().from(goals).where(eq(goals.userId, userId));
  const goalIds = userGoals.map((g) => g.id as string);

  const photoRows = await db.select().from(photos).where(eq(photos.userId, userId));
  const photoIds = photoRows.map((p) => p.id as string);
  const clipRows = await db.select().from(clips).where(eq(clips.userId, userId));
  const clipIds = clipRows.map((c) => c.id as string);
  const jobRows = await db.select().from(agentJobs).where(eq(agentJobs.userId, userId));
  const jobIds = jobRows.map((j) => j.id as string);

  return {
    user: await db.select().from(users).where(eq(users.id, userId)),
    accounts: redactAccountRows(
      await db.select().from(accounts).where(eq(accounts.userId, userId)),
    ),
    userProfile: await db.select().from(userProfile).where(eq(userProfile.userId, userId)),
    userState: await db.select().from(userState).where(eq(userState.userId, userId)),
    goals: userGoals,
    goalProfiles:
      goalIds.length > 0
        ? await db.select().from(goalProfile).where(inArray(goalProfile.goalId, goalIds))
        : [],
    goalWorkbooks:
      goalIds.length > 0
        ? await db.select().from(goalWorkbook).where(inArray(goalWorkbook.goalId, goalIds))
        : [],
    // Keyed by user_id, not goal ids: notes are un-FK'd to goals and outlive goal
    // deletion, so goal-scoping would drop an archived goal's still-personal notes.
    workbookNotes: await db.select().from(workbookNotes).where(eq(workbookNotes.userId, userId)),
    planItems:
      goalIds.length > 0
        ? await db.select().from(planItems).where(inArray(planItems.goalId, goalIds))
        : [],
    charts:
      goalIds.length > 0
        ? await db.select().from(charts).where(inArray(charts.goalId, goalIds))
        : [],
    daySummaries: await db.select().from(daySummaries).where(eq(daySummaries.userId, userId)),
    chatMessages: await db.select().from(chatMessages).where(eq(chatMessages.userId, userId)),
    photos: photoRows,
    // photo_analysis / clip_analysis / agent_job_events cascade-delete through their parent
    // rows (photos / clips / agent_jobs), so they are personal content and must be exported
    // for export↔erasure symmetry. inArray keeps each to a single round-trip; empty-id guards
    // avoid an `IN ()` against an empty set.
    photoAnalysis:
      photoIds.length > 0
        ? await db.select().from(photoAnalysis).where(inArray(photoAnalysis.photoId, photoIds))
        : [],
    clips: redactClipRows(clipRows),
    clipAnalysis:
      clipIds.length > 0
        ? await db.select().from(clipAnalysis).where(inArray(clipAnalysis.clipId, clipIds))
        : [],
    legalAcceptances: await db
      .select()
      .from(legalAcceptances)
      .where(eq(legalAcceptances.userId, userId)),
    feedback: redactFeedbackRows(
      await db.select().from(feedback).where(eq(feedback.userId, userId)),
    ),
    agentJobs: jobRows,
    agentJobEvents:
      jobIds.length > 0
        ? await db.select().from(agentJobEvents).where(inArray(agentJobEvents.jobId, jobIds))
        : [],
    pushSubscriptions: await db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, userId)),
    sentNotifications: await db
      .select()
      .from(sentNotifications)
      .where(eq(sentNotifications.userId, userId)),
  };
}

// Copy the user's on-disk tree (kb/**.md + photos + clips) into <outDir>/files/, returning
// a manifest of what was copied. The DB photo/clip rows already carry the canonical id +
// mime, so the file bytes are matched to them by filename.
async function copyOnDiskFiles(
  userId: string,
  outDir: string,
  photoRows: { id: string; mime: string }[],
  clipRows: { id: string; mime: string }[],
): Promise<FileManifestEntry[]> {
  const dataRoot = getDataRoot();
  const manifest: FileManifestEntry[] = [];

  const copyOne = async (
    category: FileManifestEntry['category'],
    absSrc: string,
    relDest: string,
  ): Promise<void> => {
    let bytes: number;
    try {
      bytes = (await stat(absSrc)).size;
    } catch {
      return; // file missing on disk (e.g. a row whose blob was already reaped) — skip
    }
    const absDest = path.join(outDir, 'files', relDest);
    await mkdir(path.dirname(absDest), { recursive: true });
    await copyFile(absSrc, absDest);
    manifest.push({ category, relPath: path.join('files', relDest), bytes });
  };

  // KB markdown notes.
  for (const f of await walkKb(dataRoot, userId)) {
    await copyOne('kb', f.abs, path.join('kb', f.relPath));
  }

  // Photos / clips: <id>.<ext>, resolved via the same path builders the app writes with
  // (photoAbsPath / clipAbsPath validate the id + map the mime to an ext), so the manifest
  // lines up with the DB rows and never drifts from the canonical layout. A row whose mime
  // the app doesn't recognise is a corrupted DB row — warn loudly rather than drop it silently.
  for (const p of photoRows) {
    const ext = extForMime(p.mime);
    if (!ext) {
      log.warn({ userId, photoId: p.id, mime: p.mime }, 'export: unmapped photo mime; file skipped');
      continue;
    }
    await copyOne('photo', photoAbsPath(dataRoot, userId, p.id, p.mime), path.join('photos', `${p.id}.${ext}`));
  }

  for (const c of clipRows) {
    const ext = extForClipMime(c.mime);
    if (!ext) {
      log.warn({ userId, clipId: c.id, mime: c.mime }, 'export: unmapped clip mime; file skipped');
      continue;
    }
    await copyOne('clip', clipAbsPath(dataRoot, userId, c.id, c.mime), path.join('clips', `${c.id}.${ext}`));
  }

  return manifest;
}

async function main() {
  const idOrEmail = process.argv[2];
  if (!idOrEmail) {
    console.error('usage: pnpm tsx scripts/export-user-data.ts <email|userId> [outDir]');
    process.exit(2);
  }

  const subject = await resolveUser(idOrEmail);
  assertSafeUserId(subject.id);

  const outDir =
    process.argv[3] ?? path.join(process.cwd(), `export-${subject.id}-${Date.now()}`);
  await mkdir(outDir, { recursive: true });

  const rows = await fetchRows(subject.id);
  const files = await copyOnDiskFiles(
    subject.id,
    outDir,
    rows.photos as { id: string; mime: string }[],
    rows.clips as { id: string; mime: string }[],
  );

  const bundle = assembleBundle({ userId: subject.id, email: subject.email, rows, files });
  await writeFile(path.join(outDir, 'export.json'), JSON.stringify(bundle, null, 2), 'utf8');

  // Structured summary to stdout: table name -> row count, plus file count by category.
  const counts: Record<string, number> = {};
  for (const [table, arr] of Object.entries(rows)) counts[table] = (arr as unknown[]).length;
  const filesByCategory = files.reduce<Record<string, number>>((acc, f) => {
    acc[f.category] = (acc[f.category] ?? 0) + 1;
    return acc;
  }, {});

  console.log(
    JSON.stringify(
      {
        exportedUser: { id: subject.id, email: subject.email },
        outDir,
        tableRowCounts: counts,
        fileCount: files.length,
        filesByCategory,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

// Only run main() when executed directly (pnpm tsx scripts/export-user-data.ts …), not when
// the file is imported for its pure helpers (assembleBundle/redactFeedbackRows) by tests.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
