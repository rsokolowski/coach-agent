# User Exercise-Video Clip Upload + Technique Analysis Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user attach one short exercise clip to a chat message; the coach watches it (pass 1), runs a directed deep technique analysis (pass 2, the `analyze_clip` tool), and replies with a Polish critique plus inline, expandable still frames cut from the clip at the moments it discusses.

**Architecture:** Mirrors the existing chat-photos pipeline (durable per-user disk storage + a synchronous describe-at-ingest step + an on-demand deep vision tool), enriched with the Gemini **Files API** as a clip transport (the one genuinely new infra). Both vision passes are single-shot `generateContent` calls (Gemini, the "eyes") — NOT the agent loop; the trainer (DeepSeek v4 Pro via OpenRouter) stays text-only and reads only the overview + critique text. Highlight frames are stored as ordinary `photos` rows and surfaced inline via the same `#frame:<id>` sentinel mechanism the `#video:<slug>` toggle uses.

**Tech Stack:** Next.js 16 (App Router, Node runtime), React 19, TypeScript strict + `noUncheckedIndexedAccess`, Drizzle ORM + Postgres 16, `@google/genai` SDK (Files API + `generateContent`), `ffmpeg`/`ffprobe` (shelled via `node:child_process`), Vitest 4 (`globals: false`), Playwright e2e (`LLM_MOCK=true`), `next-intl` (locale `pl`).

## Global Constraints

- **Naming:** every code identifier uses `clip` (table `clips`, `src/server/clips/`, `/api/clips`, tool `analyze_clip`); Polish UI uses **"nagranie"**. NEVER name anything in this feature `video*` (collides with the existing YouTube-video domain).
- **Localization split:** English for code/enums/tool names/system-prompt instructions/DB columns; Polish for all user-visible content. UI strings ONLY in `messages/pl.json` (namespaces; `useTranslations`/`getTranslations`). No hardcoded Polish in components.
- **Tests:** 100% host-side, no network/Postgres. Mock at module boundary (`vi.mock('@/server/llm/gemini')`, `vi.mock('@/server/llm/cost')`, `vi.mock('@/server/db/client')`, mock `node:child_process` for ffmpeg/ffprobe). Vitest 4, `globals: false` (import `test`/`expect`/`vi`/`describe`/`it`). TypeScript strict + `noUncheckedIndexedAccess`. Imports via `@/` alias.
- **Tool contract:** typed `ToolDef { name, description, parameters, execute }`; register in `tools/index.ts`; the loop auto-appends `agent_audit` (no manual audit); add the tool to `prompts/system.en.md` Tools section.
- **Vision passes:** single-shot `generateContent` (NOT the agent loop). `videoMetadata.startOffset`/`endOffset` are strings `` `${sec}s` ``; `fps` is a number; `mediaResolution: MEDIA_RESOLUTION_LOW`; `responseMimeType: 'application/json'`. Cost out-tokens = `candidatesTokenCount + thoughtsTokenCount`. Record every call via `recordLlmCall` with `source: 'clip_watch'` / `'clip_analyze'` (add both to the `LlmSource` union).
- **Limits/params:** `MAX_CLIP_BYTES = 100*1024*1024`; `MAX_CLIP_DURATION_SEC = 90` enforced server-side via `ffprobe` (client duration advisory only); pass-2 `fps = static ? 5 : 10`; cap `highlights[]` at ~6 and clamp each `t` to `[segment.start, segment.end]` before ffmpeg.
- **Resurfacing caps:** `[CLIPS_INDEX]` mirrors photos — 2 most-recent analyses per clip + a global char budget; zero video/inlineData parts may reach the trainer.
- **Inline frames:** `collectClipFrames` dedups by `id`; `InlineFrameRef = { id, caption }`; sentinel `#frame:<photoId>` (the photo id the tool returned — never invent). Highlight frames are `photos` rows: `status='sent'`, `kind='form'`, `source_clip_id` set, `description`/`agentNote` from the highlight.
- **Time/locale:** AI-authored persistent text is date-prefixed; context markers use `[YYYY-MM-DD HH:MM Wd]`.
- **Trainer is DeepSeek v4 Pro via OpenRouter** (text-only); both vision passes call Gemini directly; `GEMINI_API_KEY` required regardless.
- **Commits:** imperative, scoped prefix (`db:`/`agent:`/`chat:`/`clip:`/`ui:`/`i18n:`/`test:`/`infra:`), Co-Authored-By footer `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`. One commit per task.

---

### Task 1: DB schema — `clips`, `clip_analysis`, `photos.source_clip_id`

**Files:**
- Modify: `src/server/db/schema.ts` (add two tables after `photoAnalysis` at line 284; add one column to `photos` at lines 249-270)
- Create migration: run `pnpm db:generate` → numbered SQL in `drizzle/`
- Test: `tests/server/db/clips-schema.test.ts`

**Interfaces:**
- Produces: `clips` (drizzle pgTable), `clipAnalysis` (drizzle pgTable), `photos.sourceClipId` column. Row types (used by Task 4 store): `typeof clips.$inferSelect`, `typeof clipAnalysis.$inferSelect`.
- Consumes: existing schema idioms — `uuid('id').defaultRandom().primaryKey()`, `text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' })`, `timestamp(..., { withTimezone: true })`, `jsonb(...).$type<...>()`, `numeric(..., { precision: 10, scale: 4 })`, `index(...).on(...)`.

- [ ] **Step 1: Write the failing test**

`tests/server/db/clips-schema.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { getTableColumns } from 'drizzle-orm';
import { clips, clipAnalysis, photos } from '@/server/db/schema';

describe('clips schema', () => {
  it('clips has the spec column set', () => {
    const cols = Object.keys(getTableColumns(clips));
    for (const c of [
      'id', 'userId', 'goalId', 'status', 'caption', 'mime', 'bytes', 'durationSec',
      'width', 'height', 'exercise', 'segmentStart', 'segmentEnd', 'angle', 'angleNote',
      'motion', 'observations', 'watchedAt', 'watcherModel', 'geminiFileName',
      'geminiFileUri', 'geminiFileExpiresAt', 'createdAt',
    ]) {
      expect(cols, `clips.${c}`).toContain(c);
    }
  });

  it('clip_analysis has the spec column set', () => {
    const cols = Object.keys(getTableColumns(clipAnalysis));
    for (const c of [
      'id', 'clipId', 'question', 'analysis', 'highlights', 'fps', 'model', 'costUsd', 'createdAt',
    ]) {
      expect(cols, `clip_analysis.${c}`).toContain(c);
    }
  });

  it('photos gains source_clip_id', () => {
    expect(Object.keys(getTableColumns(photos))).toContain('sourceClipId');
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `pnpm exec vitest run tests/server/db/clips-schema.test.ts`
Expected: FAIL — `clips`/`clipAnalysis` are not exported from schema.

- [ ] **Step 3: Implement the schema**

In `src/server/db/schema.ts`, add `sourceClipId` to the `photos` table (inside the column object, after `bytes` at line 266):

```ts
    // Provenance for agent-extracted highlight frames. NOT FK'd — frames survive clip
    // deletion (a deleted clip's cleanup helper removes them explicitly; account deletion
    // cascades via user_id). Set on highlight frames written by analyze_clip.
    sourceClipId: uuid('source_clip_id'),
```

Add after the `photoAnalysis` table (line 284). The `highlights` jsonb gets a `$type` matching the analyze_clip output shape (defined in Task 7, kept inline here as a structural annotation):

```ts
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
    motion: text('motion'), // 'dynamic'|'static' (→ pass-2 fps)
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
```

- [ ] **Step 4: Generate + inspect the migration, run tests + tsc**

Run: `pnpm db:generate` then inspect the new `drizzle/NNNN_*.sql` — confirm it `CREATE TABLE clips`, `CREATE TABLE clip_analysis` (with the `clip_id` FK `ON DELETE CASCADE`), and `ALTER TABLE photos ADD COLUMN source_clip_id`.
Run: `pnpm exec vitest run tests/server/db/clips-schema.test.ts` → PASS.
Run: `pnpm exec tsc --noEmit` → no errors.

- [ ] **Step 5: Commit**

```bash
git add src/server/db/schema.ts drizzle/ tests/server/db/clips-schema.test.ts
git commit -m "db: add clips + clip_analysis tables and photos.source_clip_id"
```

---

### Task 2: `clips/validate.ts` — container sniff, limits, id regex, mime map

**Files:**
- Create: `src/server/clips/validate.ts`
- Test: `tests/server/clips/validate.test.ts`

**Interfaces:**
- Produces:
  - `CLIP_MIMES = ['video/mp4', 'video/quicktime', 'video/webm'] as const`; `type ClipMime`
  - `MAX_CLIP_BYTES = 100 * 1024 * 1024`
  - `MAX_CLIP_DURATION_SEC = 90`
  - `CLIPS_INDEX_LIMIT = 30`
  - `CLIP_ID_RE: RegExp` (uuid; mirrors `PHOTO_ID_RE`)
  - `extForClipMime(mime: string): string | null`
  - `sniffClipMime(buf: Uint8Array): ClipMime | null`
- Consumes: nothing (leaf module; mirrors `src/server/photos/validate.ts`).

- [ ] **Step 1: Write the failing test**

`tests/server/clips/validate.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { sniffClipMime, extForClipMime, CLIP_ID_RE, MAX_CLIP_BYTES } from '@/server/clips/validate';

// mp4: ....ftyp at offset 4 ; mov(quicktime): ....ftypqt   ; webm/mkv: EBML 1A45DFA3
const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const MOV = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);

describe('sniffClipMime', () => {
  it('detects mp4 via ftyp@4 (default mp4 brand)', () => {
    expect(sniffClipMime(MP4)).toBe('video/mp4');
  });
  it('detects quicktime via ftyp + qt brand', () => {
    expect(sniffClipMime(MOV)).toBe('video/quicktime');
  });
  it('detects webm/mkv via EBML header', () => {
    expect(sniffClipMime(WEBM)).toBe('video/webm');
  });
  it('rejects non-video bytes', () => {
    expect(sniffClipMime(new TextEncoder().encode('not a video at all xx'))).toBeNull();
  });
  it('rejects a too-short buffer', () => {
    expect(sniffClipMime(Buffer.from([0x66, 0x74]))).toBeNull();
  });
});

describe('extForClipMime', () => {
  it('maps known mimes', () => {
    expect(extForClipMime('video/mp4')).toBe('mp4');
    expect(extForClipMime('video/quicktime')).toBe('mov');
    expect(extForClipMime('video/webm')).toBe('webm');
  });
  it('returns null for unknown', () => {
    expect(extForClipMime('video/avi')).toBeNull();
  });
});

describe('constants', () => {
  it('id regex + byte cap', () => {
    expect(CLIP_ID_RE.test('0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b')).toBe(true);
    expect(CLIP_ID_RE.test('nope')).toBe(false);
    expect(MAX_CLIP_BYTES).toBe(100 * 1024 * 1024);
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `pnpm exec vitest run tests/server/clips/validate.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/server/clips/validate.ts`**

```ts
export const CLIP_MIMES = ['video/mp4', 'video/quicktime', 'video/webm'] as const;
export type ClipMime = (typeof CLIP_MIMES)[number];

export const MAX_CLIP_BYTES = 100 * 1024 * 1024; // 100 MB
export const MAX_CLIP_DURATION_SEC = 90;
export const CLIPS_INDEX_LIMIT = 30;

export const CLIP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EXT_BY_MIME: Record<ClipMime, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

export function extForClipMime(mime: string): string | null {
  return EXT_BY_MIME[mime as ClipMime] ?? null;
}

// Never trust the client's Content-Type; sniff the actual container bytes.
//   mp4/mov: the ISO-BMFF `ftyp` box — 4-byte size, then 'ftyp' at offset 4, then a
//            4-char major brand. Brands starting 'qt' are QuickTime (.mov); else mp4.
//   webm/mkv: the EBML magic 0x1A45DFA3 at offset 0.
export function sniffClipMime(buf: Uint8Array): ClipMime | null {
  if (
    buf.length >= 4 &&
    buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3
  ) {
    return 'video/webm';
  }
  if (
    buf.length >= 12 &&
    buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70 // 'ftyp'
  ) {
    // major brand at offset 8..11; 'qt  ' (0x71 0x74) → QuickTime/.mov.
    return buf[8] === 0x71 && buf[9] === 0x74 ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}
```

- [ ] **Step 4: Run tests, expect pass**

Run: `pnpm exec vitest run tests/server/clips/validate.test.ts` → PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/clips/validate.ts tests/server/clips/validate.test.ts
git commit -m "clip: add container-sniff validator + limits"
```

---

### Task 3: `clips/fs.ts` + ffprobe duration helper

**Files:**
- Create: `src/server/clips/fs.ts`
- Test: `tests/server/clips/fs.test.ts`

**Interfaces:**
- Consumes: `extForClipMime`, `CLIP_ID_RE` (Task 2); `getDataRoot` from `@/server/kb/fs`.
- Produces:
  - `clipsDir(dataRoot, userId): string`
  - `clipAbsPath(dataRoot, userId, clipId, mime): string` (throws on bad id/mime)
  - `writeClipFile(dataRoot, userId, clipId, mime, data: Buffer): Promise<void>`
  - `readClipFile(dataRoot, userId, clipId, mime): Promise<Buffer | null>`
  - `deleteClipFile(dataRoot, userId, clipId, mime): Promise<void>`
  - `probeDurationSec(absPath: string): Promise<number | null>` — shells `ffprobe`; returns whole seconds or null on failure.

- [ ] **Step 1: Write the failing test**

`tests/server/clips/fs.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const execFileMock = vi.fn();
vi.mock('node:child_process', () => ({ execFile: (...a: unknown[]) => execFileMock(...a) }));

import {
  clipAbsPath, writeClipFile, readClipFile, deleteClipFile, probeDurationSec,
} from '@/server/clips/fs';

const UID = 'user-1';
const CID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'clips-test-')); execFileMock.mockReset(); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('clipAbsPath', () => {
  it('builds {root}/users/{uid}/clips/{id}.{ext}', () => {
    expect(clipAbsPath(root, UID, CID, 'video/mp4')).toBe(
      path.join(root, 'users', UID, 'clips', `${CID}.mp4`),
    );
  });
  it('rejects non-uuid ids (no path traversal)', () => {
    expect(() => clipAbsPath(root, UID, '../../etc/passwd', 'video/mp4')).toThrow(/invalid clip id/);
  });
  it('rejects unsupported mimes', () => {
    expect(() => clipAbsPath(root, UID, CID, 'video/avi')).toThrow(/unsupported clip mime/);
  });
});

describe('write/read/delete round-trip', () => {
  it('writes, reads identical bytes, deletes', async () => {
    const data = Buffer.from([0x00, 0x00, 0x00, 0x18, 1, 2, 3]);
    await writeClipFile(root, UID, CID, 'video/mp4', data);
    const back = await readClipFile(root, UID, CID, 'video/mp4');
    expect(back && Buffer.compare(back, data)).toBe(0);
    await deleteClipFile(root, UID, CID, 'video/mp4');
    expect(await readClipFile(root, UID, CID, 'video/mp4')).toBeNull();
  });
});

describe('probeDurationSec', () => {
  it('parses ffprobe stdout into whole seconds', async () => {
    execFileMock.mockImplementation((_cmd, _args, cb: (e: unknown, r: { stdout: string }) => void) =>
      cb(null, { stdout: '23.81\n' }),
    );
    expect(await probeDurationSec('/x/clip.mp4')).toBe(24);
  });
  it('returns null when ffprobe errors', async () => {
    execFileMock.mockImplementation((_cmd, _args, cb: (e: unknown) => void) => cb(new Error('boom')));
    expect(await probeDurationSec('/x/clip.mp4')).toBeNull();
  });
  it('returns null on unparseable stdout', async () => {
    execFileMock.mockImplementation((_cmd, _args, cb: (e: unknown, r: { stdout: string }) => void) =>
      cb(null, { stdout: 'N/A\n' }),
    );
    expect(await probeDurationSec('/x/clip.mp4')).toBeNull();
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `pnpm exec vitest run tests/server/clips/fs.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement `src/server/clips/fs.ts`** (mirrors `src/server/photos/fs.ts:1-57`)

```ts
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { extForClipMime, CLIP_ID_RE } from './validate';

const execFileAsync = promisify(execFile);

// Clips live at /users/{uid}/clips/ next to photos/ and kb/.
export function clipsDir(dataRoot: string, userId: string): string {
  return path.join(dataRoot, 'users', userId, 'clips');
}

// Clip ids are server-generated uuids, but validate anyway so a corrupted DB row can
// never produce a path outside the user's clips dir (same discipline as photos/fs.ts).
export function clipAbsPath(dataRoot: string, userId: string, clipId: string, mime: string): string {
  if (!CLIP_ID_RE.test(clipId)) throw new Error(`invalid clip id: ${clipId}`);
  const ext = extForClipMime(mime);
  if (!ext) throw new Error(`unsupported clip mime: ${mime}`);
  return path.join(clipsDir(dataRoot, userId), `${clipId}.${ext}`);
}

export async function writeClipFile(
  dataRoot: string, userId: string, clipId: string, mime: string, data: Buffer,
): Promise<void> {
  const abs = clipAbsPath(dataRoot, userId, clipId, mime);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, data);
}

export async function readClipFile(
  dataRoot: string, userId: string, clipId: string, mime: string,
): Promise<Buffer | null> {
  try {
    return await readFile(clipAbsPath(dataRoot, userId, clipId, mime));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

export async function deleteClipFile(
  dataRoot: string, userId: string, clipId: string, mime: string,
): Promise<void> {
  try {
    await rm(clipAbsPath(dataRoot, userId, clipId, mime));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}

// Read the true container duration via ffprobe (the client value is advisory only). Whole
// seconds, rounded up so a 23.81s clip caps as 24s. Returns null on any ffprobe/parse
// failure — the caller decides how to degrade (the upload route rejects on null, since an
// un-probeable file can't be duration-capped).
export async function probeDurationSec(absPath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      absPath,
    ]);
    const n = Number(String(stdout).trim());
    return Number.isFinite(n) && n > 0 ? Math.ceil(n) : null;
  } catch {
    return null;
  }
}
```

- [ ] **Step 4: Run tests + tsc, expect pass**

Run: `pnpm exec vitest run tests/server/clips/fs.test.ts` → PASS. `pnpm exec tsc --noEmit` → clean.

- [ ] **Step 5: Commit**

```bash
git add src/server/clips/fs.ts tests/server/clips/fs.test.ts
git commit -m "clip: add fs helpers + ffprobe duration probe"
```

---

### Task 4: `clips/store.ts` — drizzle CRUD for clips + clip_analysis

**Files:**
- Create: `src/server/clips/store.ts`
- Test: `tests/server/clips/store.test.ts`

**Interfaces:**
- Consumes: `clips`, `clipAnalysis` from `@/server/db/schema`; `db` from `@/server/db/client`; `CLIP_ID_RE` (Task 2).
- Produces:
  - `type ClipRow = typeof clips.$inferSelect`
  - `insertDraftClip(args: { userId; goalId: string|null; mime; bytes; durationSec: number|null; width: number|null; height: number|null }): Promise<string>`
  - `getOwnedClips(userId, ids: string[]): Promise<ClipRow[]>`
  - `markClipSent(userId, id): Promise<void>`
  - `deleteDraftClip(userId, id): Promise<ClipRow | null>`
  - `reapStaleDraftClips(userId): Promise<ClipRow[]>`
  - `saveClipOverview(userId, id, o: { exercise; segmentStart; segmentEnd; angle; angleNote; motion; observations: string[]; watcherModel }): Promise<boolean>`
  - `cacheClipGeminiHandle(userId, id, h: { geminiFileName; geminiFileUri; geminiFileExpiresAt: Date }): Promise<void>`
  - `setClipDuration({ clipId, durationSec }): Promise<void>`
  - `listRecentClips(userId, limit): Promise<ClipRow[]>`
  - `type ClipAnalysisRow = { clipId; question; analysis; createdAt: Date }`
  - `listAnalysesForClips(clipIds: string[]): Promise<ClipAnalysisRow[]>` (newest-first; cap/budget applied by the context renderer)
  - `insertClipAnalysis(args: { clipId; question; analysis; highlights; fps: number|null; model; costUsd: string }): Promise<void>`
  - `clipHasAnalysis(clipId): Promise<boolean>` (used by the Task 12 safety-net)

This 1:1 mirrors `src/server/photos/store.ts:1-142` — same `inArray`/`and`/`eq`/`desc`/`lt`/`isNull` predicates, the same `valid = ids.filter(CLIP_ID_RE.test)` guard, the same 24h reap cutoff, and the same "row deleted before file" ordering. Adaptations: `photos`→`clips`, `photoAnalysis`→`clipAnalysis`, describer columns→overview columns, `answer`→`analysis`, add `highlights`/`fps`/`costUsd`/the Gemini-handle setter.

- [ ] **Step 1: Write the failing test**

`tests/server/clips/store.test.ts` (mocks `db` at the boundary; mirrors how route/store tests stub the drizzle chain — assert the values handed to `insert().values()` and the predicate path is reached):

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const insertValues = vi.fn();
const updateSet = vi.fn();
let selectResult: unknown[] = [];
vi.mock('@/server/db/client', () => ({
  db: {
    insert: () => ({ values: (v: unknown) => { insertValues(v); return { returning: async () => [{ id: 'c-new' }] }; } }),
    update: () => ({ set: (v: unknown) => { updateSet(v); return { where: () => ({ returning: async () => [{ id: 'c1' }] }) }; } }),
    delete: () => ({ where: () => ({ returning: async () => [{ id: 'c1', mime: 'video/mp4' }] }) }),
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => selectResult }), then: undefined }) }) }),
  },
}));

import {
  insertDraftClip, deleteDraftClip, saveClipOverview, insertClipAnalysis,
  cacheClipGeminiHandle, setClipDuration,
} from '@/server/clips/store';

const CID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
beforeEach(() => { insertValues.mockReset(); updateSet.mockReset(); selectResult = []; });

describe('insertDraftClip', () => {
  it('inserts a draft row and returns the id', async () => {
    const id = await insertDraftClip({ userId: 'u1', goalId: null, mime: 'video/mp4', bytes: 100, durationSec: 12, width: 1080, height: 1920 });
    expect(id).toBe('c-new');
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', status: 'draft', mime: 'video/mp4', durationSec: 12 }));
  });
});

describe('saveClipOverview', () => {
  it('updates the overview columns + watchedAt', async () => {
    await saveClipOverview('u1', CID, { exercise: 'pompki', segmentStart: 0, segmentEnd: 20, angle: 'side', angleNote: 'profil', motion: 'dynamic', observations: ['łokcie'], watcherModel: 'gemini-3.5-flash' });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ exercise: 'pompki', segmentStart: 0, motion: 'dynamic', observations: ['łokcie'] }));
    expect(updateSet.mock.calls[0]![0]).toHaveProperty('watchedAt');
  });
});

describe('insertClipAnalysis', () => {
  it('inserts a clip_analysis row', async () => {
    await insertClipAnalysis({ clipId: CID, question: 'focus', analysis: 'krytyka', highlights: [], fps: 10, model: 'gemini-3.5-flash', costUsd: '0.0440' });
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ clipId: CID, analysis: 'krytyka', fps: 10, costUsd: '0.0440' }));
  });
});

describe('cacheClipGeminiHandle', () => {
  it('persists name + uri + expiry together', async () => {
    const expiresAt = new Date('2026-06-25T00:00:00Z');
    await cacheClipGeminiHandle('u1', CID, { geminiFileName: 'files/abc', geminiFileUri: 'https://g/abc', geminiFileExpiresAt: expiresAt });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ geminiFileName: 'files/abc', geminiFileUri: 'https://g/abc', geminiFileExpiresAt: expiresAt }));
  });
});

describe('setClipDuration', () => {
  it('updates durationSec on the row', async () => {
    await setClipDuration({ clipId: CID, durationSec: 24 });
    expect(updateSet).toHaveBeenCalledWith({ durationSec: 24 });
  });
});

describe('deleteDraftClip', () => {
  it('rejects a non-uuid id without touching the db', async () => {
    expect(await deleteDraftClip('u1', 'nope')).toBeNull();
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `pnpm exec vitest run tests/server/clips/store.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement `src/server/clips/store.ts`**

Mirror `photos/store.ts` exactly, with these signatures (showing the non-boilerplate parts):

```ts
import { and, desc, eq, inArray, lt } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { clips, clipAnalysis } from '@/server/db/schema';
import { CLIP_ID_RE } from './validate';

export type ClipRow = typeof clips.$inferSelect;

export async function insertDraftClip(args: {
  userId: string; goalId: string | null; mime: string; bytes: number;
  durationSec: number | null; width: number | null; height: number | null;
}): Promise<string> {
  const rows = await db.insert(clips).values({ ...args, status: 'draft' }).returning({ id: clips.id });
  const id = rows[0]?.id;
  if (!id) throw new Error('clip insert returned no id');
  return id;
}

export async function getOwnedClips(userId: string, ids: string[]): Promise<ClipRow[]> {
  const valid = ids.filter((id) => CLIP_ID_RE.test(id));
  if (valid.length === 0) return [];
  return db.select().from(clips).where(and(eq(clips.userId, userId), inArray(clips.id, valid)));
}

export async function markClipSent(userId: string, id: string): Promise<void> {
  if (!CLIP_ID_RE.test(id)) return;
  await db.update(clips).set({ status: 'sent' }).where(and(eq(clips.userId, userId), eq(clips.id, id)));
}

export async function deleteDraftClip(userId: string, id: string): Promise<ClipRow | null> {
  if (!CLIP_ID_RE.test(id)) return null;
  const rows = await db.delete(clips)
    .where(and(eq(clips.id, id), eq(clips.userId, userId), eq(clips.status, 'draft')))
    .returning();
  return rows[0] ?? null;
}

export async function reapStaleDraftClips(userId: string): Promise<ClipRow[]> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return db.delete(clips)
    .where(and(eq(clips.userId, userId), eq(clips.status, 'draft'), lt(clips.createdAt, cutoff)))
    .returning();
}

export async function saveClipOverview(
  userId: string, id: string,
  o: { exercise: string; segmentStart: number; segmentEnd: number; angle: string;
       angleNote: string; motion: string; observations: string[]; watcherModel: string },
): Promise<boolean> {
  if (!CLIP_ID_RE.test(id)) return false;
  const rows = await db.update(clips)
    .set({
      exercise: o.exercise, segmentStart: o.segmentStart, segmentEnd: o.segmentEnd,
      angle: o.angle, angleNote: o.angleNote, motion: o.motion, observations: o.observations,
      watchedAt: new Date(), watcherModel: o.watcherModel,
    })
    .where(and(eq(clips.id, id), eq(clips.userId, userId)))
    .returning({ id: clips.id });
  return rows.length > 0;
}

export async function cacheClipGeminiHandle(
  userId: string, id: string,
  h: { geminiFileName: string; geminiFileUri: string; geminiFileExpiresAt: Date },
): Promise<void> {
  if (!CLIP_ID_RE.test(id)) return;
  await db.update(clips)
    .set({ geminiFileName: h.geminiFileName, geminiFileUri: h.geminiFileUri, geminiFileExpiresAt: h.geminiFileExpiresAt })
    .where(and(eq(clips.id, id), eq(clips.userId, userId)));
}

export async function setClipDuration(args: { clipId: string; durationSec: number }): Promise<void> {
  if (!CLIP_ID_RE.test(args.clipId)) return;
  await db.update(clips)
    .set({ durationSec: args.durationSec })
    .where(eq(clips.id, args.clipId));
}

export async function listRecentClips(userId: string, limit: number): Promise<ClipRow[]> {
  return db.select().from(clips)
    .where(and(eq(clips.userId, userId), eq(clips.status, 'sent')))
    .orderBy(desc(clips.createdAt)).limit(limit);
}

export type ClipAnalysisRow = { clipId: string; question: string; analysis: string; createdAt: Date };

export async function listAnalysesForClips(clipIds: string[]): Promise<ClipAnalysisRow[]> {
  const valid = clipIds.filter((id) => CLIP_ID_RE.test(id));
  if (valid.length === 0) return [];
  return db.select({
    clipId: clipAnalysis.clipId, question: clipAnalysis.question,
    analysis: clipAnalysis.analysis, createdAt: clipAnalysis.createdAt,
  }).from(clipAnalysis).where(inArray(clipAnalysis.clipId, valid)).orderBy(desc(clipAnalysis.createdAt));
}

export async function insertClipAnalysis(args: {
  clipId: string; question: string; analysis: string;
  highlights: { t: number; label: string; kind: 'good' | 'fault'; description: string; photoId: string | null }[];
  fps: number | null; model: string; costUsd: string;
}): Promise<void> {
  await db.insert(clipAnalysis).values(args);
}

export async function clipHasAnalysis(clipId: string): Promise<boolean> {
  if (!CLIP_ID_RE.test(clipId)) return false;
  const rows = await db.select({ id: clipAnalysis.id }).from(clipAnalysis)
    .where(eq(clipAnalysis.clipId, clipId)).limit(1);
  return rows.length > 0;
}
```

- [ ] **Step 4: Run tests + tsc, expect pass**

Run: `pnpm exec vitest run tests/server/clips/store.test.ts` → PASS. `pnpm exec tsc --noEmit` → clean.

- [ ] **Step 5: Commit**

```bash
git add src/server/clips/store.ts tests/server/clips/store.test.ts
git commit -m "clip: add drizzle store for clips + clip_analysis"
```

---

### Task 5: `clips/files-api.ts` — Gemini Files API upload → poll → delete

**Files:**
- Create: `src/server/clips/files-api.ts`
- Test: `tests/server/clips/files-api.test.ts`

**Interfaces:**
- Consumes: `genai` from `@/server/llm/gemini` (the shared `GoogleGenAI` instance); `log`.
- Produces:
  - `type GeminiFileHandle = { fileName: string; fileUri: string; mimeType: string; expiresAt: Date }`
  - `uploadClipToFilesApi(absPath: string, mimeType: string): Promise<GeminiFileHandle>` — uploads, polls `PROCESSING→ACTIVE` (1.5s interval, 5-min deadline), returns the handle. Throws on non-ACTIVE/timeout.
  - `deleteGeminiFile(fileName: string): Promise<void>` — best-effort; swallows errors.

This is the one genuinely-new infra. The SDK lifecycle (from the experiment, `prototype/`):
`ai.files.upload({ file, config: { mimeType } })` → loop `ai.files.get({ name })` while `state === 'PROCESSING'` → reference `{ fileData: { fileUri, mimeType } }` → `ai.files.delete({ name })`. Files auto-expire ~48h; cache `expiresAt` (now + 47h, conservative — the SDK also returns `expirationTime` which we prefer when present).

- [ ] **Step 1: Write the failing test**

`tests/server/clips/files-api.test.ts` (mock `@/server/llm/gemini` so no network):

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const upload = vi.fn();
const get = vi.fn();
const del = vi.fn();
vi.mock('@/server/llm/gemini', () => ({ genai: { files: { upload: (...a: unknown[]) => upload(...a), get: (...a: unknown[]) => get(...a), delete: (...a: unknown[]) => del(...a) } } }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { uploadClipToFilesApi, deleteGeminiFile } from '@/server/clips/files-api';

beforeEach(() => { upload.mockReset(); get.mockReset(); del.mockReset(); });

describe('uploadClipToFilesApi', () => {
  it('uploads then polls PROCESSING→ACTIVE and returns a handle', async () => {
    upload.mockResolvedValue({ name: 'files/abc', uri: 'https://g/abc', mimeType: 'video/mp4', state: 'PROCESSING' });
    get.mockResolvedValueOnce({ name: 'files/abc', uri: 'https://g/abc', mimeType: 'video/mp4', state: 'PROCESSING' })
       .mockResolvedValueOnce({ name: 'files/abc', uri: 'https://g/abc', mimeType: 'video/mp4', state: 'ACTIVE', expirationTime: '2026-06-25T00:00:00Z' });
    const h = await uploadClipToFilesApi('/x/clip.mp4', 'video/mp4');
    expect(h.fileName).toBe('files/abc');
    expect(h.fileUri).toBe('https://g/abc');
    expect(h.expiresAt.toISOString()).toBe('2026-06-25T00:00:00.000Z');
    expect(upload).toHaveBeenCalledWith({ file: '/x/clip.mp4', config: { mimeType: 'video/mp4' } });
  });

  it('throws when the file ends in a FAILED state', async () => {
    upload.mockResolvedValue({ name: 'files/bad', state: 'PROCESSING' });
    get.mockResolvedValue({ name: 'files/bad', state: 'FAILED' });
    await expect(uploadClipToFilesApi('/x/clip.mp4', 'video/mp4')).rejects.toThrow(/FAILED|not active/i);
  });
});

describe('deleteGeminiFile', () => {
  it('swallows errors (best effort)', async () => {
    del.mockRejectedValue(new Error('gone'));
    await expect(deleteGeminiFile('files/abc')).resolves.toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test, expect fail** — `pnpm exec vitest run tests/server/clips/files-api.test.ts` → FAIL.

- [ ] **Step 3: Implement `src/server/clips/files-api.ts`**

```ts
import { genai } from '@/server/llm/gemini';
import { log } from '@/server/log';

export type GeminiFileHandle = {
  fileName: string;
  fileUri: string;
  mimeType: string;
  expiresAt: Date;
};

const POLL_INTERVAL_MS = 1500;
const POLL_DEADLINE_MS = 5 * 60 * 1000;
// Files auto-expire ~48h; cache a conservative 47h when the SDK doesn't report expirationTime.
const FALLBACK_TTL_MS = 47 * 60 * 60 * 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function uploadClipToFilesApi(absPath: string, mimeType: string): Promise<GeminiFileHandle> {
  let file = await genai.files.upload({ file: absPath, config: { mimeType } });
  const deadline = Date.now() + POLL_DEADLINE_MS;
  while (file.state === 'PROCESSING') {
    if (Date.now() > deadline) throw new Error('Files API: clip not ACTIVE within deadline');
    await sleep(POLL_INTERVAL_MS);
    file = await genai.files.get({ name: file.name! });
  }
  if (file.state !== 'ACTIVE') throw new Error(`Files API: clip not active (state=${file.state})`);
  if (!file.name || !file.uri) throw new Error('Files API: ACTIVE file missing name/uri');
  const expiresAt = file.expirationTime ? new Date(file.expirationTime) : new Date(Date.now() + FALLBACK_TTL_MS);
  log.info({ fileName: file.name, expiresAt }, 'clip uploaded to Files API');
  return { fileName: file.name, fileUri: file.uri, mimeType: file.mimeType ?? mimeType, expiresAt };
}

export async function deleteGeminiFile(fileName: string): Promise<void> {
  try {
    await genai.files.delete({ name: fileName });
  } catch (err) {
    log.warn({ err, fileName }, 'Files API: delete failed (best effort)');
  }
}
```

- [ ] **Step 4: Run tests + tsc, expect pass** — vitest PASS; `pnpm exec tsc --noEmit` clean (the `genai.files.*` types come from `@google/genai`).

- [ ] **Step 5: Commit**

```bash
git add src/server/clips/files-api.ts tests/server/clips/files-api.test.ts
git commit -m "clip: add Gemini Files API upload/poll/delete transport"
```

---

### Task 6: `clips/watch.ts` (pass 1) + `'clip_watch'` in `LlmSource`

**Files:**
- Modify: `src/server/llm/cost.ts:36-38` (add `'clip_watch'` and `'clip_analyze'` to the `LlmSource` union — both added now so Task 7 needn't touch this file)
- Modify: `src/server/llm/gemini.ts` (add `CLIP_ANALYZER_MODEL` export)
- Create: `src/server/clips/watch.ts`
- Test: `tests/server/clips/watch.test.ts`

**Interfaces:**
- Consumes: `generateAgentStream` from `@/server/llm/gemini`, `recordLlmCall` from `@/server/llm/cost`, `uploadClipToFilesApi` (Task 5), `cacheClipGeminiHandle`/`saveClipOverview`/`getOwnedClips` (Task 4), `clipAbsPath` (Task 3), `getDataRoot`, `MediaResolution`/`ThinkingLevel` from `@google/genai`.
- Produces:
  - `CLIP_ANALYZER_MODEL: string` (from gemini.ts; default `gemini-3.5-flash`, env `CLIP_ANALYZER_MODEL`)
  - `WATCH_TASK = 'ZADANIE: OBEJRZENIE NAGRANIA'` (mock sentinel; exported)
  - `type ClipOverview = { exercise; analyzable: boolean; segment: { start; end }; angle; angleNote; motion: 'dynamic'|'static'; repsEstimate: number; observations: string[] }`
  - `watchClip(args: { userId; clipId; mime; userMessage; recentContext? }): Promise<ClipOverview | null>` — uploads + caches the handle (name + `geminiFileUri` + expiry, so `analyze_clip` can reuse it without re-uploading), runs the overview `generateContent`, writes the overview to the row, records cost. Returns null on Files-API/parse failure (caller degrades — §12).

**Cost note (load-bearing):** out-tokens = `candidatesTokenCount + thoughtsTokenCount` (the experiment found ignoring thinking tokens undercounts). The describer's `runVisionCall` (`photos/describe.ts:41-81`) does NOT add thoughts; this module MUST. Accumulate `thoughtsTokenCount` from `usageMetadata` and pass `outTokens: candidates + thoughts`.

- [ ] **Step 1: Add `'clip_watch'`/`'clip_analyze'` to `LlmSource`**

In `src/server/llm/cost.ts`, change the union (lines 36-38):

```ts
export type LlmSource =
  | 'chat' | 'close_day' | 'photo_describe' | 'exercise_research'
  | 'web_search' | 'web_fetch' | 'research' | 'proactive'
  | 'clip_watch' | 'clip_analyze';
```

- [ ] **Step 2: Add `CLIP_ANALYZER_MODEL` to `gemini.ts`**

After `PHOTO_DESCRIBER_MODEL` (line 24):

```ts
// Model for the two clip-vision passes (watch + analyze). Multimodal; configurable so it
// can move tier independently of the trainer. Same override pattern as PHOTO_DESCRIBER_MODEL.
export const CLIP_ANALYZER_MODEL = process.env.CLIP_ANALYZER_MODEL ?? 'gemini-3.5-flash';
```

- [ ] **Step 3: Write the failing test**

`tests/server/clips/watch.test.ts` (mock the stream wrapper, cost, files-api, store, fs):

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const gen = vi.fn();
vi.mock('@/server/llm/gemini', () => ({
  generateAgentStream: (...a: unknown[]) => gen(...a),
  CLIP_ANALYZER_MODEL: 'gemini-3.5-flash',
}));
const record = vi.fn();
vi.mock('@/server/llm/cost', () => ({ recordLlmCall: (...a: unknown[]) => record(...a) }));
const upload = vi.fn();
vi.mock('@/server/clips/files-api', () => ({ uploadClipToFilesApi: (...a: unknown[]) => upload(...a) }));
const cacheHandle = vi.fn();
const saveOverview = vi.fn().mockResolvedValue(true);
vi.mock('@/server/clips/store', () => ({
  cacheClipGeminiHandle: (...a: unknown[]) => cacheHandle(...a),
  saveClipOverview: (...a: unknown[]) => saveOverview(...a),
}));
vi.mock('@/server/clips/fs', () => ({ clipAbsPath: () => '/x/clip.mp4' }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/data' }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { watchClip } from '@/server/clips/watch';

async function* streamOf(text: string) {
  yield {
    candidates: [{ content: { parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30 },
  };
}

const OVERVIEW = JSON.stringify({
  exercise: 'pompki w staniu (pike push-up)', analyzable: true,
  segment: { start: 0, end: 20 }, angle: 'side', angle_note: 'profil pokazuje kąt bioder',
  motion: 'dynamic', reps_estimate: 6, observations: ['kąt bioder', 'głębokość'],
});

beforeEach(() => {
  gen.mockReset(); record.mockReset(); upload.mockReset(); cacheHandle.mockReset(); saveOverview.mockClear();
  upload.mockResolvedValue({ fileName: 'files/abc', fileUri: 'https://g/abc', mimeType: 'video/mp4', expiresAt: new Date('2026-06-25T00:00:00Z') });
  gen.mockResolvedValue(streamOf(OVERVIEW));
});

describe('watchClip', () => {
  it('uploads, caches the handle, writes the overview, records cost with thoughts in out-tokens', async () => {
    const ov = await watchClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', userMessage: 'oceń technikę' });
    expect(ov?.exercise).toContain('pike');
    expect(ov?.segment).toEqual({ start: 0, end: 20 });
    expect(ov?.motion).toBe('dynamic');
    expect(cacheHandle).toHaveBeenCalledWith('u1', 'c1', expect.objectContaining({ geminiFileName: 'files/abc', geminiFileUri: 'https://g/abc' }));
    expect(saveOverview).toHaveBeenCalledWith('u1', 'c1', expect.objectContaining({ exercise: expect.any(String), segmentStart: 0, segmentEnd: 20 }));
    // out = candidates(20) + thoughts(30) = 50
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ source: 'clip_watch', inTokens: 100, outTokens: 50 }));
  });

  it('returns null when the Files API upload fails (degrade, no throw)', async () => {
    upload.mockRejectedValueOnce(new Error('not active'));
    expect(await watchClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', userMessage: 'x' })).toBeNull();
  });

  it('returns null on unparseable model output', async () => {
    gen.mockResolvedValueOnce(streamOf('totally not json'));
    expect(await watchClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', userMessage: 'x' })).toBeNull();
  });
});
```

- [ ] **Step 4: Run test, expect fail** — `pnpm exec vitest run tests/server/clips/watch.test.ts` → FAIL.

- [ ] **Step 5: Implement `src/server/clips/watch.ts`**

```ts
import { MediaResolution, ThinkingLevel as SdkThinkingLevel, type Part } from '@google/genai';
import { z } from 'zod';
import { generateAgentStream, CLIP_ANALYZER_MODEL } from '@/server/llm/gemini';
import { recordLlmCall } from '@/server/llm/cost';
import { uploadClipToFilesApi } from '@/server/clips/files-api';
import { cacheClipGeminiHandle, saveClipOverview } from '@/server/clips/store';
import { clipAbsPath } from '@/server/clips/fs';
import { getDataRoot } from '@/server/kb/fs';
import { log } from '@/server/log';

// Mock sentinel: appears in the prompt so LLM_MOCK (gemini-mock.ts) routes to the watch branch.
export const WATCH_TASK = 'ZADANIE: OBEJRZENIE NAGRANIA';

export type ClipOverview = {
  exercise: string;
  analyzable: boolean;
  segment: { start: number; end: number };
  angle: string;
  angleNote: string;
  motion: 'dynamic' | 'static';
  repsEstimate: number;
  observations: string[];
};

const OverviewSchema = z.object({
  exercise: z.string().min(1),
  analyzable: z.boolean(),
  segment: z.object({ start: z.number().nonnegative(), end: z.number().nonnegative() }),
  angle: z.string().min(1),
  angle_note: z.string(),
  motion: z.enum(['dynamic', 'static']),
  reps_estimate: z.number().int().nonnegative(),
  observations: z.array(z.string()),
});

function parseJsonObject(text: string): unknown {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// Whole-clip overview at low fps. Records cost with out = candidates + thoughts.
async function runWatchCall(userId: string, parts: Part[]): Promise<string> {
  const stream = await generateAgentStream({
    model: CLIP_ANALYZER_MODEL,
    contents: [{ role: 'user', parts }],
    config: {
      mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
      thinkingConfig: { thinkingLevel: SdkThinkingLevel.LOW },
      responseMimeType: 'application/json',
    },
  });
  let text = '';
  let usage = { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, cachedContentTokenCount: 0 };
  for await (const chunk of stream as AsyncIterable<{
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number };
  }>) {
    for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (!p.thought && p.text) text += p.text;
    }
    if (chunk.usageMetadata) {
      usage = {
        promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
        candidatesTokenCount: chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
        thoughtsTokenCount: chunk.usageMetadata.thoughtsTokenCount ?? usage.thoughtsTokenCount,
        cachedContentTokenCount: chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
      };
    }
  }
  await recordLlmCall({
    userId, model: CLIP_ANALYZER_MODEL,
    inTokens: usage.promptTokenCount,
    outTokens: usage.candidatesTokenCount + usage.thoughtsTokenCount,
    cachedInTokens: usage.cachedContentTokenCount,
    source: 'clip_watch',
  });
  return text;
}

export async function watchClip(args: {
  userId: string; clipId: string; mime: string; userMessage: string; recentContext?: string;
}): Promise<ClipOverview | null> {
  let handle;
  try {
    const abs = clipAbsPath(getDataRoot(), args.userId, args.clipId, args.mime);
    handle = await uploadClipToFilesApi(abs, args.mime);
    await cacheClipGeminiHandle(args.userId, args.clipId, {
      geminiFileName: handle.fileName, geminiFileUri: handle.fileUri, geminiFileExpiresAt: handle.expiresAt,
    });
  } catch (e) {
    log.warn({ err: e, userId: args.userId, clipId: args.clipId }, 'watchClip: Files API upload failed');
    return null;
  }

  const prompt = [
    WATCH_TASK,
    'You are the clip-watcher for a Polish fitness coaching app. The user sent this short exercise clip in chat.',
    'Watch the WHOLE clip and produce a lightweight overview IN POLISH (values), to let a text-only coach steer a deeper analysis.',
    'Identify the exercise; whether there is a clear exercise to analyze (analyzable); the time window where the exercise is actually performed (segment, in whole seconds); the camera angle and a short note on what it shows / cannot show; whether motion is dynamic or static; a rough rep estimate; and a few candidate areas worth a close look.',
    'Return ONLY JSON: {"exercise":"<PL>","analyzable":true|false,"segment":{"start":<int>,"end":<int>},"angle":"front|side|45|back|overhead|other","angle_note":"<PL>","motion":"dynamic|static","reps_estimate":<int>,"observations":["<PL>"]}.',
    '',
    `User message: ${args.userMessage || '(brak)'}`,
    args.recentContext ? `Recent chat:\n${args.recentContext}` : '',
  ].join('\n');

  const text = await runWatchCall(args.userId, [
    { fileData: { fileUri: handle.fileUri, mimeType: handle.mimeType }, videoMetadata: { fps: 2 } },
    { text: prompt },
  ]);
  const parsed = OverviewSchema.safeParse(parseJsonObject(text));
  if (!parsed.success) {
    log.warn({ userId: args.userId, clipId: args.clipId }, 'watchClip: parse failed');
    return null;
  }
  const d = parsed.data;
  await saveClipOverview(args.userId, args.clipId, {
    exercise: d.exercise, segmentStart: d.segment.start, segmentEnd: d.segment.end,
    angle: d.angle, angleNote: d.angle_note, motion: d.motion, observations: d.observations,
    watcherModel: CLIP_ANALYZER_MODEL,
  });
  return {
    exercise: d.exercise, analyzable: d.analyzable, segment: d.segment, angle: d.angle,
    angleNote: d.angle_note, motion: d.motion, repsEstimate: d.reps_estimate, observations: d.observations,
  };
}
```

- [ ] **Step 6: Run tests + tsc, expect pass** — vitest PASS; `pnpm exec tsc --noEmit` clean.

- [ ] **Step 7: Commit**

```bash
git add src/server/llm/cost.ts src/server/llm/gemini.ts src/server/clips/watch.ts tests/server/clips/watch.test.ts
git commit -m "clip: add pass-1 watch (overview) + clip_watch/clip_analyze cost sources"
```

---

### Task 7: `clips/analyze.ts` (pass 2) — windowed analysis + frame extraction

**Files:**
- Create: `src/server/clips/analyze.ts`
- Test: `tests/server/clips/analyze.test.ts`

**Interfaces:**
- Consumes: `generateAgentStream`/`CLIP_ANALYZER_MODEL` (gemini.ts), `recordLlmCall`/`estimateCostUsd` (cost.ts), `readClipFile`/`clipAbsPath` (Task 3), `insertClipAnalysis` (Task 4), `getDataRoot`, plus `node:child_process` execFile (ffmpeg), `writePhotoFile` + `insertPhotoRow` (see step 1 — needs a new tiny store helper), `MediaResolution`/`ThinkingLevel`.
- Produces:
  - `ANALYZE_TASK = 'ZADANIE: ANALIZA TECHNIKI NAGRANIA'` (mock sentinel)
  - `MAX_HIGHLIGHTS = 6`
  - `type Highlight = { t: number; label: string; kind: 'good' | 'fault'; description: string; photoId: string | null }`
  - `type ClipAnalysisResult = { ok: true; exercise: string; reps: number; confidence: number; analysis: string; highlights: Highlight[] } | { ok: false; error: string }`
  - `analyzeClip(args: { userId; clipId; mime; focus; segment: { start; end }; fps: number; fileUri: string; fileMime: string; recentContext?; overview?: string; goalId?: string | null }): Promise<ClipAnalysisResult>` — the caller (the `analyze_clip` tool, Task 8) owns Files-API handle resolution and passes the already-resolved `fileUri`/`fileMime` in; this module stays a pure vision+frames unit (it never uploads).
  - `extractFrame(absClipPath: string, t: number, outPath: string): Promise<void>` (exported for the mock-boundary test)

**Frame storage:** highlight frames are `photos` rows. Add a helper `insertSentPhotoRow` to `src/server/photos/store.ts` (one new export) that inserts a fully-populated **sent** photo row and returns its id:

```ts
export async function insertSentPhotoRow(args: {
  userId: string; goalId: string | null; mime: string; bytes: number;
  width: number; height: number; kind: string; agentNote: string; description: string;
  sourceClipId: string;
}): Promise<string> {
  const rows = await db.insert(photos)
    .values({ ...args, status: 'sent', describedAt: new Date(), describerModel: 'clip_analyze' })
    .returning({ id: photos.id });
  const id = rows[0]?.id;
  if (!id) throw new Error('frame photo insert returned no id');
  return id;
}
```

**Load-bearing prompt sentence** (from the experiment — the one that made timestamps trustworthy): *"…wyobraź sobie, że ta klatka zostanie wycięta z nagrania i pokazana użytkownikowi obok Twojego opisu, więc musi naprawdę przedstawiać to, co opisujesz. Timestamp = bezwzględny czas od startu nagrania."*

**Frame ffmpeg command** (from the experiment): `ffmpeg -y -i <clip> -ss <t> -frames:v 1 -q:v 2 <out.jpg>` (`-ss` AFTER `-i` = frame-accurate; ffmpeg auto-uprights rotated phone clips). Frames are JPEG (`image/jpeg`).

**Clamp + cap (Global Constraints):** cap `highlights` to `MAX_HIGHLIGHTS`; clamp each `t` to `[segment.start, segment.end]` before extraction.

- [ ] **Step 1: Add `insertSentPhotoRow` to `photos/store.ts`** (the helper above), with a one-line unit test in `tests/server/photos/store-sent-row.test.ts` mirroring Task 4's `db` mock asserting `status:'sent'`, `kind:'form'`, `sourceClipId` are set.

- [ ] **Step 2: Write the failing analyze test**

`tests/server/clips/analyze.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const gen = vi.fn();
vi.mock('@/server/llm/gemini', () => ({ generateAgentStream: (...a: unknown[]) => gen(...a), CLIP_ANALYZER_MODEL: 'gemini-3.5-flash' }));
const record = vi.fn();
vi.mock('@/server/llm/cost', () => ({ recordLlmCall: (...a: unknown[]) => record(...a), estimateCostUsd: () => 0.044 }));
const insertAnalysis = vi.fn().mockResolvedValue(undefined);
vi.mock('@/server/clips/store', () => ({ insertClipAnalysis: (...a: unknown[]) => insertAnalysis(...a) }));
const insertFrame = vi.fn();
vi.mock('@/server/photos/store', () => ({ insertSentPhotoRow: (...a: unknown[]) => insertFrame(...a) }));
const execFileMock = vi.fn((_c, _a, cb: (e: unknown) => void) => cb(null));
vi.mock('node:child_process', () => ({ execFile: (...a: unknown[]) => execFileMock(...a) }));
vi.mock('@/server/clips/fs', () => ({ clipAbsPath: () => '/data/users/u1/clips/c1.mp4' }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/data' }));
vi.mock('node:fs/promises', async (orig) => ({ ...(await orig<object>()), readFile: vi.fn().mockResolvedValue(Buffer.from([1, 2, 3])), stat: vi.fn().mockResolvedValue({ size: 3 }), rm: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { analyzeClip } from '@/server/clips/analyze';

async function* streamOf(text: string) {
  yield { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 200, thoughtsTokenCount: 100 } };
}

const RESULT = JSON.stringify({
  exercise: 'pike push-up', reps: 6, confidence: 0.8, analysis: 'Solidny zakres ruchu, łokcie uciekają.',
  highlights: [
    { t: 1.3, label: 'dobra pozycja', kind: 'good', description: 'Stabilny tripod na starcie.' },
    { t: 4.8, label: 'łokcie na bok', kind: 'fault', description: 'Łokcie odchylają się od tułowia.' },
  ],
});

beforeEach(() => {
  gen.mockReset().mockResolvedValue(streamOf(RESULT));
  record.mockReset(); insertAnalysis.mockClear();
  insertFrame.mockReset().mockResolvedValueOnce('frame-photo-1').mockResolvedValueOnce('frame-photo-2');
  execFileMock.mockClear();
});

describe('analyzeClip', () => {
  it('windows via videoMetadata, cuts a frame per highlight, persists one analysis, returns photo_ids', async () => {
    const res = await analyzeClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', focus: 'lewy łokieć, cel: OAC', segment: { start: 0, end: 20 }, fps: 10, fileUri: 'https://g/abc', fileMime: 'video/mp4' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.highlights).toHaveLength(2);
    expect(res.highlights[0]!.photoId).toBe('frame-photo-1');
    expect(res.highlights[1]!.photoId).toBe('frame-photo-2');
    // windowed call: startOffset/endOffset are strings "<n>s"; fps numeric
    const contents = gen.mock.calls[0]![0].contents[0].parts;
    expect(contents[0].videoMetadata).toEqual({ startOffset: '0s', endOffset: '20s', fps: 10 });
    // one clip_analysis row, with photo_ids folded into highlights
    expect(insertAnalysis).toHaveBeenCalledWith(expect.objectContaining({ clipId: 'c1', fps: 10 }));
    expect(insertAnalysis.mock.calls[0]![0].highlights[0].photoId).toBe('frame-photo-1');
    // out = candidates(200) + thoughts(100) = 300
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ source: 'clip_analyze', outTokens: 300 }));
  });

  it('caps highlights at MAX_HIGHLIGHTS and clamps t into the segment', async () => {
    const many = { exercise: 'x', reps: 1, confidence: 0.5, analysis: 'a', highlights: Array.from({ length: 9 }, (_, i) => ({ t: i === 0 ? 99 : i, label: 'l', kind: 'good', description: 'd' })) };
    gen.mockResolvedValueOnce(streamOf(JSON.stringify(many)));
    insertFrame.mockReset().mockResolvedValue('fp');
    const res = await analyzeClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', focus: 'f', segment: { start: 0, end: 20 }, fps: 10, fileUri: 'https://g/abc', fileMime: 'video/mp4' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.highlights).toHaveLength(6); // capped
    // first highlight t=99 clamped to segment.end=20 before ffmpeg
    expect(execFileMock.mock.calls[0]![1]).toContain('20');
  });

  it('returns ok:false on unparseable output (no analysis row, no frames)', async () => {
    gen.mockResolvedValueOnce(streamOf('not json'));
    const res = await analyzeClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', focus: 'f', segment: { start: 0, end: 20 }, fps: 10, fileUri: 'https://g/abc', fileMime: 'video/mp4' });
    expect(res.ok).toBe(false);
    expect(insertAnalysis).not.toHaveBeenCalled();
  });

  it('still returns the result when the clip_analysis persist throws (best-effort)', async () => {
    insertAnalysis.mockRejectedValueOnce(new Error('db down'));
    const res = await analyzeClip({ userId: 'u1', clipId: 'c1', mime: 'video/mp4', focus: 'f', segment: { start: 0, end: 20 }, fps: 10, fileUri: 'https://g/abc', fileMime: 'video/mp4' });
    expect(res.ok).toBe(true);
  });
});
```

- [ ] **Step 3: Run test, expect fail** — FAIL (module not found).

- [ ] **Step 4: Implement `src/server/clips/analyze.ts`**

```ts
import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { MediaResolution, ThinkingLevel as SdkThinkingLevel, type Part } from '@google/genai';
import { z } from 'zod';
import { generateAgentStream, CLIP_ANALYZER_MODEL } from '@/server/llm/gemini';
import { recordLlmCall, estimateCostUsd } from '@/server/llm/cost';
import { insertClipAnalysis } from '@/server/clips/store';
import { insertSentPhotoRow } from '@/server/photos/store';
import { clipAbsPath } from '@/server/clips/fs';
import { getDataRoot } from '@/server/kb/fs';
import { log } from '@/server/log';

const execFileAsync = promisify(execFile);

export const ANALYZE_TASK = 'ZADANIE: ANALIZA TECHNIKI NAGRANIA';
export const MAX_HIGHLIGHTS = 6;

export type Highlight = { t: number; label: string; kind: 'good' | 'fault'; description: string; photoId: string | null };
export type ClipAnalysisResult =
  | { ok: true; exercise: string; reps: number; confidence: number; analysis: string; highlights: Highlight[] }
  | { ok: false; error: string };

const AnalysisSchema = z.object({
  exercise: z.string().min(1),
  reps: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1),
  analysis: z.string().min(1),
  highlights: z.array(z.object({
    t: z.number().nonnegative(),
    label: z.string().min(1),
    kind: z.enum(['good', 'fault']),
    description: z.string().min(1),
  })),
});

function parseJsonObject(text: string): unknown {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// -ss AFTER -i = frame-accurate decode-from-start; ffmpeg auto-uprights rotated phone clips.
export async function extractFrame(absClipPath: string, t: number, outPath: string): Promise<void> {
  await execFileAsync('ffmpeg', ['-y', '-i', absClipPath, '-ss', String(t), '-frames:v', '1', '-q:v', '2', outPath]);
}

function buildClipAnalysisPrompt(args: { focus: string; recentContext?: string; userMessage?: string; overview?: string }): string {
  return [
    ANALYZE_TASK,
    'You are a movement-technique expert for a Polish fitness coaching app. Critique the exercise in this clip IN POLISH.',
    args.overview ? `Overview from the watch pass:\n${args.overview}` : '',
    `Coach focus (goal / training age / concern + what to look at): ${args.focus}`,
    args.recentContext ? `Recent chat:\n${args.recentContext}` : '',
    'Instructions: timestamps are ABSOLUTE seconds from the clip start (not relative to the window). For any clearly risky/acrobatic movement you MUST include a brief safety note in the analysis. The clip may be slow-motion.',
    'For each highlight, wyobraź sobie, że ta klatka zostanie wycięta z nagrania i pokazana użytkownikowi obok Twojego opisu, więc musi naprawdę przedstawiać to, co opisujesz. Timestamp = bezwzględny czas od startu nagrania.',
    'Return ONLY JSON: {"exercise":"<PL>","reps":<int>,"confidence":0..1,"analysis":"<PL prose>","highlights":[{"t":<sec>,"label":"<=6 PL words","kind":"good|fault","description":"<PL>"}]}.',
  ].filter(Boolean).join('\n\n');
}

async function runAnalyzeCall(userId: string, parts: Part[]): Promise<{ text: string; inTokens: number; outTokens: number; cachedInTokens: number }> {
  const stream = await generateAgentStream({
    model: CLIP_ANALYZER_MODEL,
    contents: [{ role: 'user', parts }],
    config: {
      mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
      thinkingConfig: { thinkingLevel: SdkThinkingLevel.MEDIUM },
      responseMimeType: 'application/json',
    },
  });
  let text = '';
  let usage = { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, cachedContentTokenCount: 0 };
  for await (const chunk of stream as AsyncIterable<{
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number };
  }>) {
    for (const p of chunk.candidates?.[0]?.content?.parts ?? []) if (!p.thought && p.text) text += p.text;
    if (chunk.usageMetadata) {
      usage = {
        promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
        candidatesTokenCount: chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
        thoughtsTokenCount: chunk.usageMetadata.thoughtsTokenCount ?? usage.thoughtsTokenCount,
        cachedContentTokenCount: chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
      };
    }
  }
  const outTokens = usage.candidatesTokenCount + usage.thoughtsTokenCount;
  await recordLlmCall({ userId, model: CLIP_ANALYZER_MODEL, inTokens: usage.promptTokenCount, outTokens, cachedInTokens: usage.cachedContentTokenCount, source: 'clip_analyze' });
  return { text, inTokens: usage.promptTokenCount, outTokens, cachedInTokens: usage.cachedContentTokenCount };
}

export async function analyzeClip(args: {
  userId: string; clipId: string; mime: string; focus: string;
  segment: { start: number; end: number }; fps: number; recentContext?: string; overview?: string; goalId?: string | null;
  fileUri: string; fileMime: string;
}): Promise<ClipAnalysisResult> {
  let usage;
  let parsed;
  try {
    const r = await runAnalyzeCall(args.userId, [
      { fileData: { fileUri: args.fileUri, mimeType: args.fileMime }, videoMetadata: { startOffset: `${args.segment.start}s`, endOffset: `${args.segment.end}s`, fps: args.fps } },
      { text: buildClipAnalysisPrompt(args) },
    ]);
    usage = r;
    parsed = AnalysisSchema.safeParse(parseJsonObject(r.text));
  } catch (e) {
    log.warn({ err: e, userId: args.userId, clipId: args.clipId }, 'analyzeClip: vision call failed');
    return { ok: false, error: 'analysis failed' };
  }
  if (!parsed.success) {
    log.warn({ userId: args.userId, clipId: args.clipId }, 'analyzeClip: parse failed');
    return { ok: false, error: 'analysis parse failed' };
  }
  const d = parsed.data;

  // Cap highlights, clamp t into the segment, cut a frame per highlight → photos row.
  const clamp = (t: number) => Math.min(Math.max(t, args.segment.start), args.segment.end);
  const absClip = clipAbsPath(getDataRoot(), args.userId, args.clipId, args.mime);
  const highlights: Highlight[] = [];
  for (const h of d.highlights.slice(0, MAX_HIGHLIGHTS)) {
    const t = clamp(h.t);
    let photoId: string | null = null;
    try {
      const outPath = path.join(path.dirname(absClip), `${args.clipId}-frame-${highlights.length}.jpg`);
      await extractFrame(absClip, t, outPath);
      const data = await readFile(outPath);
      photoId = await insertSentPhotoRow({
        userId: args.userId, goalId: args.goalId ?? null, mime: 'image/jpeg', bytes: data.byteLength,
        width: 0, height: 0, kind: 'form', agentNote: h.label, description: h.description, sourceClipId: args.clipId,
      });
      await rm(outPath, { force: true });
    } catch (e) {
      log.warn({ err: e, userId: args.userId, clipId: args.clipId, t }, 'analyzeClip: frame extraction failed');
    }
    highlights.push({ t, label: h.label, kind: h.kind, description: h.description, photoId });
  }

  // Persist one clip_analysis row. Best-effort: a failed insert must not block the result.
  try {
    await insertClipAnalysis({
      clipId: args.clipId, question: args.focus, analysis: d.analysis, highlights,
      fps: args.fps, model: CLIP_ANALYZER_MODEL,
      costUsd: estimateCostUsd(CLIP_ANALYZER_MODEL, usage.inTokens, usage.outTokens, usage.cachedInTokens).toFixed(4),
    });
  } catch (e) {
    log.warn({ err: e, userId: args.userId, clipId: args.clipId }, 'analyzeClip: persist clip_analysis failed');
  }

  return { ok: true, exercise: d.exercise, reps: d.reps, confidence: d.confidence, analysis: d.analysis, highlights };
}
```

`analyzeClip` takes the already-resolved `fileUri`/`fileMime` (the cached handle, re-uploaded by the tool only if expired) — the tool (Task 8) owns that resolution so `analyze.ts` stays a pure vision+frames unit and never touches the Files API. The test calls above already pass `fileUri`/`fileMime`.

- [ ] **Step 5: Run tests + tsc, expect pass** — vitest PASS; tsc clean.

- [ ] **Step 6: Commit**

```bash
git add src/server/clips/analyze.ts src/server/photos/store.ts tests/server/clips/analyze.test.ts tests/server/photos/store-sent-row.test.ts
git commit -m "clip: add pass-2 analysis with windowed vision + ffmpeg frame extraction"
```

---

### Task 8: `agent/tools/clips.ts` — the `analyze_clip` tool + registration

**Files:**
- Create: `src/server/agent/tools/clips.ts`
- Modify: `src/server/agent/tools/index.ts` (import + register in `allTools`, after `askAboutPhotoTool` at line 67)
- Test: `tests/server/agent/tools/clips.test.ts`

**Interfaces:**
- Consumes: `analyzeClip` (Task 7), `getOwnedClips` (Task 4), `uploadClipToFilesApi` (Task 5), `cacheClipGeminiHandle` (Task 4), `CLIP_ANALYZER_MODEL`, `ToolDef`/`ToolContext` from `@/server/agent/types`, `Type`/`Schema` from `@google/genai`, `z`.
- Produces: `analyzeClipTool: ToolDef`. Tool result shape (consumed by `collectClipFrames` in Task 9): `{ ok: true; exercise; reps; confidence; analysis; highlights: [{ t; label; kind; description; photo_id: string|null }] }` or `{ ok: false; error }`.

**Tool param schema** (`analyze_clip({ clip_id, focus, segment?, fps? })`): mirrors `photos.ts:17-35` Schema style.
- `clip_id`: required string (uuid)
- `focus`: required string (the trainer's context-rich directives)
- `segment`: optional `{ start, end }` — defaults to the clip's stored overview segment
- `fps`: optional number — defaults from the clip's `motion` (`static`→5 else 10)

**Ownership + handle reuse (hardening §14):** verify the clip is owned + `sent`; reuse the cached `gemini_file_uri`/`gemini_file_expires_at` from the row (pass the uri straight to `analyzeClip`, NO re-upload) when still valid (expiresAt > now + 60s); otherwise upload via `uploadClipToFilesApi` and re-cache (name + uri + expiry). Additionally, when reusing a cached handle, wrap the `analyzeClip` call so a Files-API "file not found / expired / permission" error triggers ONE re-upload + retry (spec §14 — treat a stale handle as re-upload-and-retry). The loop auto-audits — NO manual `agent_audit`.

- [ ] **Step 1: Write the failing test**

`tests/server/agent/tools/clips.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const analyze = vi.fn();
vi.mock('@/server/clips/analyze', () => ({ analyzeClip: (...a: unknown[]) => analyze(...a) }));
const getOwned = vi.fn();
const cacheHandle = vi.fn();
vi.mock('@/server/clips/store', () => ({ getOwnedClips: (...a: unknown[]) => getOwned(...a), cacheClipGeminiHandle: (...a: unknown[]) => cacheHandle(...a) }));
const upload = vi.fn();
vi.mock('@/server/clips/files-api', () => ({ uploadClipToFilesApi: (...a: unknown[]) => upload(...a) }));
vi.mock('@/server/llm/gemini', () => ({ CLIP_ANALYZER_MODEL: 'gemini-3.5-flash' }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { analyzeClipTool } from '@/server/agent/tools/clips';

const CID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
const ctx = { userId: 'u1', invocationContext: 'chat' as const };
const future = new Date(Date.now() + 3600_000);

beforeEach(() => {
  analyze.mockReset(); getOwned.mockReset(); upload.mockReset(); cacheHandle.mockReset();
  analyze.mockResolvedValue({ ok: true, exercise: 'pompki', reps: 6, confidence: 0.8, analysis: 'a', highlights: [{ t: 1.3, label: 'l', kind: 'good', description: 'd', photoId: 'fp1' }] });
});

describe('analyze_clip tool', () => {
  it('errors when the clip is not owned/sent', async () => {
    getOwned.mockResolvedValueOnce([]);
    const r = await analyzeClipTool.execute({ clip_id: CID, focus: 'f' }, ctx) as { ok: boolean };
    expect(r.ok).toBe(false);
  });

  it('reuses a valid cached handle (no re-upload), defaults segment+fps from overview, returns photo_id-bearing highlights', async () => {
    getOwned.mockResolvedValueOnce([{ id: CID, userId: 'u1', status: 'sent', mime: 'video/mp4', motion: 'static', segmentStart: 0, segmentEnd: 20, geminiFileName: 'files/abc', geminiFileUri: 'https://g/abc', geminiFileExpiresAt: future }]);
    const r = await analyzeClipTool.execute({ clip_id: CID, focus: 'lewy łokieć' }, ctx) as { ok: boolean; highlights: { photo_id: string | null }[] };
    expect(r.ok).toBe(true);
    expect(upload).not.toHaveBeenCalled(); // cached uri reused
    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ fileUri: 'https://g/abc', segment: { start: 0, end: 20 }, fps: 5 })); // static→5
    expect(r.highlights[0]!.photo_id).toBe('fp1'); // snake_case in tool result
  });

  it('re-uploads when the cached handle is missing/expired', async () => {
    getOwned.mockResolvedValueOnce([{ id: CID, userId: 'u1', status: 'sent', mime: 'video/mp4', motion: 'dynamic', segmentStart: 0, segmentEnd: 10, geminiFileName: null, geminiFileUri: null, geminiFileExpiresAt: null }]);
    upload.mockResolvedValueOnce({ fileName: 'files/new', fileUri: 'https://g/new', mimeType: 'video/mp4', expiresAt: future });
    const r = await analyzeClipTool.execute({ clip_id: CID, focus: 'f', fps: 10 }, ctx) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(upload).toHaveBeenCalled();
    expect(cacheHandle).toHaveBeenCalledWith('u1', CID, expect.objectContaining({ geminiFileName: 'files/new', geminiFileUri: 'https://g/new' }));
    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ fileUri: 'https://g/new', fps: 10 }));
  });

  it('re-uploads + retries ONCE when the cached uri is stale (Files-API not-found)', async () => {
    getOwned.mockResolvedValueOnce([{ id: CID, userId: 'u1', status: 'sent', mime: 'video/mp4', motion: 'dynamic', segmentStart: 0, segmentEnd: 10, geminiFileName: 'files/stale', geminiFileUri: 'https://g/stale', geminiFileExpiresAt: future }]);
    // First (reuse) analyze throws a Files-API not-found; the tool re-uploads + retries.
    analyze.mockReset()
      .mockRejectedValueOnce(new Error('PERMISSION_DENIED: file files/stale not found'))
      .mockResolvedValueOnce({ ok: true, exercise: 'pompki', reps: 6, confidence: 0.8, analysis: 'a', highlights: [{ t: 1, label: 'l', kind: 'good', description: 'd', photoId: 'fp1' }] });
    upload.mockResolvedValueOnce({ fileName: 'files/fresh', fileUri: 'https://g/fresh', mimeType: 'video/mp4', expiresAt: future });
    const r = await analyzeClipTool.execute({ clip_id: CID, focus: 'f' }, ctx) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1); // single re-upload on the stale-handle retry
    expect(analyze).toHaveBeenCalledTimes(2); // reuse attempt + retry
    expect(analyze.mock.calls[1]![0]).toMatchObject({ fileUri: 'https://g/fresh' });
    expect(cacheHandle).toHaveBeenCalledWith('u1', CID, expect.objectContaining({ geminiFileUri: 'https://g/fresh' }));
  });
});
```

- [ ] **Step 2: Run test, expect fail** — FAIL (module not found).

- [ ] **Step 3: Implement `src/server/agent/tools/clips.ts`**

```ts
import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import { analyzeClip } from '@/server/clips/analyze';
import { getOwnedClips, cacheClipGeminiHandle } from '@/server/clips/store';
import { uploadClipToFilesApi } from '@/server/clips/files-api';
import { clipAbsPath } from '@/server/clips/fs';
import { getDataRoot } from '@/server/kb/fs';
import { log } from '@/server/log';
import type { ToolDef } from '@/server/agent/types';

export const AnalyzeClipInput = z.object({
  clip_id: z.string().uuid(),
  focus: z.string().min(1).max(2000),
  segment: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).optional(),
  fps: z.number().int().min(1).max(30).optional(),
}).strict();

const analyzeClipSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    clip_id: { type: Type.STRING, description: 'Clip id from the [Nagranie od użytkownika — id …] marker or [CLIPS_INDEX].' },
    focus: { type: Type.STRING, description: 'Your context-rich directives in Polish: the goal, training age, the concern, and what to look at (e.g. tracking from the overview\'s observations).' },
    segment: {
      type: Type.OBJECT,
      description: 'Optional time window (whole seconds). Defaults to the overview segment.',
      properties: { start: { type: Type.NUMBER }, end: { type: Type.NUMBER } },
      required: ['start', 'end'],
    },
    fps: { type: Type.NUMBER, description: 'Optional sampling rate. Defaults from motion (static→5, dynamic→10).' },
  },
  required: ['clip_id', 'focus'],
};

export const analyzeClipTool: ToolDef = {
  name: 'analyze_clip',
  description:
    "Run a deep technique analysis on a user-uploaded exercise clip you already have an overview for (the [Nagranie od użytkownika — id …] marker / [CLIPS_INDEX]). Reads the overview to scope the segment + fps, but you steer it: pass `focus` enriched with the goal, training age, the user's concern, and the overview's observations. Returns a Polish critique plus timestamped highlight frames (each with a photo_id you reference inline as [etykieta](#frame:<photo_id>) — use the exact ids returned, never invent). For an uncovered detail, call again with a narrower `focus`. Don't re-call if [CLIPS_INDEX] already answers it.",
  parameters: analyzeClipSchema,
  async execute(input, ctx) {
    const { clip_id, focus, segment, fps } = AnalyzeClipInput.parse(input);
    const [clip] = await getOwnedClips(ctx.userId, [clip_id]);
    if (!clip || clip.status !== 'sent') return { ok: false, error: 'no such clip' };

    // Resolve the segment (overview default) and fps (from motion).
    const seg = segment ?? {
      start: clip.segmentStart ?? 0,
      end: clip.segmentEnd ?? clip.durationSec ?? 90,
    };
    const resolvedFps = fps ?? (clip.motion === 'static' ? 5 : 10);

    const overview = clip.exercise
      ? `${clip.exercise}; ujęcie ${clip.angle}; ${(clip.observations ?? []).join(', ')}`
      : undefined;
    const runAnalyze = (fileUri: string, fileMime: string) =>
      analyzeClip({
        userId: ctx.userId, clipId: clip.id, mime: clip.mime, focus, segment: seg, fps: resolvedFps,
        goalId: clip.goalId, fileUri, fileMime, overview,
      });

    // Upload the clip to the Files API + cache name + uri + expiry on the row.
    const uploadAndCache = async () => {
      const h = await uploadClipToFilesApi(clipAbsPath(getDataRoot(), ctx.userId, clip.id, clip.mime), clip.mime);
      await cacheClipGeminiHandle(ctx.userId, clip.id, {
        geminiFileName: h.fileName, geminiFileUri: h.fileUri, geminiFileExpiresAt: h.expiresAt,
      });
      return { fileUri: h.fileUri, fileMime: h.mimeType };
    };

    // A Files-API handle is gone if Gemini reports it not-found / expired / no permission.
    const isStaleHandleError = (e: unknown) =>
      /not.?found|expired|permission|PERMISSION_DENIED|NOT_FOUND/i.test(e instanceof Error ? e.message : String(e));

    let result;
    const cachedValid =
      clip.geminiFileUri && clip.geminiFileExpiresAt && clip.geminiFileExpiresAt.getTime() > Date.now() + 60_000;
    if (cachedValid) {
      // True one-upload reuse: pass the cached uri straight through, NO re-upload (spec §4/§10).
      try {
        result = await runAnalyze(clip.geminiFileUri!, clip.mime);
      } catch (e) {
        if (!isStaleHandleError(e)) {
          log.warn({ err: e, userId: ctx.userId, clipId: clip.id }, 'analyze_clip: analysis failed');
          return { ok: false, error: 'analysis failed' };
        }
        // Stale handle → re-upload + retry ONCE (spec §14).
        log.info({ userId: ctx.userId, clipId: clip.id }, 'analyze_clip: stale handle, re-uploading + retrying');
        try {
          const fresh = await uploadAndCache();
          result = await runAnalyze(fresh.fileUri, fresh.fileMime);
        } catch (e2) {
          log.warn({ err: e2, userId: ctx.userId, clipId: clip.id }, 'analyze_clip: re-upload/retry failed');
          return { ok: false, error: 'could not prepare clip for analysis' };
        }
      }
    } else {
      try {
        const fresh = await uploadAndCache();
        result = await runAnalyze(fresh.fileUri, fresh.fileMime);
      } catch (e) {
        log.warn({ err: e, userId: ctx.userId, clipId: clip.id }, 'analyze_clip: upload/analysis failed');
        return { ok: false, error: 'could not prepare clip for analysis' };
      }
    }

    if (!result.ok) return result;
    // Map photoId → photo_id for the tool result the trainer reads (snake_case convention).
    return {
      ok: true, exercise: result.exercise, reps: result.reps, confidence: result.confidence, analysis: result.analysis,
      highlights: result.highlights.map((h) => ({ t: h.t, label: h.label, kind: h.kind, description: h.description, photo_id: h.photoId })),
    };
  },
};
```

- [ ] **Step 4: Register in `tools/index.ts`** — import `{ analyzeClipTool } from './clips'` and add it to `allTools` right after `askAboutPhotoTool` (line 67), under a `// Clips` comment.

- [ ] **Step 5: Run tests + tsc, expect pass** — vitest PASS; tsc clean.

- [ ] **Step 6: Commit**

```bash
git add src/server/agent/tools/clips.ts src/server/agent/tools/index.ts tests/server/agent/tools/clips.test.ts
git commit -m "agent: add analyze_clip tool + register"
```

---

### Task 9: types + loop `collectClipFrames` + `send_user_message` note

**Files:**
- Modify: `src/server/agent/types.ts` (add `InlineFrameRef`, `ClipRef`; extend `AgentInput`, `recentMessages`, `final` event, `ChatMessageMetadata`)
- Modify: `src/server/agent/loop.ts` (add `collectClipFrames`, the `frames` accumulator, attach to all `final` events)
- Modify: `src/server/agent/tools/send-message.ts` (text param description: add `#frame:<id>`)
- Test: `tests/server/agent/loop.test.ts` (add a `collectClipFrames` case)

**Interfaces:**
- Produces:
  - `type InlineFrameRef = { id: string; caption: string }`
  - `type ClipRef = { id: string; mime: string }`
  - `AgentInput.clip?: ClipRef`; `recentMessages[].clip?: ClipRef`
  - `final` event gains `frames?: InlineFrameRef[]`
  - `ChatMessageMetadata.frames?: InlineFrameRef[]`; `ChatMessageMetadata.clip?: { id; mime; durationSec? }`
- Consumes: the `analyze_clip` tool result `{ highlights: [{ label, description, photo_id }] }` from Task 8.

- [ ] **Step 1: Write the failing test** — add to `tests/server/agent/loop.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { collectClipFrames } from '@/server/agent/loop';
import type { InlineFrameRef } from '@/server/agent/types';

describe('collectClipFrames', () => {
  it('folds analyze_clip highlights into frames, deduped by id, skipping null photo_id', () => {
    const frames: InlineFrameRef[] = [];
    collectClipFrames({ ok: true, highlights: [
      { label: 'dobra pozycja', description: 'tripod', photo_id: 'p1' },
      { label: 'łokcie', description: 'flare', photo_id: 'p2' },
      { label: 'brak klatki', description: 'x', photo_id: null },
    ] }, frames);
    collectClipFrames({ ok: true, highlights: [{ label: 'dup', description: 'y', photo_id: 'p1' }] }, frames);
    expect(frames).toEqual([
      { id: 'p1', caption: 'tripod' },
      { id: 'p2', caption: 'flare' },
    ]);
  });

  it('ignores non-clip tool results', () => {
    const frames: InlineFrameRef[] = [];
    collectClipFrames({ ok: true, answer: 'not a clip' }, frames);
    expect(frames).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test, expect fail** — `pnpm exec vitest run tests/server/agent/loop.test.ts` → FAIL (`collectClipFrames` not exported).

- [ ] **Step 3: Implement the types** (in `src/server/agent/types.ts`):

After `PhotoRef` (line 49):

```ts
// Reference to a stored clip; mime resolves the file extension.
export type ClipRef = { id: string; mime: string };

// An extracted highlight frame the analyze_clip tool produced. The agent carries only the
// frame's photos.id; the loop collects these off the tool result (collectClipFrames) and the
// chat surface renders an inline expand-in-place thumbnail. caption = the highlight description.
export type InlineFrameRef = { id: string; caption: string };
```

Extend `AgentInput` (line 51) — add after `photos?` (line 61): `clip?: ClipRef;`. Extend `recentMessages` item (line 59) — add `clip?: ClipRef`. Extend the `final` event (lines 34-45) — add `frames?: InlineFrameRef[];`. Extend `ChatMessageMetadata` (lines 118-127) — add `frames?: InlineFrameRef[];` and `clip?: { id: string; mime: string; durationSec?: number };`.

- [ ] **Step 4: Implement `collectClipFrames` in `loop.ts`** (sibling of `collectVideos` at line 130). Add `InlineFrameRef` to the type import on line 13. After `collectVideos`:

```ts
// Mirror of collectVideos for analyze_clip: fold each tool result's `highlights` into the
// run-wide frame list, deduped by photo id (frames have no slug). A highlight with a null
// photo_id (frame extraction failed) is skipped — the model can still mention it in prose,
// but there is no #frame target. caption carries the highlight description (shown expanded).
function collectClipFrames(result: unknown, frames: InlineFrameRef[]): void {
  if (result && typeof result === 'object' && Array.isArray((result as { highlights?: unknown }).highlights)) {
    for (const h of (result as { highlights: Array<{ photo_id?: string | null; description?: string }> }).highlights) {
      if (h?.photo_id && !frames.some((x) => x.id === h.photo_id)) {
        frames.push({ id: h.photo_id, caption: h.description ?? '' });
      }
    }
  }
}
export { collectClipFrames };
```

Add a `const frames: InlineFrameRef[] = [];` accumulator next to `const videos` (line 171). Call `collectClipFrames(result, frames);` right after `collectVideos(result, videos);` (line 278). Attach `frames: frames.length > 0 ? frames : undefined` to EVERY `final` event that carries `videos` — the three sites: the no-toolCalls final (line 221-227), the terminal `send_user_message` final (lines 359-366). (Give-up/error finals don't carry videos, so they don't carry frames either.)

- [ ] **Step 5: Update `send-message.ts` text param description** (line 88):

```ts
    text: { type: Type.STRING, description: 'The reply, Polish markdown. May contain #video:<slug> links for fetched videos and #frame:<id> links for analyze_clip highlight frames.' },
```

- [ ] **Step 6: Run tests + tsc, expect pass** — `pnpm exec vitest run tests/server/agent/loop.test.ts` PASS; tsc clean.

- [ ] **Step 7: Commit**

```bash
git add src/server/agent/types.ts src/server/agent/loop.ts src/server/agent/tools/send-message.ts tests/server/agent/loop.test.ts
git commit -m "agent: collect analyze_clip frames into final.frames; add ClipRef/InlineFrameRef"
```

---

### Task 10: `agent/context.ts` — `[CLIPS_INDEX]` + clip markers

**Files:**
- Modify: `src/server/agent/context.ts`
- Test: `tests/server/agent/context.test.ts` (add `[CLIPS_INDEX]` + clip-marker cases)

**Interfaces:**
- Consumes: `listRecentClips`/`listAnalysesForClips`/`getOwnedClips` (Task 4), `CLIPS_INDEX_LIMIT` (Task 2), `ClipRef`/`AgentInput` (Task 9).
- Produces: a `[CLIPS_INDEX]` section in the preamble (2-analyses-per-clip cap + char budget mirroring `ANALYSES_PER_PHOTO`/`ANALYSES_CHAR_BUDGET`); the current message's clip injected as the id-prefixed overview marker; historical clips with a deep analysis injected as the `analiza techniki` marker. Asserts zero video/inlineData parts reach the trainer.

- [ ] **Step 1: Add clip mocks to the test file** — extend the existing `vi.mock('@/server/clips/store', ...)` (create it) with `listRecentClips: vi.fn()`, `listAnalysesForClips: vi.fn()`, `getOwnedClips: vi.fn()`, all defaulting to `[]` in `beforeEach` (mirror the photo mocks at context.test.ts:18-23, 92-94).

- [ ] **Step 2: Write the failing tests**

```ts
it('renders [CLIPS_INDEX] from listRecentClips with resurfaced analyses (2-per cap)', async () => {
  vi.mocked(listRecentClips).mockResolvedValueOnce([
    { id: 'cl1', createdAt: new Date('2026-06-20T08:00:00Z'), exercise: 'pompki w staniu', angle: 'side' } as never,
  ]);
  vi.mocked(listAnalysesForClips).mockResolvedValueOnce([
    { clipId: 'cl1', question: 'lewy łokieć', analysis: 'Łokieć ucieka na bok.', createdAt: new Date('2026-06-20T09:00:00Z') },
    { clipId: 'cl1', question: 'biodra', analysis: 'Za płaska pozycja.', createdAt: new Date('2026-06-20T08:30:00Z') },
    { clipId: 'cl1', question: 'stopy', analysis: 'trzecia analiza', createdAt: new Date('2026-06-20T08:10:00Z') },
  ] as never);
  const contents = await buildInitialMessages({ userId: 'u1', userMessage: 'hej', recentMessages: [], now: new Date('2026-06-21T10:00:00Z') });
  const preamble = msgText(contents[0]!);
  expect(preamble).toContain('[CLIPS_INDEX]');
  expect(preamble).toContain('- cl1 2026-06-20 pompki w staniu [side]');
  expect(preamble).toContain('analiza 2026-06-20: Łokieć ucieka na bok.');
  expect(preamble).not.toContain('trzecia analiza'); // 2-per-clip cap
});

it('injects the current-clip overview marker (no bytes)', async () => {
  vi.mocked(getOwnedClips).mockResolvedValueOnce([
    { id: 'cl1', exercise: 'pompki', angle: 'side', angleNote: 'profil', motion: 'dynamic', segmentStart: 0, segmentEnd: 20, observations: ['łokcie'] } as never,
  ]);
  const contents = await buildInitialMessages({ userId: 'u1', userMessage: 'oceń', recentMessages: [], clip: { id: 'cl1', mime: 'video/mp4' }, now: new Date('2026-06-21T10:00:00Z') });
  const full = contents.map(msgText).join('\n');
  expect(full).toContain('[Nagranie od użytkownika — id cl1');
  expect(full).toContain('analyze_clip');
  // No video/inlineData part ever reaches the trainer.
  for (const m of contents) {
    if (m.role === 'user') for (const p of m.parts) expect(p).not.toHaveProperty('fileData');
  }
});
```

- [ ] **Step 3: Run test, expect fail** — FAIL (no `[CLIPS_INDEX]`).

- [ ] **Step 4: Implement in `context.ts`**

Add constants near `ANALYSES_PER_PHOTO` (line 71):

```ts
const ANALYSES_PER_CLIP = 2;
const CLIP_ANALYSES_CHAR_BUDGET = 1500;
```

Add a `neutralClipMarkerParts` helper (sibling of `neutralPhotoDescParts`, line 248) that, given the current `ClipRef` + a `Map<id, clipRow>`, emits the id-prefixed overview marker (§7) or a degraded `(nie udało się obejrzeć nagrania)` marker, and for a historical clip with a deep analysis emits `[Nagranie od użytkownika — id {id} — analiza techniki:\n{analysis}]`. Imports: add `listRecentClips`, `listAnalysesForClips`, `getOwnedClips` from `@/server/clips/store`, `CLIPS_INDEX_LIMIT` from `@/server/clips/validate`, `ClipRef` to the type import.

In `buildPreamble`, add `listRecentClips(input.userId, CLIPS_INDEX_LIMIT)` to the parallel `Promise.all` (line 329); fetch `listAnalysesForClips` for the returned ids (mirror the photo `analysesByPhoto` map at lines 340-348, capped at `ANALYSES_PER_CLIP`); render the `[CLIPS_INDEX]` section after `[PHOTOS_INDEX]` (after line 486) using the spec's format and `CLIP_ANALYSES_CHAR_BUDGET`:

```ts
sections.push('');
sections.push('[CLIPS_INDEX]');
if (clipRows.length === 0) {
  sections.push('(brak)');
} else {
  let clipAnalysisCharBudget = CLIP_ANALYSES_CHAR_BUDGET;
  for (const c of clipRows) {
    const date = formatLocalTime(c.createdAt).slice(0, 10);
    sections.push(`- ${c.id} ${date} ${c.exercise ?? '(nieobejrzane)'} [${c.angle ?? '?'}]`);
    for (const a of analysesByClip.get(c.id) ?? []) {
      const aDate = formatLocalTime(a.createdAt).slice(0, 10);
      const line = `    · analiza ${aDate}: ${truncate(a.analysis, 120)} (focus: ${truncate(a.question, 80)})`;
      if (line.length > clipAnalysisCharBudget) break;
      clipAnalysisCharBudget -= line.length;
      sections.push(line);
    }
  }
}
```

In `buildInitialMessages`, fetch the current+historical clip rows (a `fetchClipRows(input)` helper mirroring `fetchPhotoDescriptions`, line 263) and append `neutralClipMarkerParts(input.clip, ...)` to `finalMessage.parts` (line 532) and the historical clip markers to each history turn's parts (line 517). The current clip's marker uses the overview format from §7:

```ts
`[Nagranie od użytkownika — id ${id} — ~${dur}s, ujęcie: ${angle} (${angleNote}); ćwiczenie: ${exercise}; ruch: ${motion}; segment ${start}–${end}s; warto przyjrzeć się: ${observations.join(', ')}. Aby uzyskać szczegółową analizę z klatkami wywołaj analyze_clip (dodaj kontekst: cel, staż, na co zwrócić uwagę).]`
```

- [ ] **Step 5: Run tests + tsc, expect pass** — PASS; tsc clean.

- [ ] **Step 6: Commit**

```bash
git add src/server/agent/context.ts tests/server/agent/context.test.ts
git commit -m "agent: add [CLIPS_INDEX] resurfacing + id-prefixed clip markers (text only)"
```

---

### Task 11: `/api/clips` routes — POST upload (+ ffprobe cap) + GET (Range) + DELETE

**Files:**
- Create: `src/app/api/clips/route.ts` (POST)
- Create: `src/app/api/clips/[id]/route.ts` (GET + DELETE)
- Test: `tests/app/api/clips-routes.test.ts`

**Interfaces:**
- Consumes: `auth`, `getActiveGoal`, `getDataRoot`, `writeClipFile`/`readClipFile`/`deleteClipFile`/`clipAbsPath`/`probeDurationSec` (Task 3), `insertDraftClip`/`setClipDuration`/`reapStaleDraftClips`/`getOwnedClips`/`deleteDraftClip` (Task 4), `MAX_CLIP_BYTES`/`MAX_CLIP_DURATION_SEC`/`sniffClipMime` (Task 2), `jsonError`.
- Produces: `POST /api/clips` → `{ id }`; `GET /api/clips/[id]` (streams with `Content-Type`, `Accept-Ranges: bytes`, HTTP Range, `Cache-Control: private, immutable`, `X-Content-Type-Options: nosniff`); `DELETE /api/clips/[id]` (draft only).

POST mirrors `photos/route.ts:18-71` with two differences: `MAX_CLIP_BYTES` (100 MB) + the **ffprobe duration cap** after writing the file. The route writes the file FIRST (ffprobe needs a path), probes it, and if `> MAX_CLIP_DURATION_SEC` or unprobeable, deletes the file + the draft row and returns 400.

GET adds HTTP Range support so `<video>` can seek.

- [ ] **Step 1: Write the failing test**

`tests/app/api/clips-routes.test.ts` (`// @vitest-environment node`; mirror `photos-routes.test.ts:1-55` mock layout, plus `probeDurationSec`):

```ts
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({ getActiveGoal: vi.fn().mockResolvedValue(null) }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: vi.fn(() => '/tmp/clips-route-test') }));
vi.mock('@/server/clips/fs', () => ({
  writeClipFile: vi.fn().mockResolvedValue(undefined),
  readClipFile: vi.fn(),
  deleteClipFile: vi.fn().mockResolvedValue(undefined),
  clipAbsPath: vi.fn(() => '/tmp/clips-route-test/x.mp4'),
  probeDurationSec: vi.fn(),
}));
vi.mock('@/server/clips/store', () => ({
  insertDraftClip: vi.fn(),
  setClipDuration: vi.fn().mockResolvedValue(undefined),
  getOwnedClips: vi.fn(),
  deleteDraftClip: vi.fn(),
  reapStaleDraftClips: vi.fn().mockResolvedValue([]),
}));

import { auth } from '@/server/auth';
import { probeDurationSec, readClipFile, deleteClipFile } from '@/server/clips/fs';
import { insertDraftClip, setClipDuration, getOwnedClips, deleteDraftClip } from '@/server/clips/store';
import { POST } from '@/app/api/clips/route';
import { GET, DELETE } from '@/app/api/clips/[id]/route';

const CID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
// mp4 ftyp@4
const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
function upload(bytes: Buffer): Request {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(bytes)]), 'clip.mp4');
  return new Request('http://t/api/clips', { method: 'POST', body: fd });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.mocked(auth).mockReset().mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(insertDraftClip).mockReset().mockResolvedValue(CID);
  vi.mocked(setClipDuration).mockClear();
  vi.mocked(probeDurationSec).mockReset().mockResolvedValue(12);
  vi.mocked(getOwnedClips).mockReset();
  vi.mocked(deleteDraftClip).mockReset();
  vi.mocked(readClipFile).mockReset();
  vi.mocked(deleteClipFile).mockClear();
});

describe('POST /api/clips', () => {
  it('401 unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await POST(upload(MP4))).status).toBe(401);
  });
  it('400 on non-video bytes', async () => {
    const r = await POST(upload(Buffer.from('not a video at all xx')));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('bad_type');
  });
  it('stores a valid mp4, persists the ffprobe duration, returns id', async () => {
    const r = await POST(upload(MP4));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id: CID });
    // Draft row inserted with null duration; the true ffprobe duration is written after probing.
    expect(insertDraftClip).toHaveBeenCalledWith(expect.objectContaining({ mime: 'video/mp4', durationSec: null }));
    expect(setClipDuration).toHaveBeenCalledWith({ clipId: CID, durationSec: 12 });
  });
  it('400 + cleanup when ffprobe duration exceeds the cap', async () => {
    vi.mocked(probeDurationSec).mockResolvedValueOnce(91);
    const r = await POST(upload(MP4));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('too_long');
    expect(deleteClipFile).toHaveBeenCalled();
    expect(deleteDraftClip).toHaveBeenCalled();
  });
  it('400 when ffprobe cannot read the file (untrusted duration)', async () => {
    vi.mocked(probeDurationSec).mockResolvedValueOnce(null);
    const r = await POST(upload(MP4));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('bad_duration');
  });
});

describe('GET /api/clips/[id]', () => {
  it('404 for non-uuid + not-owned', async () => {
    expect((await GET(new Request('http://t'), params('nope'))).status).toBe(404);
    vi.mocked(getOwnedClips).mockResolvedValueOnce([]);
    expect((await GET(new Request('http://t'), params(CID))).status).toBe(404);
  });
  it('streams full body with mime + immutable cache + Accept-Ranges', async () => {
    vi.mocked(getOwnedClips).mockResolvedValueOnce([{ id: CID, mime: 'video/mp4' } as never]);
    vi.mocked(readClipFile).mockResolvedValueOnce(MP4);
    const r = await GET(new Request('http://t'), params(CID));
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('video/mp4');
    expect(r.headers.get('Accept-Ranges')).toBe('bytes');
    expect(r.headers.get('Cache-Control')).toContain('immutable');
  });
  it('honors a Range header with 206 + Content-Range', async () => {
    vi.mocked(getOwnedClips).mockResolvedValueOnce([{ id: CID, mime: 'video/mp4' } as never]);
    vi.mocked(readClipFile).mockResolvedValueOnce(MP4);
    const req = new Request('http://t', { headers: { Range: 'bytes=0-3' } });
    const r = await GET(req, params(CID));
    expect(r.status).toBe(206);
    expect(r.headers.get('Content-Range')).toBe(`bytes 0-3/${MP4.length}`);
    expect((await r.arrayBuffer()).byteLength).toBe(4);
  });
});

describe('DELETE /api/clips/[id]', () => {
  it('404 when not a draft owned by the user', async () => {
    vi.mocked(deleteDraftClip).mockResolvedValueOnce(null);
    expect((await DELETE(new Request('http://t'), params(CID))).status).toBe(404);
  });
  it('deletes draft row + file', async () => {
    vi.mocked(deleteDraftClip).mockResolvedValueOnce({ id: CID, mime: 'video/mp4' } as never);
    expect((await DELETE(new Request('http://t'), params(CID))).status).toBe(200);
  });
});
```

- [ ] **Step 2: Run test, expect fail** — FAIL (routes not found).

- [ ] **Step 3: Implement `src/app/api/clips/route.ts`** (POST; mirrors photos POST + ffprobe):

```ts
import { auth } from '@/server/auth';
import { getActiveGoal } from '@/server/db/queries';
import { getDataRoot } from '@/server/kb/fs';
import { clipAbsPath, deleteClipFile, probeDurationSec, writeClipFile } from '@/server/clips/fs';
import { deleteDraftClip, insertDraftClip, reapStaleDraftClips, setClipDuration } from '@/server/clips/store';
import { MAX_CLIP_BYTES, MAX_CLIP_DURATION_SEC, sniffClipMime } from '@/server/clips/validate';
import { jsonError } from '@/lib/api-errors';
import { log } from '@/server/log';

export const runtime = 'nodejs';

function advisoryDim(v: FormDataEntryValue | null): number | null {
  const n = typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 10_000 ? Math.round(n) : null;
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;

  const contentLength = Number(req.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_CLIP_BYTES + 256 * 1024) {
    return jsonError(413, 'file too large', { code: 'too_large' });
  }

  let form: FormData;
  try { form = await req.formData(); } catch { return jsonError(400, 'expected multipart form data', { code: 'bad_form' }); }
  const file = form.get('file');
  if (!(file instanceof Blob)) return jsonError(400, 'file field is required', { code: 'missing_file' });
  if (file.size > MAX_CLIP_BYTES) return jsonError(400, 'file too large', { code: 'too_large' });

  const data = Buffer.from(await file.arrayBuffer());
  const mime = sniffClipMime(data);
  if (!mime) return jsonError(400, 'unsupported video format', { code: 'bad_type' });

  // Insert the draft row FIRST (status 'draft', null duration — ffprobe needs a file path,
  // and the row must precede the file so a write failure can't strand an unreferenced file).
  const active = await getActiveGoal(userId);
  const id = await insertDraftClip({
    userId, goalId: active?.id ?? null, mime, bytes: data.byteLength,
    durationSec: null, width: advisoryDim(form.get('width')), height: advisoryDim(form.get('height')),
  });
  await writeClipFile(getDataRoot(), userId, id, mime, data);

  // Real server-side duration cap via ffprobe (the client value is advisory only). An
  // un-probeable file can't be capped → reject it rather than trust the client.
  const durationSec = await probeDurationSec(clipAbsPath(getDataRoot(), userId, id, mime));
  if (durationSec === null) {
    await deleteClipFile(getDataRoot(), userId, id, mime);
    await deleteDraftClip(userId, id);
    return jsonError(400, 'could not read clip duration', { code: 'bad_duration' });
  }
  if (durationSec > MAX_CLIP_DURATION_SEC) {
    await deleteClipFile(getDataRoot(), userId, id, mime);
    await deleteDraftClip(userId, id);
    return jsonError(400, 'clip too long', { code: 'too_long' });
  }
  // Persist the true ffprobe duration on the row.
  await setClipDuration({ clipId: id, durationSec });

  // Opportunistic reap of abandoned drafts; never fail the upload over it.
  try {
    const stale = await reapStaleDraftClips(userId);
    for (const c of stale) {
      try { await deleteClipFile(getDataRoot(), userId, c.id, c.mime); }
      catch (e) { log.warn({ err: e, userId, clipId: c.id }, 'stale clip draft file delete failed'); }
    }
  } catch (e) { log.warn({ err: e, userId }, 'clip draft reap failed'); }

  return Response.json({ id });
}
```

- [ ] **Step 4: Implement `src/app/api/clips/[id]/route.ts`** (GET with Range + DELETE; mirrors photos `[id]` route, adds Range):

```ts
import { z } from 'zod';
import { auth } from '@/server/auth';
import { getDataRoot } from '@/server/kb/fs';
import { deleteClipFile, readClipFile } from '@/server/clips/fs';
import { deleteDraftClip, getOwnedClips } from '@/server/clips/store';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';
type Params = { params: Promise<{ id: string }> };

const BASE_HEADERS = {
  'Cache-Control': 'private, max-age=31536000, immutable',
  'X-Content-Type-Options': 'nosniff',
  'Accept-Ranges': 'bytes',
} as const;

// "bytes=start-end" (end optional). Returns null on absent/unparseable header.
function parseRange(header: string | null, size: number): { start: number; end: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  let start = m[1] ? Number(m[1]) : 0;
  let end = m[2] ? Number(m[2]) : size - 1;
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= size) return null;
  return { start, end };
}

export async function GET(req: Request, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return jsonError(404, 'Not found', { code: 'not_found' });

  const [clip] = await getOwnedClips(session.user.id, [id]);
  if (!clip) return jsonError(404, 'Not found', { code: 'not_found' });
  const data = await readClipFile(getDataRoot(), session.user.id, clip.id, clip.mime);
  if (!data) return jsonError(404, 'Not found', { code: 'not_found' });

  const range = parseRange(req.headers.get('Range'), data.byteLength);
  if (range) {
    const slice = data.subarray(range.start, range.end + 1);
    return new Response(new Uint8Array(slice), {
      status: 206,
      headers: {
        ...BASE_HEADERS, 'Content-Type': clip.mime,
        'Content-Length': String(slice.byteLength),
        'Content-Range': `bytes ${range.start}-${range.end}/${data.byteLength}`,
      },
    });
  }
  return new Response(new Uint8Array(data), {
    headers: { ...BASE_HEADERS, 'Content-Type': clip.mime, 'Content-Length': String(data.byteLength) },
  });
}

export async function DELETE(_req: Request, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return jsonError(404, 'Not found', { code: 'not_found' });

  const deleted = await deleteDraftClip(session.user.id, id);
  if (!deleted) return jsonError(404, 'Not found', { code: 'not_found' });
  await deleteClipFile(getDataRoot(), session.user.id, deleted.id, deleted.mime);
  return Response.json({ ok: true });
}
```

- [ ] **Step 5: Run tests + tsc, expect pass** — vitest PASS; tsc clean.

- [ ] **Step 6: Commit**

```bash
git add src/app/api/clips/route.ts "src/app/api/clips/[id]/route.ts" tests/app/api/clips-routes.test.ts
git commit -m "clip: add /api/clips routes (upload+ffprobe cap, range GET, draft DELETE)"
```

---

### Task 12: `api/chat/route.ts` — clipId, watch pass, marker, frames persist, safety-net re-prompt

**Files:**
- Modify: `src/app/api/chat/route.ts`
- Modify: `src/server/agent/sse.ts` (`toAgentRecentMessage`: rehydrate `metadata.clip` → `clip` ref)
- Test: `tests/app/api/chat-route-clips.test.ts`

**Interfaces:**
- Consumes: `getOwnedClips`/`markClipSent`/`clipHasAnalysis` (Task 4), `watchClip` (Task 6), `isTrainerOverBudget`/`TRAINER_BUDGET_MESSAGE` (budget.ts/loop.ts), `ClipRef`/`InlineFrameRef`/`ChatMessageMetadata` (Task 9).
- Produces: chat route accepts `clipId?: uuid`; verifies ownership; flips draft→sent; persists `metadata.clip`; runs the **pre-watch budget gate**; runs `watchClip`; passes `clip` to `runAgent`; persists `metadata.frames` from `final.frames`; runs the **v1 safety-net re-prompt** when an `analyzable` clip produced no `clip_analysis`.

- [ ] **Step 1: Add `clipId` to the body schema** (line 40-71): add `clipId: z.string().uuid().optional()`. Change the `.refine` (line 71) to also accept a clip alone: `b.message.trim().length > 0 || (b.photoIds?.length ?? 0) > 0 || !!b.clipId`. Add a server-side mutual-exclusivity refine (hardening §14): reject when BOTH `photoIds?.length` and `clipId` are present.

- [ ] **Step 2: Verify ownership + draft→sent + metadata.clip** (after the photo block, ~line 144). Mirror the photo ownership block:

```ts
const clipId = parsed.data.clipId;
let clipMeta: { id: string; mime: string; durationSec: number | null } | null = null;
let clipOverview: ClipOverview | null = null;
if (clipId) {
  const [clip] = await getOwnedClips(userId, [clipId]);
  if (!clip) return new Response('Bad request', { status: 400 });
  clipMeta = { id: clip.id, mime: clip.mime, durationSec: clip.durationSec };
  try { await markClipSent(userId, clipId); }
  catch (err) { log.error({ err, userId, clipId }, 'markClipSent failed'); }
}
```

Add `if (clipMeta) userMetadata.clip = clipMeta;` to the user metadata block (line 146-154).

- [ ] **Step 3: Pre-watch budget gate + watch pass** (after the photo describer block, ~line 223). The budget gate is NET-NEW in the route (currently only in `runAgent`).

First **hoist `recentContext` to a single computation** above BOTH the photo-describer block and the watch block (the describer currently computes its own identical slice — replace it with this shared const and reference it in the describer call too, so the two no longer diverge):

```ts
// Shared recent-chat context for both the photo describer and the clip watch (one compute).
const recentContext = recentAsc.map((m) => `${m.role}: ${m.content}`).join('\n').slice(-2000);
```

Then the watch block references that hoisted `recentContext`:

```ts
if (clipMeta) {
  if (await isTrainerOverBudget(userId)) {
    return streamAgentSse(userId, async (send) => {
      send({ type: 'final', text: TRAINER_BUDGET_MESSAGE, goalId: selectedGoalId ?? null });
      await db.insert(chatMessages).values({ userId, role: 'assistant', source: 'chat', content: TRAINER_BUDGET_MESSAGE, goalId: selectedGoalId ?? null });
    });
  }
  // Status event so the wait isn't dead air, then the synchronous watch (§7/§8).
  try {
    clipOverview = await watchClip({ userId, clipId: clipMeta.id, mime: clipMeta.mime, userMessage, recentContext });
  } catch (err) {
    log.error({ err, userId, clipId: clipMeta.id }, 'watchClip failed');
  }
}
```

> Emit a `tool_use`-style status `{ type: 'tool_use', toolUseId: 'clip-watch', name: 'watch_clip', input: {} }` at the start of the watch so the UI shows "oglądam nagranie…". Since the watch runs BEFORE `streamAgentSse`, restructure so the watch happens inside the `streamAgentSse` body (emit the status via `send`, then run the watch, then the agent loop). Move the budget check + watch into the streaming body.

- [ ] **Step 4: Pass `clip` to `runAgent`** (line 244-253): add `clip: clipMeta ? { id: clipMeta.id, mime: clipMeta.mime } : undefined`.

- [ ] **Step 5: Persist `metadata.frames`** — collect `finalFrames = event.frames` alongside `finalVideos` (line 241, 260-265); add `...(finalFrames ? { frames: finalFrames } : {})` to `finalMetadata` (line 297-302) and the live `send` (line 306-311).

- [ ] **Step 6: Safety-net re-prompt** (after the loop, before persisting the assistant message, ~line 274). The trainer (DeepSeek) is a weaker instruction-follower, so prompt-only isn't enough:

```ts
// v1 safety net: if the overview marked the clip analyzable yet NO clip_analysis row was
// written this turn, re-prompt the trainer ONCE to call analyze_clip. Skips a legitimately
// declined bad-angle clip (analyzable=false). One retry, then proceed with whatever resulted.
if (clipMeta && clipOverview?.analyzable && !errored && !(await clipHasAnalysis(clipMeta.id))) {
  const nudge = `[System: Nie przeanalizowałeś jeszcze nagrania (id ${clipMeta.id}). Wywołaj teraz analyze_clip z kontekstem (cel, staż, na co zwrócić uwagę), a potem odpowiedz, wplatając kluczowe klatki jako [etykieta](#frame:<photo_id>).]`;
  for await (const event of runAgent({
    userId, activeGoalId: selectedGoalId, userMessage: nudge, recentMessages: [...recentMessages, { role: 'user', content: finalText, createdAt: new Date() }],
    clip: { id: clipMeta.id, mime: clipMeta.mime }, invocationContext: 'chat',
  })) {
    if (event.type === 'final') {
      finalText = event.text; finalForm = event.form; finalVideos = event.videos; finalFrames = event.frames; finalGoalId = event.goalId;
    } else if (event.type !== 'message_delta') { send(event); }
  }
}
```

> Place this re-run INSIDE the `streamAgentSse` body, after the first loop's `for await` completes and before the CTA/metadata block. The retry's tool chips stream to the UI via `send(event)`.

- [ ] **Step 7: `toAgentRecentMessage` clip rehydration** (sse.ts:78-97) — read `md?.clip` and emit `clip: { id, mime }` alongside `photos`, so a historical clip message carries its ref into `recentMessages` (consumed by context.ts Task 10).

- [ ] **Step 8: Write the failing test** `tests/app/api/chat-route-clips.test.ts` (mirror `chat-route-photos.test.ts` mocks + add `@/server/clips/store`, `@/server/clips/watch`, `@/server/llm/budget`):

```ts
// key assertions:
// - 400 when a clipId is not owned
// - persists metadata.clip, marks clip sent, runs watchClip before runAgent
// - passes clip ref to runAgent
// - persists metadata.frames from the final.frames the loop emits
// - safety-net: analyzable overview + clipHasAnalysis=false → runAgent called TWICE
// - no safety-net retry when analyzable=false
```

Provide full test bodies mirroring chat-route-photos: stub `watchClip` to resolve `{ analyzable: true, ... }`, stub `clipHasAnalysis` false-then-true, stub `runAgent` to yield `{ type:'final', text:'ok', frames:[{id:'p1',caption:'c'}] }`, assert `runAgent` call count and the inserted assistant `metadata.frames`.

- [ ] **Step 9: Run tests + tsc, expect pass** — `pnpm exec vitest run tests/app/api/chat-route-clips.test.ts` PASS; ensure `chat-route-photos.test.ts` still passes; tsc clean.

- [ ] **Step 10: Commit**

```bash
git add src/app/api/chat/route.ts src/server/agent/sse.ts tests/app/api/chat-route-clips.test.ts
git commit -m "chat: ingest clip — watch pass, budget gate, metadata, frames, analyze_clip safety net"
```

---

### Task 13: Client wiring — `chatClient.ts` + `historyItems.ts` `frames?`

**Files:**
- Modify: `src/ui/chat/chatClient.ts` (`ServerEvent` final + `ChatItem` assistant: add `frames?`; user `ChatItem`: add `clip?`)
- Modify: `src/ui/chat/historyItems.ts` (`HistoryMetadata`: add `frames?`/`clip?`; rehydrate both unconditionally)
- Test: `tests/ui/chat/historyItems.test.ts` (add a frames + clip rehydration case) — or co-locate in an existing chatClient test.

**Interfaces:**
- Consumes: `InlineFrameRef` from `@/server/agent/types` (Task 9).
- Produces: `ServerEvent` `final` gains `frames?: InlineFrameRef[]`; assistant `ChatItem` gains `frames?: InlineFrameRef[]`; user `ChatItem` gains `clip?: { id: string; mime: string }`; `historyItems` rehydrates `md.frames` (assistant) + `md.clip` (user) unconditionally (frames have no answered/unanswered lifecycle, like videos).

- [ ] **Step 1: Write the failing test** in `tests/ui/chat/historyItems.test.ts`:

```ts
it('rehydrates assistant frames + user clip unconditionally', () => {
  const items = toHistoryItems([
    { role: 'user', content: 'oceń', metadata: { clip: { id: 'cl1', mime: 'video/mp4' } }, createdAt: new Date() },
    { role: 'assistant', content: '[dobra](#frame:p1)', metadata: { frames: [{ id: 'p1', caption: 'c' }] }, createdAt: new Date() },
  ] as never);
  expect(items[0]).toMatchObject({ kind: 'user', clip: { id: 'cl1', mime: 'video/mp4' } });
  expect(items[1]).toMatchObject({ kind: 'assistant', frames: [{ id: 'p1', caption: 'c' }] });
});
```

- [ ] **Step 2: Run, expect fail.**

- [ ] **Step 3: Implement.** In `chatClient.ts`: add `frames?: InlineFrameRef[]` to the assistant `ChatItem` (after `videos?` line ~31) and the `final` `ServerEvent` (after `videos?` line ~46); add `clip?: { id: string; mime: string }` to the user `ChatItem`. In the `case 'final'` reducer (line ~88-92), add `updated.frames = ev.frames;`. In `historyItems.ts`: add `frames?: InlineFrameRef[]` and `clip?: { id: string; mime: string }` to `HistoryMetadata`; rehydrate both unconditionally next to the `videos` rehydration (lines 54-55): `...(md?.frames ? { frames: md.frames } : {})` (assistant) and `...(md?.clip ? { clip: md.clip } : {})` (user).

- [ ] **Step 4: Run tests + tsc, expect pass.**

- [ ] **Step 5: Commit**

```bash
git add src/ui/chat/chatClient.ts src/ui/chat/historyItems.ts tests/ui/chat/historyItems.test.ts
git commit -m "ui: thread clip.frames through ServerEvent/ChatItem + rehydrate on reload"
```

---

### Task 14: UI render — `InlineFrameToggle`, `FrameFallbackList`, `Message.tsx` branches, pl.json

**Files:**
- Create: `src/ui/clips/InlineFrameToggle.tsx`
- Create: `src/ui/clips/FrameFallbackList.tsx`
- Modify: `src/ui/chat/Message.tsx` (add the `#frame:` `<a>` branch, the frames Map, the fallback list, the user-bubble clip `<video>`)
- Modify: `messages/pl.json` (`Chat` + a new `Clip` namespace)
- Test: `tests/ui/clips/InlineFrameToggle.test.tsx`

**Interfaces:**
- Consumes: `InlineFrameRef` (Task 9); `Message` props gain `frames?: InlineFrameRef[]` + `clip?: { id; mime }` (from `ChatItem`, Task 13).
- Produces:
  - `InlineFrameToggle({ id, label, caption })` — collapsed inline `🖼 <label>` button (no `<img>` mounted); expanded → `<img src="/api/photos/{id}">` + `caption`. Modeled on `ExerciseVideoToggle.tsx:14-82`.
  - `FrameFallbackList({ frames })` — collapsed `InlineFrameToggle`s under a "Klatki z nagrania" heading; returns null when empty. Modeled on `VideoFallbackList.tsx:10-28`.

**`Message.tsx` `<a>` branch** (mirror the `#video:` branch at lines 107-130). The existing renderer matches `^#video:(.+)$`; add a second branch matching `^#frame:(.+)$` BEFORE the video one or as an `else if`. The label is `children`. Frames Map: `const frameById = new Map((frames ?? []).map((f) => [f.id, f] as const));` Unknown id → plain text (`<>{children}</>`), never a broken image. Inlined-frame ids feed a `FrameFallbackList` of the rest (mirror `inlinedSlugs`/`fallbackVideos` at lines 99-106, with a `#frame:` regex `/\[[^[\]]+\]\(#frame:([0-9a-f-]+)\)/g`).

```tsx
const fm = typeof href === 'string' ? /^#frame:(.+)$/.exec(href) : null;
if (fm) {
  const f = frameById.get(fm[1]!);
  if (f) return <InlineFrameToggle id={f.id} label={children} caption={f.caption} />;
  return <>{children}</>;
}
```

**User-bubble clip** (mirror the `PhotoGrid` render at line 175): `{isUser && clip && <ClipBubble clipId={clip.id} mime={clip.mime} />}` where `ClipBubble` renders `<video controls preload="metadata" src={\`/api/clips/${clipId}\`} />` (capped height) with an `onError` → "nagranie niedostępne" placeholder. Keep `ClipBubble` a small inline component in `Message.tsx` or a sibling file under `src/ui/clips/`.

- [ ] **Step 1: Write the failing component test** `tests/ui/clips/InlineFrameToggle.test.tsx`:

```tsx
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { InlineFrameToggle } from '@/ui/clips/InlineFrameToggle';
import messages from '@/../messages/pl.json';

function wrap(ui: React.ReactNode) {
  return render(<NextIntlClientProvider locale="pl" messages={messages}>{ui}</NextIntlClientProvider>);
}

describe('InlineFrameToggle', () => {
  it('collapsed: no <img> in the DOM; click expands to /api/photos/{id}; click collapses', () => {
    wrap(<InlineFrameToggle id="p1" label="dobra pozycja" caption="Stabilny tripod." />);
    expect(document.querySelector('img')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    const img = document.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('/api/photos/p1');
    expect(screen.getByText('Stabilny tripod.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button'));
    expect(document.querySelector('img')).toBeNull();
  });
});
```

- [ ] **Step 2: Run, expect fail.**

- [ ] **Step 3: Implement `InlineFrameToggle.tsx`** (modeled on `ExerciseVideoToggle.tsx`, `<img>` mounts only while open):

```tsx
'use client';
import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

export function InlineFrameToggle({ id, label, caption }: { id: string; label: ReactNode; caption?: string }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const t = useTranslations('Clip');
  return (
    <span className="inline-block align-baseline">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 rounded text-left underline decoration-dotted"
      >
        <span aria-hidden>🖼</span>
        <span>{label}</span>
      </button>
      {open && (
        <span id={panelId} className="mt-1 block">
          <img src={`/api/photos/${id}`} alt={t('frameAlt')} className="max-h-80 w-auto rounded" />
          {caption ? <span className="mt-0.5 block text-xs text-neutral-500">{caption}</span> : null}
        </span>
      )}
    </span>
  );
}
```

- [ ] **Step 4: Implement `FrameFallbackList.tsx`** (modeled on `VideoFallbackList.tsx`):

```tsx
'use client';
import { useTranslations } from 'next-intl';
import type { InlineFrameRef } from '@/server/agent/types';
import { InlineFrameToggle } from './InlineFrameToggle';

export function FrameFallbackList({ frames }: { frames: InlineFrameRef[] }) {
  const t = useTranslations('Clip');
  if (frames.length === 0) return null;
  return (
    <div className="flex w-full flex-col gap-1.5">
      <p className="text-[10px] uppercase tracking-wider text-neutral-500">{t('framesHeading')}</p>
      {frames.map((f) => (
        <InlineFrameToggle key={f.id} id={f.id} label={f.caption || t('frameLabelFallback')} caption={f.caption} />
      ))}
    </div>
  );
}
```

- [ ] **Step 5: Wire `Message.tsx`** — add `frames`/`clip` to props + destructuring (lines 60-84); build `frameById`; add the `#frame:` branch to `renderAnchor`; compute `fallbackFrames` (frames not inlined) and render `{!isUser && fallbackFrames.length > 0 && <FrameFallbackList frames={fallbackFrames} />}` next to the `VideoFallbackList` (line 204-206); render the user clip bubble. Import `InlineFrameToggle`, `FrameFallbackList`, and `ClipBubble`.

- [ ] **Step 6: Add pl.json strings** — `Clip` namespace:

```json
"Clip": {
  "frameAlt": "Klatka z nagrania",
  "framesHeading": "Klatki z nagrania",
  "frameLabelFallback": "Klatka",
  "clipUnavailable": "Nagranie niedostępne"
}
```

And `Chat` namespace additions for the composer (Task 15): `"attachClip": "Dodaj nagranie"`, `"clipTooLong": "Maksymalnie 90 sekund", "clipTooLarge": "Maksymalnie 100 MB", "clipUploading": "Przesyłam nagranie...", "clipRemove": "Usuń nagranie", "clipAndPhotoExclusive": "Nie można wysłać zdjęcia i nagrania w jednej wiadomości"`.

- [ ] **Step 7: Run tests + tsc, expect pass.**

- [ ] **Step 8: Commit**

```bash
git add src/ui/clips/ src/ui/chat/Message.tsx messages/pl.json tests/ui/clips/InlineFrameToggle.test.tsx
git commit -m "ui: render clip bubble + inline #frame toggle + frame fallback list"
```

---

### Task 15: Composer — `useClipAttachment` hook + `ChatComposer` clip path

**Files:**
- Create: `src/ui/chat/useClipAttachment.ts`
- Modify: `src/ui/chat/ChatComposer.tsx` (clip picker path; mutual exclusion with photos)
- Modify: the picker menu component (`PhotoSourceMenu.tsx` or equivalent — add an `accept="video/*"` input)
- Test: `tests/ui/chat/useClipAttachment.test.ts`

**Interfaces:**
- Consumes: `POST /api/clips`, `DELETE /api/clips/[id]` (Task 11); the `Chat` strings (Task 14).
- Produces:
  - `useClipAttachment(onError)` → `{ clip: { localId; previewUrl; status: 'uploading'|'ready'|'error'; clipId?; durationSec } | null, addFile(file), remove(), clear(), uploading: boolean, readyClipId: string | null }`
  - `ChatComposer`: send enables when `text non-empty OR clip ready`; disabled while uploading/streaming; one clip per message; a clip and photos are mutually exclusive (selecting a clip clears photo attachments and vice versa).

The hook mirrors `usePhotoAttachments.ts` but for ONE clip: on pick, read duration via a throwaway `<video>` `loadedmetadata` and reject `> MAX_CLIP_DURATION_SEC` or `> MAX_CLIP_BYTES` with a Polish toast BEFORE uploading raw bytes (no canvas processing). Upload via `FormData` `file` + advisory `duration`/`width`/`height`. `accept="video/*"` (mobile offers the camera).

- [ ] **Step 1: Write the failing hook test** `tests/ui/chat/useClipAttachment.test.ts` (renderHook; mock `fetch` + a stub `<video>` duration):

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useClipAttachment } from '@/ui/chat/useClipAttachment';

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'cl1' }) }));
  // Stub duration probing so addFile resolves deterministically.
  vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(12);
});

function fakeClip(bytes = 1000) {
  return new File([new Uint8Array(bytes)], 'clip.mp4', { type: 'video/mp4' });
}

describe('useClipAttachment', () => {
  it('rejects an over-long clip before upload', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(120);
    const onError = vi.fn();
    const { result } = renderHook(() => useClipAttachment(onError));
    await act(async () => { await result.current.addFile(fakeClip()); });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'clipTooLong' }));
    expect(result.current.clip).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uploads a valid clip and exposes readyClipId', async () => {
    const { result } = renderHook(() => useClipAttachment(vi.fn()));
    await act(async () => { await result.current.addFile(fakeClip()); });
    await waitFor(() => expect(result.current.readyClipId).toBe('cl1'));
    expect(result.current.uploading).toBe(false);
  });
});
```

- [ ] **Step 2: Run, expect fail.**

- [ ] **Step 3: Implement `useClipAttachment.ts`** — single-attachment state machine mirroring `usePhotoAttachments` (one slot, not an array). Duration via a throwaway `<video>` + `URL.createObjectURL`; pre-upload size/duration checks against `MAX_CLIP_BYTES`/`MAX_CLIP_DURATION_SEC` (import from `@/server/clips/validate` — pure constants, safe in client); upload to `POST /api/clips`; `remove()` calls `DELETE /api/clips/{id}` for a ready/uploading clip and revokes the preview URL.

- [ ] **Step 4: Wire `ChatComposer`** — add `const clipAtt = useClipAttachment(setError);`; the picker gains a "nagranie" option (the `accept="video/*"` input); `canSend = !busy && !att.uploading && !clipAtt.uploading && (draft.trim().length > 0 || att.readyPhotoIds.length > 0 || clipAtt.readyClipId !== null)`. Mutual exclusion: picking a clip calls `att.clear()`; picking photos calls `clipAtt.clear()`. On send, include `clipId: clipAtt.readyClipId ?? undefined` in the POST body; clear `clipAtt` after send.

- [ ] **Step 5: Run tests + tsc, expect pass.**

- [ ] **Step 6: Commit**

```bash
git add src/ui/chat/useClipAttachment.ts src/ui/chat/ChatComposer.tsx src/ui/chat/PhotoSourceMenu.tsx tests/ui/chat/useClipAttachment.test.ts
git commit -m "ui: composer clip attachment (accept video/*, pre-upload caps, photo-exclusive)"
```

---

### Task 16: Mocks — `gemini-mock.ts` watch+analyze; `providers/mock.ts` trainer `analyze_clip`+`#frame`

**Files:**
- Modify: `src/server/llm/gemini-mock.ts` (add watch-overview + analyze JSON branches)
- Modify: `src/server/llm/providers/mock.ts` (add trainer `analyze_clip` + `#frame` branch)
- Test: `tests/server/llm/clip-mock.test.ts`

**Interfaces:**
- Consumes: the `WATCH_TASK`/`ANALYZE_TASK` sentinels (Tasks 6/7), the overview marker `[Nagranie od użytkownika` (Task 10).
- Produces: `gemini-mock` returns canned overview JSON for the watch sentinel and the full `{exercise,reps,confidence,analysis,highlights}` JSON for the analyze sentinel; `providers/mock` (trainer) emits an `analyze_clip` tool call when the clip marker is present, then a `send_user_message` whose `text` carries `[etykieta](#frame:<photo_id>)`.

**`gemini-mock.ts`** — both vision passes route through `generateAgentStream` → `gemini-mock` (NOT `providers/mock`). Add BEFORE the `'zadanie: opis zdjęcia'` photo branch (line 50) so the clip sentinels take precedence:

```ts
// Clip watch (pass 1): the watch prompt carries WATCH_TASK = 'ZADANIE: OBEJRZENIE NAGRANIA'.
if (turnLower.includes('zadanie: obejrzenie nagrania')) {
  const ov = { exercise: '[MOCK] pompki w staniu', analyzable: true, segment: { start: 0, end: 8 }, angle: 'side', angle_note: '[MOCK] profil', motion: 'dynamic', reps_estimate: 5, observations: ['[MOCK] łokcie', '[MOCK] biodra'] };
  return [{ candidates: [{ content: { parts: [{ text: JSON.stringify(ov) }] } }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 20 } }];
}

// Clip analyze (pass 2): ANALYZE_TASK = 'ZADANIE: ANALIZA TECHNIKI NAGRANIA'.
if (turnLower.includes('zadanie: analiza techniki nagrania')) {
  const res = { exercise: '[MOCK] pompki w staniu', reps: 5, confidence: 0.8, analysis: '[MOCK] Dobry zakres ruchu, łokcie uciekają na bok.', highlights: [
    { t: 1, label: '[MOCK] dobra pozycja', kind: 'good', description: '[MOCK] Stabilny tripod.' },
    { t: 4, label: '[MOCK] łokcie na bok', kind: 'fault', description: '[MOCK] Łokcie odchylają się.' },
  ] };
  return [{ candidates: [{ content: { parts: [{ text: JSON.stringify(res) }] } }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 60 } }];
}
```

Note: gemini-mock's usageMetadata has no `thoughtsTokenCount` — that's fine (watch/analyze treat it as 0).

**`providers/mock.ts`** (trainer) — add a branch in `pickPlan` (after the photo recall branch at line 131, before echo at line 134). When the clip overview marker is present and there's no tool result yet, emit `analyze_clip`; on the tool-result turn, `send` a reply with a `#frame` link to the returned photo_id. The frame photo_id is created at runtime, so the mock reads it off the `analyze_clip` tool result on the second pass (the helper in the e2e-wiring note below threads the real id through `pickPlan`). First, the marker turn emits the tool call:

```ts
// Clip analysis: when the clip overview marker is present, drive analyze_clip then a
// #frame reply. Guard like the close_day branches so this never fires on the close prompt.
if (lower.includes('[nagranie od użytkownika') && !lower.includes('zamykasz dzień') && !toolResultPresent) {
  const clipId = /\[nagranie od użytkownika — id ([0-9a-f-]+)/i.exec(lastText)?.[1] ?? '00000000-0000-4000-8000-000000000001';
  return tools([{ id: 'fc_mock_analyze_clip', name: 'analyze_clip', args: { clip_id: clipId, focus: '[MOCK] cel: OAC, na co zwrócić uwagę: łokcie' } }]);
}
```

For the reply after the tool runs, the generic `toolResultPresent` terminal returns a plain `send`. Override that terminal for the clip case so it embeds a `#frame:` link pointing at the real runtime photo id (read off the tool result — see the helper below). For the UNIT mock test we only assert the `analyze_clip` call is emitted on the marker turn; the e2e (Task 19) drives the inline-frame render by expanding the actual reply.

> **e2e wiring note:** `FRAME_ID` is a placeholder the mock can't resolve to the real runtime photo id. For the e2e (Task 19) to expand a real frame, the trainer reply must reference the actual id. Resolve this by having `analyze_clip`'s tool RESULT flow back: the neutral mock CAN read tool results because the `analyze_clip` tool result is appended as a `role:'tool'` message (`{ role:'tool', toolCallId, name, result }` — see `provider.ts:34` / `loop.ts:297`), and `result.highlights[0].photo_id` is the real runtime id. This is the one mock branch that must read a tool result.

Concrete plumbing — add a `firstClipFramePhotoId(messages)` helper that scans the messages back-to-front for the most recent `analyze_clip` tool result and pulls the first highlight's `photo_id`, then thread it through `pickPlan` and substitute it for `FRAME_ID`:

```ts
// Find the most recent analyze_clip tool result and return its first highlight photo_id.
// Returns null when there's no clip analysis in scope (the substitution then no-ops).
function firstClipFramePhotoId(messages: LlmMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'tool' && m.name === 'analyze_clip') {
      const r = m.result as { highlights?: { photo_id?: string | null }[] } | undefined;
      return r?.highlights?.find((h) => h.photo_id)?.photo_id ?? null;
    }
  }
  return null;
}
```

`streamTurn` passes it into `pickPlan` (add a 4th arg `clipFramePhotoId: string | null`):

```ts
const plan = pickPlan(
  lastUserText(req.messages),
  hasToolResult(req.messages),
  allUserText(req.messages),
  firstClipFramePhotoId(req.messages),
);
```

In the `toolResultPresent` terminal's clip branch, substitute the real id (fall back to `FRAME_ID` only when none is in scope, so the unit test that doesn't drive a tool result still has a stable string):

```ts
if (toolResultPresent) {
  if (fullUserText.toLowerCase().includes('[nagranie od użytkownika')) {
    const fid = clipFramePhotoId ?? 'FRAME_ID';
    return send(`[MOCK] Przeanalizowałem nagranie. Zobacz kluczową klatkę: [łokcie na bok](#frame:${fid}). Popraw ścieżkę łokci.`);
  }
  return send('[MOCK] Narzędzie wykonane. To jest finalna odpowiedź.');
}
```

- [ ] **Step 1: Write the failing mock test** `tests/server/llm/clip-mock.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { mockStream } from '@/server/llm/gemini-mock';

async function collect(p: AsyncIterable<{ candidates?: { content?: { parts?: { text?: string }[] } }[] }>) {
  let t = ''; for await (const c of p) for (const part of c.candidates?.[0]?.content?.parts ?? []) t += part.text ?? ''; return t;
}

describe('gemini-mock clip branches', () => {
  it('returns overview JSON for the watch sentinel', async () => {
    const s = await mockStream({ contents: [{ role: 'user', parts: [{ text: 'ZADANIE: OBEJRZENIE NAGRANIA ...' }] }] } as never);
    const json = JSON.parse(await collect(s as never));
    expect(json).toMatchObject({ analyzable: true, motion: 'dynamic' });
  });
  it('returns analysis JSON for the analyze sentinel', async () => {
    const s = await mockStream({ contents: [{ role: 'user', parts: [{ text: 'ZADANIE: ANALIZA TECHNIKI NAGRANIA ...' }] }] } as never);
    const json = JSON.parse(await collect(s as never));
    expect(json.highlights).toHaveLength(2);
    expect(json.highlights[0]).toHaveProperty('kind');
  });
});
```

Plus a `providers/mock` test asserting that a turn whose last user text contains the `[Nagranie od użytkownika — id <uuid>` marker yields an `analyze_clip` tool call (use `mockProvider(...).streamTurn(...)` and collect the terminal `turn` event's `assistant.toolCalls`).

- [ ] **Step 2: Run, expect fail.**

- [ ] **Step 3: Implement both mock edits** (above), including the `lastToolResult` plumbing for the real `#frame` id.

- [ ] **Step 4: Run the full unit suite + tsc** — `pnpm test` (all mocked); confirm no existing mock test regressed (the guard `!lower.includes('zamykasz dzień')` keeps the close_day path intact). tsc clean.

- [ ] **Step 5: Commit**

```bash
git add src/server/llm/gemini-mock.ts src/server/llm/providers/mock.ts tests/server/llm/clip-mock.test.ts
git commit -m "test: add clip watch/analyze mock branches + trainer analyze_clip+#frame branch"
```

---

### Task 17: System prompt — clip section in `prompts/system.en.md`

**Files:**
- Modify: `src/server/agent/prompts/system.en.md`
- Test: `tests/server/agent/prompts/clip-prompt.test.ts` (a lightweight content assertion so the prompt section can't silently vanish)

**Interfaces:**
- Consumes: nothing at runtime; the loader caches the file (`context.ts:234-239`).
- Produces: a clip subsection telling the trainer to (a) read the overview already in context, (b) call `analyze_clip` if the angle is adequate (enriching `focus` with goal/training-age/concern + the overview's observations), else ask for a re-film; (c) weave key highlights as `[etykieta](#frame:<photo_id>)` using the exact tool-returned ids (never invent); (d) consult `[CLIPS_INDEX]` first and not re-ask; (e) for an uncovered detail, call `analyze_clip` again with a narrower `focus`.

Add a new top-level `# Nagrania (clips)` section after the `# Photos` section (after line 250), parallel in style to Photos. English instructions, Polish examples (per the localization split).

- [ ] **Step 1: Write the failing test** `tests/server/agent/prompts/clip-prompt.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

describe('system prompt clip section', () => {
  it('documents analyze_clip, #frame links, [CLIPS_INDEX], and the re-film fallback', async () => {
    const md = await readFile(path.join(process.cwd(), 'src/server/agent/prompts/system.en.md'), 'utf8');
    expect(md).toMatch(/analyze_clip/);
    expect(md).toMatch(/#frame:/);
    expect(md).toMatch(/\[CLIPS_INDEX\]/);
    expect(md.toLowerCase()).toMatch(/re-film|ponown|inne ujęcie/); // ask for a re-film on a bad angle
  });
});
```

- [ ] **Step 2: Run, expect fail.**

- [ ] **Step 3: Add the section** to `system.en.md`:

```markdown
# Nagrania (clips)

The user can attach ONE short exercise clip to a chat message. You do NOT see video. The moment a clip arrives it is auto-watched and you receive a Polish overview marker in context: `[Nagranie od użytkownika — id <uuid> — ~<N>s, ujęcie: <angle> (<note>); ćwiczenie: <...>; ruch: <...>; segment <a>–<b>s; warto przyjrzeć się: <...>. Aby uzyskać szczegółową analizę z klatkami wywołaj analyze_clip ...]`. The preamble's `[CLIPS_INDEX]` lists past clips and resurfaces their analyses (`· analiza <date>: ...`).

- **If the angle is adequate, call `analyze_clip({ clip_id, focus })`** — use the `id` from the marker. Enrich `focus` with the goal, training age, the user's concern, AND the overview's observations (e.g. "cel: OAC, staż 6 mies., wrażliwy lewy łokieć; sprawdź ścieżkę łokci i kąt bioder"). `segment`/`fps` default from the overview; override only when you have a reason. It returns a Polish critique + timestamped highlight frames, each with a `photo_id`.
- **Weave the key highlights into your reply** as markdown links `[etykieta](#frame:<photo_id>)` using the EXACT `photo_id`s the tool returned — never invent an id. The app renders each as a collapsed thumbnail that expands in place. A frame you don't link still shows below your message automatically, so prefer linking it in context.
- **If the angle can't show what's needed** (front view for a spinal-flexion question, the exercise not actually performed), do NOT analyze — ask the user for a re-film (np. nagranie z boku) and say what to capture and why.
- **You read text, not video.** Prior analyses appear in `[CLIPS_INDEX]` — consult them and do NOT re-ask what's already answered. For a detail the first critique didn't cover, call `analyze_clip` again with a NARROWER `focus` (it returns a fresh analysis and may surface one targeted frame). Vision is not free, so only re-call when you genuinely need fresh eyes.
- Record durable observations (recurring faults, mobility limits) in the workbook/profile as usual. If the marker reads "(nie udało się obejrzeć nagrania)", say the clip couldn't be processed — never guess its contents.
```

- [ ] **Step 4: Run tests, expect pass** — `pnpm exec vitest run tests/server/agent/prompts/clip-prompt.test.ts` PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/agent/prompts/system.en.md tests/server/agent/prompts/clip-prompt.test.ts
git commit -m "agent: document clip analysis (analyze_clip, #frame, [CLIPS_INDEX], re-film) in system prompt"
```

---

### Task 18: Infra + lifecycle — ffmpeg in Dockerfiles; account deletion Gemini-file cleanup; single-clip delete frame cleanup

**Files:**
- Modify: `Dockerfile` (runner stage, line 20-27: add `RUN apk add --no-cache ffmpeg`)
- Modify: `Dockerfile.dev` (line 6: add `ffmpeg` to the `apk add`)
- Modify: `src/server/account/delete.ts` (best-effort delete live Gemini files before the row delete; the disk `rm` already covers the clips dir)
- Create: `src/server/clips/cleanup.ts` (`deleteClipAndFrames` helper for single-clip deletion — frame `photos` cleanup)
- Test: `tests/server/account/delete-clips.test.ts`, `tests/server/clips/cleanup.test.ts`

**Interfaces:**
- Consumes: `listClipGeminiHandles(userId)` (new store helper returning `{ geminiFileName, geminiFileExpiresAt }[]` for the user's clips), `deleteGeminiFile` (Task 5).
- Produces: `deleteClipAndFrames(userId, clipId)` — deletes the clip's `source_clip_id` frame `photos` (rows + files) then the clip (row + file + live Gemini file). The account-deletion flow gains a pre-delete sweep of live Gemini files.

**Dockerfile (prod):** the runner stage (line 20) has NO `apk add` yet — add one. ffprobe ships with ffmpeg.

```dockerfile
FROM node:22-alpine AS runner
WORKDIR /app
# ffmpeg/ffprobe: clip duration probe (upload) + highlight frame extraction (analyze_clip).
RUN apk add --no-cache ffmpeg
```

**Dockerfile.dev:** change line 6 to `RUN apk add --no-cache libc6-compat ffmpeg`.

- [ ] **Step 1: Add `ffmpeg` to both Dockerfiles** (no test — verified by build sanity in Task 19's e2e prerequisite / CI-less manual `docker build`). Note in the commit that host ffmpeg is required for `pnpm test:e2e`.

- [ ] **Step 2: Add `listClipGeminiHandles` to `clips/store.ts`**:

```ts
export async function listClipGeminiHandles(userId: string): Promise<{ geminiFileName: string }[]> {
  const rows = await db.select({ geminiFileName: clips.geminiFileName }).from(clips).where(eq(clips.userId, userId));
  return rows.filter((r): r is { geminiFileName: string } => !!r.geminiFileName);
}
```

- [ ] **Step 3: Write the failing account-deletion test** `tests/server/account/delete-clips.test.ts` (mirror `delete.test.ts` mock layout; assert live Gemini files are deleted before the DB row delete):

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
const deleteGeminiFile = vi.fn().mockResolvedValue(undefined);
vi.mock('@/server/clips/files-api', () => ({ deleteGeminiFile: (...a: unknown[]) => deleteGeminiFile(...a) }));
const listHandles = vi.fn().mockResolvedValue([{ geminiFileName: 'files/abc' }]);
vi.mock('@/server/clips/store', () => ({ listClipGeminiHandles: (...a: unknown[]) => listHandles(...a) }));
vi.mock('@/server/db/client', () => ({ db: { delete: () => ({ where: () => Promise.resolve() }) } }));
vi.mock('node:fs/promises', () => { const rm = vi.fn().mockResolvedValue(undefined); return { rm, default: { rm } }; });
vi.mock('@/server/kb/fs', () => ({ getDataRoot: () => '/data' }));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { deleteUserAccount } from '@/server/account/delete';
beforeEach(() => { deleteGeminiFile.mockClear(); listHandles.mockClear(); });

describe('deleteUserAccount clip cleanup', () => {
  it('best-effort deletes live Gemini files', async () => {
    await deleteUserAccount('u1');
    expect(listHandles).toHaveBeenCalledWith('u1');
    expect(deleteGeminiFile).toHaveBeenCalledWith('files/abc');
  });
});
```

- [ ] **Step 4: Extend `deleteUserAccount`** (delete.ts) — before `db.delete(users)`, sweep live Gemini files (best-effort, never blocks):

```ts
// Best-effort: delete any still-live cached Gemini files before the row delete cascades
// the clips rows away (after which we lose the handles). A failure here is harmless — the
// files auto-expire ~48h regardless.
try {
  const { listClipGeminiHandles } = await import('@/server/clips/store');
  const { deleteGeminiFile } = await import('@/server/clips/files-api');
  for (const h of await listClipGeminiHandles(userId)) await deleteGeminiFile(h.geminiFileName);
} catch (err) {
  log.warn({ userId, err }, 'account.delete: gemini file cleanup failed');
}
```

(The existing `rm(.../users/{userId})` already removes `clips/` on disk — confirm the comment at delete.ts:11-13 mentions clips; update it to include clips.)

- [ ] **Step 5: Implement + test `src/server/clips/cleanup.ts`** `deleteClipAndFrames(userId, clipId)`:

```ts
import { and, eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { clips, photos } from '@/server/db/schema';
import { getDataRoot } from '@/server/kb/fs';
import { deleteClipFile } from '@/server/clips/fs';
import { deletePhotoFile } from '@/server/photos/fs';
import { deleteGeminiFile } from '@/server/clips/files-api';
import { log } from '@/server/log';

// Delete a clip the user owns + its extracted highlight frames (source_clip_id photos:
// rows + files) + its live Gemini file. Best-effort on files; the rows are the source of
// truth. Frames are NOT cascaded (source_clip_id is not FK'd), so remove them explicitly.
export async function deleteClipAndFrames(userId: string, clipId: string): Promise<void> {
  const [clip] = await db.select().from(clips).where(and(eq(clips.id, clipId), eq(clips.userId, userId)));
  if (!clip) return;
  const frames = await db.select().from(photos).where(and(eq(photos.userId, userId), eq(photos.sourceClipId, clipId)));
  for (const f of frames) {
    try { await deletePhotoFile(getDataRoot(), userId, f.id, f.mime); } catch (e) { log.warn({ e, photoId: f.id }, 'frame file delete failed'); }
  }
  await db.delete(photos).where(and(eq(photos.userId, userId), eq(photos.sourceClipId, clipId)));
  if (clip.geminiFileName) await deleteGeminiFile(clip.geminiFileName);
  await db.delete(clips).where(and(eq(clips.id, clipId), eq(clips.userId, userId)));
  try { await deleteClipFile(getDataRoot(), userId, clip.id, clip.mime); } catch (e) { log.warn({ e, clipId }, 'clip file delete failed'); }
}
```

`tests/server/clips/cleanup.test.ts`: mock db/fs/files-api at the boundary; assert frame photos are deleted (rows + files), the Gemini file is deleted, and the clip row+file are removed. (No UI calls this in v1 — it's the helper the spec §10 requires; a future "delete clip" UI wires to it.)

- [ ] **Step 6: Run tests + tsc, expect pass** — `pnpm test` green; tsc clean.

- [ ] **Step 7: Commit**

```bash
git add Dockerfile Dockerfile.dev src/server/account/delete.ts src/server/clips/cleanup.ts src/server/clips/store.ts tests/server/account/delete-clips.test.ts tests/server/clips/cleanup.test.ts
git commit -m "infra: install ffmpeg; clean live Gemini files on account/clip deletion"
```

---

### Task 19: e2e — upload → bubble → watch → analyze_clip → inline #frame + fallback → survive reload

**Files:**
- Create: `e2e/clips.spec.ts`
- Create: `tests/fixtures/sample-clip.mp4` (a tiny real mp4, < ~1s, so host ffmpeg/ffprobe succeed)
- Modify (if needed): the composer file-input selector for clips (`accept="video/*"`)

**Interfaces:**
- Consumes: `devLogin`, `chatSendButton` from `e2e/helpers.ts`; `LLM_MOCK=true` (the watch/analyze gemini-mock branches + trainer `analyze_clip`+`#frame` branch from Task 16); host `ffmpeg`/`ffprobe`.
- Produces: an end-to-end check of the full clip turn.

The fixture must be a genuinely-decodable mp4 (the route's ffprobe cap + the analyze frame-extraction both shell real ffmpeg under e2e's host-run app). Generate it once with `ffmpeg -f lavfi -i testsrc=duration=1:size=320x240:rate=10 -pix_fmt yuv420p tests/fixtures/sample-clip.mp4` and commit it.

- [ ] **Step 1: Generate the fixture clip**

```bash
ffmpeg -y -f lavfi -i testsrc=duration=1:size=320x240:rate=10 -pix_fmt yuv420p tests/fixtures/sample-clip.mp4
```

- [ ] **Step 2: Write the e2e spec** `e2e/clips.spec.ts`:

```ts
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { devLogin, chatSendButton } from './helpers';

const CLIP = readFileSync(path.join(process.cwd(), 'tests/fixtures/sample-clip.mp4'));

test.describe('clip analysis', () => {
  test('upload → video bubble → watch → analyze_clip → inline #frame + fallback, survive reload', async ({ page }) => {
    await devLogin(page, 'clip');
    // The composer's clip input accepts video/*; pick it (NOT the photo [multiple] input).
    await page.locator('input[type="file"][accept="video/*"]').setInputFiles({
      name: 'sample-clip.mp4', mimeType: 'video/mp4', buffer: CLIP,
    });
    // Upload finishes (ffprobe-capped server-side) → send enables.
    await expect(chatSendButton(page)).toBeEnabled({ timeout: 20_000 });
    await chatSendButton(page).click();

    // User bubble renders a <video> for the clip.
    await expect(page.locator('video')).toBeVisible({ timeout: 15_000 });
    // Trainer reply embeds an inline #frame toggle (collapsed button, no <img> yet).
    const frameBtn = page.getByRole('button', { name: /łokcie na bok|klatk/i });
    await expect(frameBtn).toBeVisible({ timeout: 30_000 });
    expect(await page.locator('img[src^="/api/photos/"]').count()).toBe(0);
    // Expand in place → the frame <img> mounts.
    await frameBtn.first().click();
    await expect(page.locator('img[src^="/api/photos/"]').first()).toBeVisible();
    // An unlinked frame appears in the "Klatki z nagrania" fallback group.
    await expect(page.getByText(/Klatki z nagrania/i)).toBeVisible();

    // Survive a reload (rehydrated from metadata.frames + metadata.clip).
    await page.reload();
    await expect(page.locator('video')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: /łokcie na bok|klatk/i }).first()).toBeVisible();
  });
});
```

> If driving the agent through `next dev` proves flaky on the watch timing (documented gemini-mock/`next dev` staleness in CLAUDE.md), rerun once before investigating, or seed via a dev route. The frame extraction uses the real fixture clip + host ffmpeg (already installed for the route's ffprobe).

- [ ] **Step 3: Run the e2e**

Run: `pnpm test:e2e e2e/clips.spec.ts`
Expected: PASS (the self-contained Testcontainers Postgres + host app with `LLM_MOCK=true`). If the first run flakes on cold-compile timing, rerun once.

- [ ] **Step 4: Run the full gate**

Run: `pnpm test` (unit, all mocked) → green. `pnpm exec tsc --noEmit` → clean. `pnpm lint` → clean. `pnpm test:e2e` → green.

- [ ] **Step 5: Commit**

```bash
git add e2e/clips.spec.ts tests/fixtures/sample-clip.mp4
git commit -m "test: e2e clip upload → watch → analyze_clip → inline frame + fallback + reload"
```

---

## Self-Review

**Spec coverage** (each spec section → task):
- §2 Naming → Global Constraints + every task uses `clip`/"nagranie".
- §3 Decisions (two synchronous passes, one turn, durable disk + Files API transport) → Tasks 5, 6, 7, 12.
- §4 Data model (exact columns) → Task 1; fs/store → Tasks 3, 4.
- §5 Routes (POST ffprobe cap, GET Range, DELETE; chat `clipId`) → Tasks 11, 12.
- §6 Composer + rendering (clip bubble, `#frame` toggle, fallback) → Tasks 14, 15.
- §7 Turn flow (watch → marker → analyze_clip → reply; safety-net re-prompt) → Tasks 10, 12.
- §8 Two vision passes (exact output schemas, windowing, frame cut, cost incl. thoughts) → Tasks 6, 7.
- §9 Agent integration ([CLIPS_INDEX], markers, `collectClipFrames`, `#frame` channel, system prompt) → Tasks 9, 10, 17.
- §10 Cost/privacy/infra (cost sources, account-deletion + clip-delete cleanup, ffmpeg) → Tasks 6, 18.
- §11 Mock & testing → Tasks 16, 19 + unit tests throughout.
- §12 Error handling (watch failure degrade, analyze ok:false, missing file, over-budget) → Tasks 6, 7, 11, 12, 14.
- §14 Gotchas (LlmSource union, string offsets + numeric fps, net-new budget gate, dedup-by-id, automatic audit, mock routing, DeepSeek trainer) → Tasks 6, 7, 8, 9, 12, 16.

**Gaps I closed / decisions resolved:**
1. **Files-API uri caching.** The spec's column sketch lists only `gemini_file_name`, but `fileData` needs the `fileUri`. The plan adds a `geminiFileUri` (`gemini_file_uri`) column (Task 1) and caches name + uri + expiry together (`cacheClipGeminiHandle`, Task 4) on the watch pass (Task 6), so `analyze_clip` (Task 8) passes the cached uri straight through with NO re-upload — true one-upload reuse, the spec's §4/§10 intent. A stale-handle Files-API error during reuse triggers ONE re-upload + retry (spec §14).
2. **Clip duration write ordering.** The file must be written before ffprobe and the row before the file, so the route writes a `null` duration then updates it via a new `setClipDuration` store helper after the cap check (Task 11/4).
3. **Frame `photos` dimensions.** The describer-free frame rows set `width:0,height:0` (advisory only; the describer backfill filters on `isNull(photos.description)`, so these frames are skipped because their `description` is set non-null — we also set `describedAt`/`describerModel` for provenance). Documented in Task 7's `insertSentPhotoRow`.
4. **Server-side photo/clip mutual exclusion** (spec states client-only; §14 hardening) → enforced in the chat body schema (Task 12).
5. **Safety-net retry placement** — inside the `streamAgentSse` body, after the first loop, so tool chips still stream (Task 12).
6. **Mock `#frame` real id** — the one mock branch that must read a tool result; Task 16 adds `lastToolResult` plumbing so the e2e expands a real frame.
7. **Account deletion** already `rm`s the whole user dir (covers `clips/`); the plan only adds live-Gemini-file cleanup (Task 18) — no redundant disk code.

**Type consistency check:** `watchClip`→`ClipOverview` (Task 6) consumed by chat route (Task 12) `clipOverview.analyzable`. `analyzeClip`→`ClipAnalysisResult.highlights[].photoId` (Task 7) mapped to `photo_id` in the tool (Task 8), read by `collectClipFrames` (Task 9) as `photo_id`. `InlineFrameRef{id,caption}` (Task 9) flows through `final.frames` → `metadata.frames` → `ChatItem.frames` (Task 13) → `Message`/`InlineFrameToggle` (Task 14). `getOwnedClips`/`markClipSent`/`clipHasAnalysis`/`cacheClipGeminiHandle`/`saveClipOverview`/`listRecentClips`/`listAnalysesForClips`/`insertClipAnalysis`/`setClipDuration`/`listClipGeminiHandles` named identically across Tasks 4, 6, 7, 8, 10, 11, 12, 18. `CLIP_ANALYZER_MODEL`/`WATCH_TASK`/`ANALYZE_TASK`/`MAX_HIGHLIGHTS`/`CLIP_ID_RE`/`MAX_CLIP_BYTES`/`MAX_CLIP_DURATION_SEC`/`CLIPS_INDEX_LIMIT` consistent across producers/consumers.

---

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-06-23-user-video-clips.md`. Two execution options:

1. **Subagent-Driven (recommended)** — dispatch a fresh subagent per task, review between tasks, fast iteration.
2. **Inline Execution** — execute tasks in this session using executing-plans, batch execution with checkpoints.

Which approach?
