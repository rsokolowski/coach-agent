# Chat Photos Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Users can attach photos (equipment, progression, form checks) to chat messages; photos persist in a per-user library; the agent sees them inline, keeps an index, and can recall old photos via tools.

**Architecture:** Upload-on-pick to `POST /api/photos` (client canvas-downscales to JPEG ≤1536 px), files at `{DATA_ROOT}/users/{uid}/photos/{id}.{ext}`, metadata in a new `photos` table. The chat body carries `photoIds`; `metadata.photos` on `chat_messages` links them. `context.ts` injects `inlineData` parts for the current message and the 10-message history window, plus a `[PHOTOS_INDEX]` preamble section. Two new tools: `view_photos` (loop injects image parts) and `set_photo_meta`.

**Tech Stack:** Next.js 16 route handlers (Node runtime), Drizzle/Postgres, `@google/genai` inlineData parts, React 19 + Tailwind, Vitest + Testing Library, Playwright.

**Spec:** `docs/superpowers/specs/2026-06-11-chat-photos-design.md` — read it first.

**Conventions reminders (from CLAUDE.md):**
- No real LLM/DB in tests — mock at module boundary.
- No emoji in code. Polish UI strings only in `messages/pl.json`.
- `pnpm test` and `pnpm exec tsc --noEmit` must pass before each commit.
- Tests import from `'vitest'` (globals off). UI tests wrap in `NextIntlClientProvider`.

---

### Task 1: `photos` table + migration

**Files:**
- Modify: `src/server/db/schema.ts` (after the `exercises` table, before "P3 async jobs")

- [ ] **Step 1: Add the table to the schema**

```ts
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
    agentNote: text('agent_note'), // agent's short Polish description for its photo index
    mime: text('mime').notNull(), // 'image/jpeg' | 'image/png' | 'image/webp'
    width: integer('width').notNull(), // advisory, reported by client
    height: integer('height').notNull(),
    bytes: integer('bytes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('photos_user_created_idx').on(t.userId, t.createdAt)],
);
```

- [ ] **Step 2: Generate and inspect the migration**

Run: `pnpm db:generate`
Expected: a new numbered SQL file in `drizzle/` containing `CREATE TABLE "photos"` with the columns above and `CREATE INDEX "photos_user_created_idx"`. Read the SQL; nothing else should be in the diff.

- [ ] **Step 3: Verify types compile**

Run: `pnpm exec tsc --noEmit`
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add src/server/db/schema.ts drizzle/
git commit -m "db: add photos table for chat photo library"
```

---

### Task 2: Photo validation helpers

**Files:**
- Create: `src/server/photos/validate.ts`
- Test: `tests/server/photos/validate.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { extForMime, sniffImageMime } from '@/server/photos/validate';

describe('sniffImageMime', () => {
  it('detects JPEG by magic bytes', () => {
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBe('image/jpeg');
  });

  it('detects PNG by magic bytes', () => {
    expect(
      sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])),
    ).toBe('image/png');
  });

  it('detects WEBP (RIFF....WEBP)', () => {
    const bytes = new Uint8Array(12);
    bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    expect(sniffImageMime(bytes)).toBe('image/webp');
  });

  it('rejects non-image bytes and short buffers', () => {
    expect(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBeNull(); // GIF
    expect(sniffImageMime(new TextEncoder().encode('hello world!'))).toBeNull();
    expect(sniffImageMime(new Uint8Array([]))).toBeNull();
    expect(sniffImageMime(new Uint8Array([0xff]))).toBeNull();
  });
});

describe('extForMime', () => {
  it('maps the three allowed mimes and rejects others', () => {
    expect(extForMime('image/jpeg')).toBe('jpg');
    expect(extForMime('image/png')).toBe('png');
    expect(extForMime('image/webp')).toBe('webp');
    expect(extForMime('image/gif')).toBeNull();
    expect(extForMime('text/html')).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/server/photos/validate.test.ts`
Expected: FAIL — cannot resolve `@/server/photos/validate`.

- [ ] **Step 3: Implement**

```ts
export const PHOTO_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type PhotoMime = (typeof PHOTO_MIMES)[number];

export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
export const MAX_PHOTOS_PER_MESSAGE = 4;
export const MAX_VIEW_PHOTOS = 6;
export const PHOTOS_INDEX_LIMIT = 50;

const EXT_BY_MIME: Record<PhotoMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export function extForMime(mime: string): string | null {
  return EXT_BY_MIME[mime as PhotoMime] ?? null;
}

// Never trust the client's Content-Type; sniff the actual bytes.
export function sniffImageMime(buf: Uint8Array): PhotoMime | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test tests/server/photos/validate.test.ts`
Expected: PASS (6 assertions across 5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/server/photos/validate.ts tests/server/photos/validate.test.ts
git commit -m "photos: image mime sniffing and limits"
```

---

### Task 3: Photo file storage

**Files:**
- Create: `src/server/photos/fs.ts`
- Test: `tests/server/photos/fs.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  deletePhotoFile,
  photoAbsPath,
  readPhotoFile,
  writePhotoFile,
} from '@/server/photos/fs';

const UID = 'user-1';
const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'photos-test-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('photoAbsPath', () => {
  it('builds {root}/users/{uid}/photos/{id}.{ext}', () => {
    expect(photoAbsPath(root, UID, PID, 'image/jpeg')).toBe(
      path.join(root, 'users', UID, 'photos', `${PID}.jpg`),
    );
    expect(photoAbsPath(root, UID, PID, 'image/webp').endsWith('.webp')).toBe(true);
  });

  it('rejects non-uuid ids (path traversal can never reach the fs)', () => {
    expect(() => photoAbsPath(root, UID, '../../etc/passwd', 'image/jpeg')).toThrow(/invalid photo id/);
    expect(() => photoAbsPath(root, UID, 'abc', 'image/jpeg')).toThrow(/invalid photo id/);
  });

  it('rejects unsupported mimes', () => {
    expect(() => photoAbsPath(root, UID, PID, 'image/gif')).toThrow(/unsupported photo mime/);
  });
});

describe('write / read / delete round-trip', () => {
  it('writes, reads back identical bytes, deletes', async () => {
    const data = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    await writePhotoFile(root, UID, PID, 'image/jpeg', data);
    const back = await readPhotoFile(root, UID, PID, 'image/jpeg');
    expect(back).not.toBeNull();
    expect(Buffer.compare(back!, data)).toBe(0);
    await deletePhotoFile(root, UID, PID, 'image/jpeg');
    expect(await readPhotoFile(root, UID, PID, 'image/jpeg')).toBeNull();
  });

  it('readPhotoFile returns null for a missing file; delete of missing is a no-op', async () => {
    expect(await readPhotoFile(root, UID, PID, 'image/png')).toBeNull();
    await expect(deletePhotoFile(root, UID, PID, 'image/png')).resolves.toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/server/photos/fs.test.ts`
Expected: FAIL — cannot resolve `@/server/photos/fs`.

- [ ] **Step 3: Implement**

```ts
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { extForMime } from './validate';

// Same DATA_ROOT layout as the KB: photos live at /users/{uid}/photos/ next to kb/.
export function photosDir(dataRoot: string, userId: string): string {
  return path.join(dataRoot, 'users', userId, 'photos');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Photo ids are server-generated uuids, but validate anyway so a corrupted DB row
// can never produce a path outside the user's photos dir.
export function photoAbsPath(dataRoot: string, userId: string, photoId: string, mime: string): string {
  if (!UUID_RE.test(photoId)) throw new Error(`invalid photo id: ${photoId}`);
  const ext = extForMime(mime);
  if (!ext) throw new Error(`unsupported photo mime: ${mime}`);
  return path.join(photosDir(dataRoot, userId), `${photoId}.${ext}`);
}

export async function writePhotoFile(
  dataRoot: string,
  userId: string,
  photoId: string,
  mime: string,
  data: Buffer,
): Promise<void> {
  const abs = photoAbsPath(dataRoot, userId, photoId, mime);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, data);
}

export async function readPhotoFile(
  dataRoot: string,
  userId: string,
  photoId: string,
  mime: string,
): Promise<Buffer | null> {
  try {
    return await readFile(photoAbsPath(dataRoot, userId, photoId, mime));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

export async function deletePhotoFile(
  dataRoot: string,
  userId: string,
  photoId: string,
  mime: string,
): Promise<void> {
  try {
    await rm(photoAbsPath(dataRoot, userId, photoId, mime));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test tests/server/photos/fs.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/photos/fs.ts tests/server/photos/fs.test.ts
git commit -m "photos: confined file storage under DATA_ROOT/users/{uid}/photos"
```

---

### Task 4: Photo store (DB layer)

**Files:**
- Create: `src/server/photos/store.ts`

Thin Drizzle wrappers — no dedicated unit test (same treatment as other query modules; the logic lives in SQL predicates). Consumers (routes, tools, context) test against a mocked `@/server/photos/store`, and e2e exercises the real thing.

- [ ] **Step 1: Implement**

```ts
import { and, desc, eq, inArray, lt } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { photos } from '@/server/db/schema';

export type PhotoRow = typeof photos.$inferSelect;

export async function insertDraftPhoto(args: {
  userId: string;
  goalId: string | null;
  mime: string;
  width: number;
  height: number;
  bytes: number;
}): Promise<string> {
  const rows = await db
    .insert(photos)
    .values({ ...args, status: 'draft' })
    .returning({ id: photos.id });
  const id = rows[0]?.id;
  if (!id) throw new Error('photo insert returned no id');
  return id;
}

export async function getOwnedPhotos(userId: string, ids: string[]): Promise<PhotoRow[]> {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(photos)
    .where(and(eq(photos.userId, userId), inArray(photos.id, ids)));
}

export async function markPhotosSent(userId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(photos)
    .set({ status: 'sent' })
    .where(and(eq(photos.userId, userId), inArray(photos.id, ids)));
}

// Drafts only — sent photos are permanent. Returns the row so the caller can delete the file.
export async function deleteDraftPhoto(userId: string, id: string): Promise<PhotoRow | null> {
  const rows = await db
    .delete(photos)
    .where(and(eq(photos.id, id), eq(photos.userId, userId), eq(photos.status, 'draft')))
    .returning();
  return rows[0] ?? null;
}

// Drafts older than 24h were uploaded but never sent. Returns deleted rows for file cleanup.
export async function reapStaleDrafts(userId: string): Promise<PhotoRow[]> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return db
    .delete(photos)
    .where(and(eq(photos.userId, userId), eq(photos.status, 'draft'), lt(photos.createdAt, cutoff)))
    .returning();
}

// Only sent photos appear in the agent's index, so only they can be annotated.
export async function setPhotoMeta(
  userId: string,
  id: string,
  patch: { kind?: string; note?: string },
): Promise<boolean> {
  const set: { kind?: string; agentNote?: string } = {};
  if (patch.kind !== undefined) set.kind = patch.kind;
  if (patch.note !== undefined) set.agentNote = patch.note;
  if (Object.keys(set).length === 0) return false;
  const rows = await db
    .update(photos)
    .set(set)
    .where(and(eq(photos.id, id), eq(photos.userId, userId), eq(photos.status, 'sent')))
    .returning({ id: photos.id });
  return rows.length > 0;
}

export async function listRecentPhotos(userId: string, limit: number): Promise<PhotoRow[]> {
  return db
    .select()
    .from(photos)
    .where(and(eq(photos.userId, userId), eq(photos.status, 'sent')))
    .orderBy(desc(photos.createdAt))
    .limit(limit);
}
```

- [ ] **Step 2: Verify compile + existing tests**

Run: `pnpm exec tsc --noEmit && pnpm test`
Expected: clean, all existing tests PASS.

- [ ] **Step 3: Commit**

```bash
git add src/server/photos/store.ts
git commit -m "photos: drizzle store (drafts, sent, reap, meta, index)"
```

---

### Task 5: Upload / serve / delete routes

**Files:**
- Create: `src/app/api/photos/route.ts`
- Create: `src/app/api/photos/[id]/route.ts`
- Test: `tests/app/api/photos-routes.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({ getActiveGoal: vi.fn().mockResolvedValue(null) }));
vi.mock('@/server/kb/fs', () => ({ getDataRoot: vi.fn(() => '/tmp/photos-route-test') }));
vi.mock('@/server/photos/fs', () => ({
  writePhotoFile: vi.fn().mockResolvedValue(undefined),
  readPhotoFile: vi.fn(),
  deletePhotoFile: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/server/photos/store', () => ({
  insertDraftPhoto: vi.fn(),
  getOwnedPhotos: vi.fn(),
  deleteDraftPhoto: vi.fn(),
  reapStaleDrafts: vi.fn().mockResolvedValue([]),
}));

import { auth } from '@/server/auth';
import { readPhotoFile, writePhotoFile } from '@/server/photos/fs';
import {
  deleteDraftPhoto,
  getOwnedPhotos,
  insertDraftPhoto,
  reapStaleDrafts,
} from '@/server/photos/store';
import { POST } from '@/app/api/photos/route';
import { DELETE, GET } from '@/app/api/photos/[id]/route';

const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

function uploadRequest(bytes: Buffer | Uint8Array): Request {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(bytes)]), 'photo.jpg');
  fd.append('width', '100');
  fd.append('height', '60');
  return new Request('http://test/api/photos', { method: 'POST', body: fd });
}

const session = { user: { id: 'u1' } };
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.mocked(auth).mockReset();
  vi.mocked(auth).mockResolvedValue(session as never);
  vi.mocked(insertDraftPhoto).mockReset().mockResolvedValue(PID);
  vi.mocked(getOwnedPhotos).mockReset();
  vi.mocked(deleteDraftPhoto).mockReset();
  vi.mocked(readPhotoFile).mockReset();
  vi.mocked(writePhotoFile).mockClear();
  vi.mocked(reapStaleDrafts).mockClear();
});

describe('POST /api/photos', () => {
  it('401 when unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await POST(uploadRequest(JPEG))).status).toBe(401);
  });

  it('400 on missing file field', async () => {
    const fd = new FormData();
    const resp = await POST(new Request('http://test/api/photos', { method: 'POST', body: fd }));
    expect(resp.status).toBe(400);
    expect((await resp.json()).code).toBe('missing_file');
  });

  it('400 on non-image bytes', async () => {
    const resp = await POST(uploadRequest(new TextEncoder().encode('not an image at all')));
    expect(resp.status).toBe(400);
    expect((await resp.json()).code).toBe('bad_type');
  });

  it('stores a valid JPEG and returns its id', async () => {
    const resp = await POST(uploadRequest(JPEG));
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ id: PID });
    expect(insertDraftPhoto).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', mime: 'image/jpeg', width: 100, height: 60, bytes: JPEG.length }),
    );
    expect(writePhotoFile).toHaveBeenCalled();
    expect(reapStaleDrafts).toHaveBeenCalledWith('u1');
  });
});

describe('GET /api/photos/[id]', () => {
  it('404 for non-uuid id and for a photo the user does not own', async () => {
    expect((await GET(new Request('http://t'), params('nope'))).status).toBe(404);
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([]);
    expect((await GET(new Request('http://t'), params(PID))).status).toBe(404);
  });

  it('streams the file with mime + immutable cache header', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg' } as never,
    ]);
    vi.mocked(readPhotoFile).mockResolvedValueOnce(JPEG);
    const resp = await GET(new Request('http://t'), params(PID));
    expect(resp.status).toBe(200);
    expect(resp.headers.get('Content-Type')).toBe('image/jpeg');
    expect(resp.headers.get('Cache-Control')).toContain('immutable');
    expect(Buffer.compare(Buffer.from(await resp.arrayBuffer()), JPEG)).toBe(0);
  });
});

describe('DELETE /api/photos/[id]', () => {
  it('404 when the row is not a draft owned by the user', async () => {
    vi.mocked(deleteDraftPhoto).mockResolvedValueOnce(null);
    expect((await DELETE(new Request('http://t'), params(PID))).status).toBe(404);
  });

  it('deletes draft row + file', async () => {
    vi.mocked(deleteDraftPhoto).mockResolvedValueOnce({ id: PID, mime: 'image/jpeg' } as never);
    const resp = await DELETE(new Request('http://t'), params(PID));
    expect(resp.status).toBe(200);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/app/api/photos-routes.test.ts`
Expected: FAIL — routes do not exist.

- [ ] **Step 3: Implement `src/app/api/photos/route.ts`**

```ts
import { auth } from '@/server/auth';
import { getActiveGoal } from '@/server/db/queries';
import { getDataRoot } from '@/server/kb/fs';
import { deletePhotoFile, writePhotoFile } from '@/server/photos/fs';
import { insertDraftPhoto, reapStaleDrafts } from '@/server/photos/store';
import { MAX_PHOTO_BYTES, sniffImageMime } from '@/server/photos/validate';
import { jsonError } from '@/lib/api-errors';
import { log } from '@/server/log';

export const runtime = 'nodejs';

// Client-reported dimensions are advisory (display only); clamp to something sane.
function advisoryDim(v: FormDataEntryValue | null): number {
  const n = typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 10_000 ? Math.round(n) : 0;
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonError(400, 'expected multipart form data', { code: 'bad_form' });
  }
  const file = form.get('file');
  if (!(file instanceof Blob)) return jsonError(400, 'file field is required', { code: 'missing_file' });
  if (file.size > MAX_PHOTO_BYTES) return jsonError(400, 'file too large', { code: 'too_large' });

  const data = Buffer.from(await file.arrayBuffer());
  const mime = sniffImageMime(data);
  if (!mime) return jsonError(400, 'unsupported image format', { code: 'bad_type' });

  const active = await getActiveGoal(userId);
  const id = await insertDraftPhoto({
    userId,
    goalId: active?.id ?? null,
    mime,
    width: advisoryDim(form.get('width')),
    height: advisoryDim(form.get('height')),
    bytes: data.byteLength,
  });
  await writePhotoFile(getDataRoot(), userId, id, mime, data);

  // Opportunistic cleanup of abandoned drafts; never fail the upload over it.
  try {
    const stale = await reapStaleDrafts(userId);
    for (const p of stale) await deletePhotoFile(getDataRoot(), userId, p.id, p.mime);
  } catch (e) {
    log.warn({ err: e, userId }, 'draft photo reap failed');
  }

  return Response.json({ id });
}
```

- [ ] **Step 4: Implement `src/app/api/photos/[id]/route.ts`**

```ts
import { z } from 'zod';
import { auth } from '@/server/auth';
import { getDataRoot } from '@/server/kb/fs';
import { deletePhotoFile, readPhotoFile } from '@/server/photos/fs';
import { deleteDraftPhoto, getOwnedPhotos } from '@/server/photos/store';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return jsonError(404, 'Not found', { code: 'not_found' });

  const [photo] = await getOwnedPhotos(session.user.id, [id]);
  if (!photo) return jsonError(404, 'Not found', { code: 'not_found' });
  const data = await readPhotoFile(getDataRoot(), session.user.id, photo.id, photo.mime);
  if (!data) return jsonError(404, 'Not found', { code: 'not_found' });

  return new Response(new Uint8Array(data), {
    headers: {
      'Content-Type': photo.mime,
      'Content-Length': String(data.byteLength),
      // A photo's content never changes for a given id.
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  });
}

export async function DELETE(_req: Request, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return jsonError(404, 'Not found', { code: 'not_found' });

  const deleted = await deleteDraftPhoto(session.user.id, id);
  if (!deleted) return jsonError(404, 'Not found', { code: 'not_found' });
  await deletePhotoFile(getDataRoot(), session.user.id, deleted.id, deleted.mime);
  return Response.json({ ok: true });
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test tests/app/api/photos-routes.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/app/api/photos tests/app/api/photos-routes.test.ts
git commit -m "photos: upload, serve, delete-draft API routes"
```

---

### Task 6: Agent types + context photo parts + PHOTOS_INDEX

**Files:**
- Modify: `src/server/agent/types.ts` (AgentInput)
- Modify: `src/server/agent/context.ts`
- Modify: `tests/server/agent/context.test.ts` (new mocks + new tests)
- Modify: `tests/server/agent/loop.test.ts` (new mocks only)

- [ ] **Step 1: Extend `AgentInput` in `types.ts`**

Add above `AgentInput`:

```ts
// Reference to a stored photo; mime is needed to resolve the file extension.
export type PhotoRef = { id: string; mime: string };
```

In `AgentInput`, change `recentMessages` and add `photos`:

```ts
  // Each historical message includes when it was sent. The context builder uses these
  // to inject [date weekday HH:MM] prefixes so the LLM can reason about elapsed time.
  // Messages with photos get their image parts re-attached (history window only).
  recentMessages: Array<{ role: 'user' | 'assistant'; content: string; createdAt: Date; photos?: PhotoRef[] }>;
  // Photos attached to the new user message.
  photos?: PhotoRef[];
```

- [ ] **Step 2: Add failing context tests**

In `tests/server/agent/context.test.ts`, extend the module mocks at the top:

```ts
vi.mock('@/server/photos/store', () => ({
  listRecentPhotos: vi.fn(),
}));
vi.mock('@/server/photos/fs', () => ({
  readPhotoFile: vi.fn(),
}));
```

Add to imports:

```ts
import { listRecentPhotos } from '@/server/photos/store';
import { readPhotoFile } from '@/server/photos/fs';
```

In `resetAllMocks()` add `vi.mocked(listRecentPhotos).mockReset(); vi.mocked(readPhotoFile).mockReset();` and in `setEmptyDefaults()` add `vi.mocked(listRecentPhotos).mockResolvedValue([]); vi.mocked(readPhotoFile).mockResolvedValue(null);`.

NOTE: the second describe block (`buildInitialContents preamble`) resets mocks inline without defaults — add `vi.mocked(listRecentPhotos).mockResolvedValue([]); vi.mocked(readPhotoFile).mockResolvedValue(null);` to its `beforeEach` too.

Append a new describe block:

```ts
describe('photo handling', () => {
  beforeEach(() => {
    resetAllMocks();
    setEmptyDefaults();
  });

  const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

  it('appends inlineData parts for the current message photos', async () => {
    vi.mocked(readPhotoFile).mockResolvedValueOnce(Buffer.from('jpegbytes'));
    const contents = await buildInitialContents({
      userId: 'u1',
      userMessage: 'oto mój sprzęt',
      recentMessages: [],
      photos: [{ id: PID, mime: 'image/jpeg' }],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const last = contents[contents.length - 1]!;
    expect(last.parts).toHaveLength(2);
    expect(last.parts?.[1]).toEqual({
      inlineData: { mimeType: 'image/jpeg', data: Buffer.from('jpegbytes').toString('base64') },
    });
  });

  it('re-attaches photos on historical user messages', async () => {
    vi.mocked(readPhotoFile).mockResolvedValueOnce(Buffer.from('old'));
    const contents = await buildInitialContents({
      userId: 'u1',
      userMessage: 'a ta druga maszyna?',
      recentMessages: [
        {
          role: 'user',
          content: 'zdjęcie siłowni',
          createdAt: new Date('2026-06-10T10:00:00Z'),
          photos: [{ id: PID, mime: 'image/jpeg' }],
        },
      ],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    expect(contents[1]!.parts).toHaveLength(2);
    expect(contents[1]!.parts?.[1]).toHaveProperty('inlineData');
  });

  it('injects a text placeholder when the photo file is missing', async () => {
    vi.mocked(readPhotoFile).mockResolvedValueOnce(null);
    const contents = await buildInitialContents({
      userId: 'u1',
      userMessage: 'foto',
      recentMessages: [],
      photos: [{ id: PID, mime: 'image/jpeg' }],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const last = contents[contents.length - 1]!;
    expect(last.parts?.[1]).toEqual({ text: '[zdjęcie niedostępne]' });
  });

  it('renders [PHOTOS_INDEX] in the preamble from listRecentPhotos', async () => {
    vi.mocked(listRecentPhotos).mockResolvedValueOnce([
      {
        id: PID,
        createdAt: new Date('2026-06-01T08:00:00Z'),
        kind: 'equipment',
        agentNote: 'Drążek i TRX w salonie',
        caption: null,
      } as never,
    ]);
    const contents = await buildInitialContents({
      userId: 'u1',
      userMessage: 'hej',
      recentMessages: [],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const preamble = (contents[0]?.parts?.[0] as { text: string }).text;
    expect(preamble).toContain('[PHOTOS_INDEX]');
    expect(preamble).toContain(`- ${PID} 2026-06-01 [equipment] Drążek i TRX w salonie`);
  });

  it('renders (brak) when the user has no photos', async () => {
    const contents = await buildInitialContents({
      userId: 'u1',
      userMessage: 'hej',
      recentMessages: [],
      now: new Date('2026-06-11T10:00:00Z'),
    });
    const preamble = (contents[0]?.parts?.[0] as { text: string }).text;
    expect(preamble).toMatch(/\[PHOTOS_INDEX\]\n\(brak\)/);
  });
});
```

- [ ] **Step 3: Run to verify the new tests fail**

Run: `pnpm test tests/server/agent/context.test.ts`
Expected: the 5 new tests FAIL (photos ignored, no PHOTOS_INDEX); old tests may also fail on unmocked module once context.ts changes land — that's next.

- [ ] **Step 4: Implement in `context.ts`**

Change the genai import and add new imports:

```ts
import type { Content, Part } from '@google/genai';
import { listRecentPhotos } from '@/server/photos/store';
import { readPhotoFile } from '@/server/photos/fs';
import { PHOTOS_INDEX_LIMIT } from '@/server/photos/validate';
import type { AgentInput, PhotoRef } from '@/server/agent/types';
```

Add the exported helper (below `buildSystemInstruction`):

```ts
// Resolve photo refs to inlineData parts. A missing file degrades to a text
// placeholder — a lost photo must never crash a turn. Also used by the agent
// loop to inject view_photos results.
export async function buildPhotoParts(userId: string, refs: PhotoRef[]): Promise<Part[]> {
  const parts: Part[] = [];
  for (const r of refs) {
    const buf = await readPhotoFile(getDataRoot(), userId, r.id, r.mime);
    if (buf) {
      parts.push({ inlineData: { mimeType: r.mime, data: buf.toString('base64') } });
    } else {
      parts.push({ text: '[zdjęcie niedostępne]' });
    }
  }
  return parts;
}
```

In `buildPreamble`, extend the first `Promise.all`:

```ts
  const [profile, activeGoal, kbIndex, photoRows] = await Promise.all([
    readUserProfile(input.userId),
    getActiveGoal(input.userId),
    buildKbIndex(getDataRoot(), input.userId),
    listRecentPhotos(input.userId, PHOTOS_INDEX_LIMIT),
  ]);
```

After the `[KB_INDEX]` section (end of the function, before `return`):

```ts
  sections.push('');
  sections.push('[PHOTOS_INDEX]');
  if (photoRows.length === 0) {
    sections.push('(brak)');
  } else {
    for (const p of photoRows) {
      const date = p.createdAt.toISOString().slice(0, 10);
      const note = p.agentNote ?? p.caption ?? '(bez opisu)';
      sections.push(`- ${p.id} ${date} [${p.kind ?? '?'}] ${note}`);
    }
  }
```

Rewrite the end of `buildInitialContents` (history + current message become photo-aware):

```ts
  const history: Content[] = [];
  for (const m of input.recentMessages) {
    const parts: Part[] = [{ text: `[${formatLocalTime(m.createdAt)}]\n${m.content}` }];
    if (m.role === 'user' && m.photos && m.photos.length > 0) {
      parts.push(...(await buildPhotoParts(input.userId, m.photos)));
    }
    history.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
  }

  const nowLine = `[Teraz: ${formatLocalTime(now)} ${USER_TZ}]`;
  const userMessageWithTime = `${nowLine}\n\n${input.userMessage}`;
  const userParts: Part[] = [{ text: userMessageWithTime }];
  if (input.photos && input.photos.length > 0) {
    userParts.push(...(await buildPhotoParts(input.userId, input.photos)));
  }

  return [preambleContent, ...history, { role: 'user', parts: userParts }];
```

- [ ] **Step 5: Add the new module mocks to `tests/server/agent/loop.test.ts`**

Next to the existing `@/server/kb/fs` mock:

```ts
vi.mock('@/server/photos/store', () => ({
  listRecentPhotos: vi.fn().mockResolvedValue([]),
}));
vi.mock('@/server/photos/fs', () => ({
  readPhotoFile: vi.fn().mockResolvedValue(null),
}));
```

- [ ] **Step 6: Run the full suite**

Run: `pnpm test && pnpm exec tsc --noEmit`
Expected: PASS — including the 5 new context tests.

- [ ] **Step 7: Commit**

```bash
git add src/server/agent/types.ts src/server/agent/context.ts tests/server/agent/context.test.ts tests/server/agent/loop.test.ts
git commit -m "agent: photo parts in context, PHOTOS_INDEX preamble section"
```

---

### Task 7: Chat route accepts photoIds

**Files:**
- Modify: `src/app/api/chat/route.ts`
- Test: `tests/app/api/chat-route-photos.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const inserted: Record<string, unknown>[] = [];
vi.mock('@/server/db/client', () => ({
  db: {
    insert: () => ({
      values: async (v: Record<string, unknown>) => {
        inserted.push(v);
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({ limit: async () => [] }),
          limit: async () => [],
        }),
      }),
    }),
  },
}));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({ getActiveGoal: vi.fn().mockResolvedValue(null) }));
vi.mock('@/server/photos/store', () => ({
  getOwnedPhotos: vi.fn(),
  markPhotosSent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/server/agent/loop', () => ({
  runAgent: vi.fn(async function* () {
    yield { type: 'final', text: 'ok' };
  }),
}));

import type { NextRequest } from 'next/server';
import { auth } from '@/server/auth';
import { getOwnedPhotos, markPhotosSent } from '@/server/photos/store';
import { runAgent } from '@/server/agent/loop';
import { POST } from '@/app/api/chat/route';

const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

function chatRequest(body: unknown): NextRequest {
  return new Request('http://test/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

async function drain(resp: Response) {
  await new Response(resp.body).text();
}

beforeEach(() => {
  inserted.length = 0;
  vi.mocked(auth).mockReset().mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(getOwnedPhotos).mockReset();
  vi.mocked(markPhotosSent).mockClear();
  vi.mocked(runAgent).mockClear();
});

describe('POST /api/chat with photoIds', () => {
  it('400 when a photoId is not owned by the user', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([]);
    const resp = await POST(chatRequest({ message: 'foto', photoIds: [PID] }));
    expect(resp.status).toBe(400);
  });

  it('400 when message is empty AND there are no photos', async () => {
    const resp = await POST(chatRequest({ message: '   ' }));
    expect(resp.status).toBe(400);
  });

  it('accepts an empty message when photos are attached', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', width: 100, height: 60 } as never,
    ]);
    const resp = await POST(chatRequest({ message: '', photoIds: [PID] }));
    expect(resp.status).toBe(200);
    await drain(resp);
  });

  it('persists metadata.photos, marks photos sent, and passes refs to runAgent', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', width: 100, height: 60 } as never,
    ]);
    const resp = await POST(chatRequest({ message: 'mój sprzęt', photoIds: [PID] }));
    expect(resp.status).toBe(200);
    await drain(resp);

    const userMsg = inserted.find((v) => v.role === 'user')!;
    expect(userMsg.metadata).toEqual({
      photos: [{ id: PID, mime: 'image/jpeg', width: 100, height: 60 }],
    });
    expect(markPhotosSent).toHaveBeenCalledWith('u1', [PID]);
    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({ photos: [{ id: PID, mime: 'image/jpeg' }] }),
    );
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/app/api/chat-route-photos.test.ts`
Expected: FAIL — `photoIds` rejected by the body schema / metadata missing.

- [ ] **Step 3: Implement in `src/app/api/chat/route.ts`**

Add imports:

```ts
import { getOwnedPhotos, markPhotosSent } from '@/server/photos/store';
import { MAX_PHOTOS_PER_MESSAGE } from '@/server/photos/validate';
import type { PhotoRef } from '@/server/agent/types';
```

Change the body schema — `message` loses `min(1)`, gains `photoIds`, plus a refine:

```ts
const bodySchema = z
  .object({
    message: z.string().max(8000),
    photoIds: z.array(z.string().uuid()).max(MAX_PHOTOS_PER_MESSAGE).optional(),
    // Display-only copy of submitted form answers; the LLM reads `message`.
    // Values are bounded — this lands verbatim in chat_messages.metadata.
    formAnswers: z
      .array(
        z.object({
          key: z.string().max(200),
          label: z.string().max(2000),
          value: z.union([answerValue, z.array(answerValue).max(50)]),
          note: z.string().max(2000).optional(),
        }),
      )
      .max(50)
      .optional(),
    // Reference to a plan-item exercise the user is asking about from /today.
    // Server verifies ownership + existence and builds the context block from DB truth.
    exerciseContext: z
      .object({
        planItemId: z.string().uuid(),
        exerciseName: z.string().min(1).max(300),
      })
      .optional(),
  })
  // A photo alone is a valid message; text alone obviously too.
  .refine((b) => b.message.trim().length > 0 || (b.photoIds?.length ?? 0) > 0);
```

After the exercise-context block (right before `const userMetadata`), verify photos:

```ts
  // Verify photo ownership before anything is persisted. Order of photoIds is preserved.
  const photoIds = parsed.data.photoIds ?? [];
  let photoMeta: { id: string; mime: string; width: number; height: number }[] = [];
  if (photoIds.length > 0) {
    const owned = await getOwnedPhotos(userId, photoIds);
    if (owned.length !== photoIds.length) return new Response('Bad request', { status: 400 });
    const byId = new Map(owned.map((p) => [p.id, p]));
    photoMeta = photoIds.map((id) => {
      const p = byId.get(id)!;
      return { id: p.id, mime: p.mime, width: p.width, height: p.height };
    });
  }
```

Add to `userMetadata` building:

```ts
  if (photoMeta.length > 0) userMetadata.photos = photoMeta;
```

After the user-message `db.insert(...)`:

```ts
  if (photoIds.length > 0) await markPhotosSent(userId, photoIds);
```

Extend the history SELECT to pull `metadata` and map photos onto `recentMessages`:

```ts
  const recent = await db
    .select({
      role: chatMessages.role,
      content: chatMessages.content,
      createdAt: chatMessages.createdAt,
      metadata: chatMessages.metadata,
    })
    .from(chatMessages)
    .where(goalCond)
    .orderBy(desc(chatMessages.createdAt))
    .limit(10);
  const recentAsc = recent.reverse().slice(0, -1); // drop the just-inserted user message
  const recentMessages = recentAsc.map((m) => {
    const md = m.metadata as { photos?: PhotoRef[] } | null;
    return {
      role: m.role as 'user' | 'assistant',
      content: m.content,
      createdAt: m.createdAt,
      ...(md?.photos && md.photos.length > 0
        ? { photos: md.photos.map((p) => ({ id: p.id, mime: p.mime })) }
        : {}),
    };
  });
```

Pass current photos into `runAgent`:

```ts
        for await (const event of runAgent({
          userId,
          activeGoalId,
          userMessage: exerciseContextBlock
            ? `${exerciseContextBlock}\n\n${userMessage}`
            : userMessage,
          recentMessages,
          photos: photoMeta.map((p) => ({ id: p.id, mime: p.mime })),
          invocationContext: 'chat',
        })) {
```

- [ ] **Step 4: Run tests**

Run: `pnpm test && pnpm exec tsc --noEmit`
Expected: PASS (new file 4 tests + everything else).

- [ ] **Step 5: Commit**

```bash
git add src/app/api/chat/route.ts tests/app/api/chat-route-photos.test.ts
git commit -m "chat: accept photoIds, persist metadata.photos, feed agent photo refs"
```

---

### Task 8: `view_photos` + `set_photo_meta` tools, loop injection, system prompt

**Files:**
- Create: `src/server/agent/tools/photos.ts`
- Modify: `src/server/agent/tools/index.ts`
- Modify: `src/server/agent/loop.ts`
- Modify: `src/server/agent/prompts/system.en.md` (add "Photos" section after the Tools section)
- Modify: `messages/pl.json` (toolLabels)
- Test: `tests/server/agent/tools/photos.test.ts`, extend `tests/server/agent/loop.test.ts`

- [ ] **Step 1: Write the failing tool tests**

`tests/server/agent/tools/photos.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/photos/store', () => ({
  getOwnedPhotos: vi.fn(),
  setPhotoMeta: vi.fn(),
}));

import { getOwnedPhotos, setPhotoMeta } from '@/server/photos/store';
import { setPhotoMetaTool, viewPhotosTool } from '@/server/agent/tools/photos';
import type { ToolContext } from '@/server/agent/types';

const ctx: ToolContext = { userId: 'u1', invocationContext: 'chat' };
const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
const PID2 = '1d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

beforeEach(() => {
  vi.mocked(getOwnedPhotos).mockReset();
  vi.mocked(setPhotoMeta).mockReset();
});

describe('view_photos', () => {
  it('returns a __viewPhotos marker for owned sent photos and lists missing ids', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', status: 'sent' } as never,
    ]);
    const result = (await viewPhotosTool.execute({ photo_ids: [PID, PID2] }, ctx)) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.__viewPhotos).toEqual([{ id: PID, mime: 'image/jpeg' }]);
    expect(result.missing).toEqual([PID2]);
  });

  it('errors when nothing is found (draft photos are not viewable)', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', status: 'draft' } as never,
    ]);
    const result = (await viewPhotosTool.execute({ photo_ids: [PID] }, ctx)) as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(result.__viewPhotos).toBeUndefined();
  });

  it('rejects more than 6 ids', async () => {
    const ids = Array.from({ length: 7 }, (_, i) => PID.replace('0d', `${i}d`));
    await expect(viewPhotosTool.execute({ photo_ids: ids }, ctx)).rejects.toThrow();
  });
});

describe('set_photo_meta', () => {
  it('updates kind and note', async () => {
    vi.mocked(setPhotoMeta).mockResolvedValueOnce(true);
    const result = await setPhotoMetaTool.execute(
      { photo_id: PID, kind: 'equipment', note: 'Drążek w salonie' },
      ctx,
    );
    expect(setPhotoMeta).toHaveBeenCalledWith('u1', PID, { kind: 'equipment', note: 'Drążek w salonie' });
    expect(result).toEqual({ ok: true });
  });

  it('rejects an invalid kind and an empty patch', async () => {
    await expect(setPhotoMetaTool.execute({ photo_id: PID, kind: 'selfie' }, ctx)).rejects.toThrow();
    await expect(setPhotoMetaTool.execute({ photo_id: PID }, ctx)).rejects.toThrow();
  });

  it('returns an error result when the photo does not exist', async () => {
    vi.mocked(setPhotoMeta).mockResolvedValueOnce(false);
    const result = await setPhotoMetaTool.execute({ photo_id: PID, kind: 'progress' }, ctx);
    expect(result).toEqual({ error: 'photo not found' });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/server/agent/tools/photos.test.ts`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement `src/server/agent/tools/photos.ts`**

```ts
import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import { getOwnedPhotos, setPhotoMeta } from '@/server/photos/store';
import { MAX_VIEW_PHOTOS } from '@/server/photos/validate';
import type { ToolDef } from '@/server/agent/types';

const ViewPhotosInput = z.object({
  photo_ids: z.array(z.string().uuid()).min(1).max(MAX_VIEW_PHOTOS),
});

const viewPhotosSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    photo_ids: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Photo ids from [PHOTOS_INDEX] (1-6 per call).',
    },
  },
  required: ['photo_ids'],
};

export const viewPhotosTool: ToolDef = {
  name: 'view_photos',
  description:
    "Load stored user photos (ids from [PHOTOS_INDEX]) into the conversation so you can look at them again — e.g. compare progression photos over time or re-check the user's equipment. Max 6 per call.",
  parameters: viewPhotosSchema,
  async execute(input, ctx) {
    const { photo_ids } = ViewPhotosInput.parse(input);
    const owned = await getOwnedPhotos(ctx.userId, photo_ids);
    const sent = owned.filter((p) => p.status === 'sent');
    const foundIds = new Set(sent.map((p) => p.id));
    const missing = photo_ids.filter((id) => !foundIds.has(id));
    if (sent.length === 0) return { ok: false, error: 'no such photos', missing };
    return {
      ok: true,
      photo_ids: sent.map((p) => p.id),
      ...(missing.length > 0 ? { missing } : {}),
      // Marker consumed by the agent loop: it strips this key (keeping audit and the
      // functionResponse small) and appends the actual image parts to the next turn.
      __viewPhotos: sent.map((p) => ({ id: p.id, mime: p.mime })),
    };
  },
};

const SetPhotoMetaInput = z
  .object({
    photo_id: z.string().uuid(),
    kind: z.enum(['equipment', 'progress', 'form', 'other']).optional(),
    note: z.string().min(1).max(300).optional(),
  })
  .refine((p) => p.kind !== undefined || p.note !== undefined);

const setPhotoMetaSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    photo_id: { type: Type.STRING, description: 'Photo id from [PHOTOS_INDEX] or a photo just sent.' },
    kind: { type: Type.STRING, description: "'equipment' | 'progress' | 'form' | 'other'" },
    note: { type: Type.STRING, description: 'Krótki polski opis zdjęcia do indeksu (max 300 znaków).' },
  },
  required: ['photo_id'],
};

export const setPhotoMetaTool: ToolDef = {
  name: 'set_photo_meta',
  description:
    'Annotate a user photo with a kind and a short Polish note so [PHOTOS_INDEX] stays useful for later recall. Use after the user sends a photo worth remembering.',
  parameters: setPhotoMetaSchema,
  async execute(input, ctx) {
    const { photo_id, kind, note } = SetPhotoMetaInput.parse(input);
    const ok = await setPhotoMeta(ctx.userId, photo_id, {
      ...(kind !== undefined ? { kind } : {}),
      ...(note !== undefined ? { note } : {}),
    });
    if (!ok) return { error: 'photo not found' };
    return { ok: true };
  },
};
```

Register in `src/server/agent/tools/index.ts`:

```ts
import { setPhotoMetaTool, viewPhotosTool } from './photos';
```

and in `allTools` after the Exercises group:

```ts
  // Photos
  viewPhotosTool,
  setPhotoMetaTool,
```

- [ ] **Step 4: Run tool tests**

Run: `pnpm test tests/server/agent/tools/photos.test.ts`
Expected: PASS.

- [ ] **Step 5: Add the failing loop-injection test**

Append to `tests/server/agent/loop.test.ts` (the `@/server/photos/store` mock from Task 6 already exists there — `getOwnedPhotos` must be added to it):

```ts
vi.mock('@/server/photos/store', () => ({
  listRecentPhotos: vi.fn().mockResolvedValue([]),
  getOwnedPhotos: vi.fn(),
  setPhotoMeta: vi.fn(),
}));
```

(Replace the Task 6 version of this mock — one `vi.mock` per module.) Import `getOwnedPhotos` and `readPhotoFile`:

```ts
import { getOwnedPhotos } from '@/server/photos/store';
import { readPhotoFile } from '@/server/photos/fs';
```

(The `@/server/photos/fs` mock also needs `readPhotoFile: vi.fn()` — set its default in `beforeEach`: `vi.mocked(readPhotoFile).mockResolvedValue(null);`.)

New test:

```ts
  it('view_photos: strips the marker from the function response and appends image parts', async () => {
    const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', status: 'sent' } as never,
    ]);
    vi.mocked(readPhotoFile).mockResolvedValueOnce(Buffer.from('img'));

    mockStream.mockReturnValueOnce(
      fakeChunkStream([
        {
          candidates: [{
            content: {
              parts: [{ functionCall: { id: 'fc_v', name: 'view_photos', args: { photo_ids: [PID] } } }],
            },
          }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        },
      ]),
    );
    mockStream.mockReturnValueOnce(
      fakeChunkStream([
        {
          candidates: [{ content: { parts: [{ text: 'porównałem' }] } }],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2 },
        },
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'porównaj', recentMessages: [] }),
    );

    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult && toolResult.type === 'tool_result' && toolResult.result).not.toHaveProperty('__viewPhotos');

    // Second LLM call must contain the functionResponse AND the injected image part.
    const secondCall = mockStream.mock.calls[1]![0] as { contents: Array<{ role: string; parts: unknown[] }> };
    const lastContent = secondCall.contents[secondCall.contents.length - 1]!;
    expect(lastContent.role).toBe('user');
    const kinds = lastContent.parts.map((p) => Object.keys(p as object)[0]);
    expect(kinds).toContain('functionResponse');
    expect(kinds).toContain('inlineData');
  });
```

Run: `pnpm test tests/server/agent/loop.test.ts`
Expected: the new test FAILS (`__viewPhotos` leaks into result, no inlineData).

- [ ] **Step 6: Implement the loop injection in `loop.ts`**

Change the context import:

```ts
import { buildInitialContents, buildPhotoParts, buildSystemInstruction } from '@/server/agent/context';
```

Inside the function-call execution block, after `result` is computed (right after the try/catch around `tool.execute`) and BEFORE the audit insert, add — plus a collector declared before the `for (const fc of functionCalls)` loop:

```ts
    // Image parts injected by view_photos this round; appended AFTER all
    // functionResponse parts (Gemini expects the responses to lead the content).
    const injectedPhotoParts: Part[] = [];
```

```ts
      // view_photos marker → replace with real image parts so the audit row and the
      // functionResponse stay small (no base64 in Postgres).
      if (result && typeof result === 'object' && '__viewPhotos' in result) {
        const { __viewPhotos, ...rest } = result as {
          __viewPhotos: { id: string; mime: string }[];
        } & Record<string, unknown>;
        injectedPhotoParts.push(...(await buildPhotoParts(input.userId, __viewPhotos)));
        result = rest;
      }
```

After the `for` loop, before `contents.push({ role: 'user', parts: responseParts })`:

```ts
    if (injectedPhotoParts.length > 0) responseParts.push(...injectedPhotoParts);
```

- [ ] **Step 7: Add the "Photos" section to `src/server/agent/prompts/system.en.md`**

Append after the existing Tools section:

```markdown
## Photos

The user can attach photos to chat messages (equipment, physique/progress, exercise form). They appear as image parts. The preamble's [PHOTOS_INDEX] lists stored photos as `- <id> <date> [<kind>] <note>`.

- React to what is actually visible in a photo — name concrete details, in Polish ("Widzę drążek w futrynie i TRX — to wystarczy na fazę 1.").
- When a photo is worth remembering (equipment overview, physique benchmark, form check), call `set_photo_meta` with a kind (`equipment` | `progress` | `form` | `other`) and a short Polish note so the index stays useful. Record durable observations in the workbook/profile as usual.
- To look at stored photos again (e.g. compare progression months apart), call `view_photos` with ids from [PHOTOS_INDEX]; the images will be attached for you.
- A part reading "[zdjęcie niedostępne]" means the photo file is gone — say so, never guess its contents.
```

- [ ] **Step 8: Add tool labels to `messages/pl.json`** (inside `Chat.toolLabels`, before `"echo"`):

```json
  "view_photos": "Oglądam zdjęcia",
  "set_photo_meta": "Opisuję zdjęcie",
```

- [ ] **Step 9: Run everything**

Run: `pnpm test && pnpm exec tsc --noEmit`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add src/server/agent/tools/photos.ts src/server/agent/tools/index.ts src/server/agent/loop.ts src/server/agent/prompts/system.en.md messages/pl.json tests/server/agent/tools/photos.test.ts tests/server/agent/loop.test.ts
git commit -m "agent: view_photos and set_photo_meta tools with loop image injection"
```

---

### Task 9: Mock LLM photo patterns

**Files:**
- Modify: `src/server/llm/gemini-mock.ts`
- Test: `tests/server/llm/gemini-mock.test.ts` (new)

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import { mockStream } from '@/server/llm/gemini-mock';

async function collectText(params: GenerateContentParameters): Promise<string> {
  const stream = await mockStream(params);
  let text = '';
  for await (const c of stream) {
    for (const p of c.candidates?.[0]?.content?.parts ?? []) {
      if (p.text) text += p.text;
    }
  }
  return text;
}

function userContent(parts: unknown[]) {
  return { role: 'user', parts } as never;
}

describe('gemini-mock photo patterns', () => {
  it('acknowledges image parts in the request', async () => {
    const text = await collectText({
      model: 'm',
      contents: [
        userContent([
          { text: '[Teraz: ...]\n\noto mój sprzęt' },
          { inlineData: { mimeType: 'image/jpeg', data: 'aGk=' } },
        ]),
      ],
    } as never);
    expect(text).toContain('Widzę zdjęcie');
  });

  it('emits a view_photos call on the recall keyword', async () => {
    const stream = await mockStream({
      model: 'm',
      contents: [userContent([{ text: 'porownaj zdjecia z marca' }])],
    } as never);
    const calls: string[] = [];
    for await (const c of stream) {
      for (const p of c.candidates?.[0]?.content?.parts ?? []) {
        if (p.functionCall?.name) calls.push(p.functionCall.name);
      }
    }
    expect(calls).toEqual(['view_photos']);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/server/llm/gemini-mock.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement in `gemini-mock.ts`**

Add a detector next to `hasToolResultInHistory`:

```ts
function requestHasImage(params: GenerateContentParameters): boolean {
  const contents = (params.contents ?? []) as Content[];
  return contents.some((c) =>
    (c.parts ?? []).some((p) => Boolean((p as { inlineData?: unknown }).inlineData)),
  );
}
```

Change `pickChunks` signature to `pickChunks(lastText: string, hasToolResult: boolean, hasImage: boolean)` and update the call in `mockStream`:

```ts
  const chunks = pickChunks(text, hasToolResultInHistory(params), requestHasImage(params));
```

Inside `pickChunks`, add ABOVE the `if (hasToolResult)` block:

```ts
  // Photo recall: emit a view_photos call (fixed fake id — the tool tolerates missing
  // photos, so e2e exercises the chip + round-trip without knowing real ids).
  if ((lower.includes('porownaj zdjecia') || lower.includes('porównaj zdjęcia')) && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: {
                id: 'fc_mock_view_photos',
                name: 'view_photos',
                args: { photo_ids: ['00000000-0000-4000-8000-000000000000'] },
              },
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
      },
    ];
  }

  // A photo rode in with the request: acknowledge it.
  if (hasImage && !hasToolResult) {
    return [
      {
        candidates: [{ content: { parts: [{ text: '[MOCK] Widzę zdjęcie. Wygląda dobrze!' }] } }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
      },
    ];
  }
```

Also update the file's header comment pattern list (add the two new patterns).

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test tests/server/llm/gemini-mock.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/llm/gemini-mock.ts tests/server/llm/gemini-mock.test.ts
git commit -m "test: gemini mock acknowledges images and fakes view_photos recall"
```

---

### Task 10: Client image processing

**Files:**
- Create: `src/ui/chat/photoProcess.ts`
- Test: `tests/ui/chat/photoProcess.test.ts`

- [ ] **Step 1: Write the failing test** (only `fitWithin` is unit-testable — jsdom has no canvas; `processImageFile` is covered by e2e in a real browser)

```ts
import { describe, it, expect } from 'vitest';
import { fitWithin } from '@/ui/chat/photoProcess';

describe('fitWithin', () => {
  it('keeps small images unchanged', () => {
    expect(fitWithin(800, 600, 1536)).toEqual({ width: 800, height: 600 });
  });

  it('scales the longest edge down to maxEdge, preserving aspect', () => {
    expect(fitWithin(4032, 3024, 1536)).toEqual({ width: 1536, height: 1152 });
    expect(fitWithin(3024, 4032, 1536)).toEqual({ width: 1152, height: 1536 });
  });

  it('never returns zero for extreme aspect ratios', () => {
    expect(fitWithin(10000, 2, 1536).height).toBeGreaterThanOrEqual(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/ui/chat/photoProcess.test.ts`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement**

```ts
export type ProcessedPhoto = { blob: Blob; width: number; height: number };

export const MAX_EDGE_PX = 1536;
const JPEG_QUALITY = 0.82;

export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// Decode -> downscale -> JPEG re-encode. The re-encode also strips EXIF (incl. GPS)
// while the browser honors EXIF orientation during decode. Throws Error('decode_failed')
// for formats the browser cannot decode.
export async function processImageFile(file: File, maxEdge = MAX_EDGE_PX): Promise<ProcessedPhoto> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('decode_failed');
  }
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height, maxEdge);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) throw new Error('decode_failed');
    ctx2d.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY),
    );
    if (!blob) throw new Error('decode_failed');
    return { blob, width, height };
  } finally {
    bitmap.close();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test tests/ui/chat/photoProcess.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/chat/photoProcess.ts tests/ui/chat/photoProcess.test.ts
git commit -m "ui: client-side photo downscale to JPEG (strips EXIF)"
```

---

### Task 11: Attachments hook, photo strip, shared composer, wiring

**Files:**
- Create: `src/ui/chat/usePhotoAttachments.ts`
- Create: `src/ui/chat/PhotoStrip.tsx`
- Create: `src/ui/chat/ChatComposer.tsx`
- Modify: `src/ui/chat/chatClient.ts` (ChatItem + ChatRequestBody)
- Modify: `src/ui/chat/useChatStream.ts` (send signature)
- Modify: `src/ui/chat/ChatPanel.tsx`, `src/ui/today/ExerciseChatSheet.tsx` (use ChatComposer)
- Modify: `messages/pl.json` (Chat strings)
- Test: `tests/ui/chat/ChatComposer.test.tsx`

- [ ] **Step 1: Add the Polish strings** to `messages/pl.json` under `Chat` (above `toolLabels`):

```json
  "attachPhoto": "Dodaj zdjęcie",
  "photoAlt": "Zdjęcie przesłane przez użytkownika",
  "photoUnavailable": "Zdjęcie niedostępne",
  "photoTooMany": "Maksymalnie 4 zdjęcia na wiadomość",
  "photoProcessFailed": "Nie udało się przetworzyć zdjęcia",
  "photoUploading": "Przesyłam zdjęcie...",
  "photoRetry": "Ponów",
  "photoRemove": "Usuń zdjęcie",
  "photoPrev": "Poprzednie zdjęcie",
  "photoNext": "Następne zdjęcie",
```

- [ ] **Step 2: Write the failing composer test**

`tests/ui/chat/ChatComposer.test.tsx`:

```tsx
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

vi.mock('@/ui/chat/photoProcess', () => ({
  processImageFile: vi.fn(),
  MAX_EDGE_PX: 1536,
}));

import { processImageFile } from '@/ui/chat/photoProcess';
import { ChatComposer } from '@/ui/chat/ChatComposer';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: vi.fn(() => 'blob:preview'),
    revokeObjectURL: vi.fn(),
  }));
  fetchMock.mockReset();
  vi.mocked(processImageFile).mockReset().mockResolvedValue({
    blob: new Blob(['x'], { type: 'image/jpeg' }),
    width: 10,
    height: 10,
  });
});

function setup(onSend = vi.fn(), busy = false) {
  const onDraftChange = vi.fn();
  render(wrap(
    <ChatComposer draft="" onDraftChange={onDraftChange} busy={busy} onSend={onSend} />,
  ));
  return { onSend, onDraftChange };
}

// fireEvent.change, not userEvent.upload: the input is display-hidden (opened via the
// paperclip button), and userEvent refuses interaction with invisible elements.
async function pickFile() {
  const input = screen.getByLabelText('Dodaj zdjęcie', { selector: 'input' }) as HTMLInputElement;
  const file = new File(['raw'], 'a.jpg', { type: 'image/jpeg' });
  fireEvent.change(input, { target: { files: [file] } });
}

describe('ChatComposer photo attachments', () => {
  it('uploads on pick, shows the thumbnail, enables send for photo-only message', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' }),
    });
    const { onSend } = setup();

    await pickFile();
    expect(await screen.findByAltText('Zdjęcie przesłane przez użytkownika')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/photos', expect.anything()));

    const send = screen.getByRole('button', { name: 'Wyślij' });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);
    expect(onSend).toHaveBeenCalledWith('', ['0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b']);
  });

  it('shows retry state on upload failure and DELETEs on remove', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) }); // upload fails
    setup();
    await pickFile();
    expect(await screen.findByText('Ponów')).toBeInTheDocument();
    // Send must stay disabled: no text, no ready photo.
    expect(screen.getByRole('button', { name: 'Wyślij' })).toBeDisabled();

    await userEvent.click(screen.getByLabelText('Usuń zdjęcie'));
    expect(screen.queryByAltText('Zdjęcie przesłane przez użytkownika')).not.toBeInTheDocument();
  });

  it('shows an alert when a file cannot be processed', async () => {
    vi.mocked(processImageFile).mockRejectedValueOnce(new Error('decode_failed'));
    setup();
    await pickFile();
    expect(await screen.findByRole('alert')).toHaveTextContent('Nie udało się przetworzyć zdjęcia');
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm test tests/ui/chat/ChatComposer.test.tsx`
Expected: FAIL — components missing.

- [ ] **Step 4: Implement `src/ui/chat/usePhotoAttachments.ts`**

```ts
'use client';

import { useRef, useState } from 'react';
import { processImageFile } from './photoProcess';

export const MAX_PHOTOS = 4;

export type Attachment = {
  localId: string;
  previewUrl: string;
  status: 'uploading' | 'ready' | 'error';
  photoId?: string;
  blob: Blob;
  width: number;
  height: number;
};

export type AttachmentError = 'too_many' | 'process_failed';

// Owns the composer's photo attachments: process on add, upload immediately,
// expose ready photo ids for send. Errors surface via onError.
export function usePhotoAttachments(onError: (e: AttachmentError) => void) {
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const seq = useRef(0);
  const count = useRef(0);

  async function uploadOne(localId: string, blob: Blob, width: number, height: number) {
    const fd = new FormData();
    fd.append('file', blob, 'photo.jpg');
    fd.append('width', String(width));
    fd.append('height', String(height));
    let photoId: string | null = null;
    try {
      const resp = await fetch('/api/photos', { method: 'POST', body: fd });
      if (resp.ok) photoId = ((await resp.json()) as { id: string }).id;
    } catch {
      // network failure -> error state below
    }
    setAttachments((prev) =>
      prev.map((a) =>
        a.localId !== localId ? a : photoId ? { ...a, status: 'ready', photoId } : { ...a, status: 'error' },
      ),
    );
  }

  async function addFiles(fileList: Iterable<File>) {
    for (const file of Array.from(fileList)) {
      if (count.current >= MAX_PHOTOS) {
        onError('too_many');
        return;
      }
      count.current += 1;
      let processed;
      try {
        processed = await processImageFile(file);
      } catch {
        count.current -= 1;
        onError('process_failed');
        continue;
      }
      const localId = `att-${seq.current++}`;
      setAttachments((prev) => [
        ...prev,
        {
          localId,
          previewUrl: URL.createObjectURL(processed.blob),
          status: 'uploading',
          blob: processed.blob,
          width: processed.width,
          height: processed.height,
        },
      ]);
      void uploadOne(localId, processed.blob, processed.width, processed.height);
    }
  }

  function remove(localId: string) {
    setAttachments((prev) => {
      const att = prev.find((a) => a.localId === localId);
      if (!att) return prev;
      count.current -= 1;
      URL.revokeObjectURL(att.previewUrl);
      if (att.photoId) void fetch(`/api/photos/${att.photoId}`, { method: 'DELETE' });
      return prev.filter((a) => a.localId !== localId);
    });
  }

  function retry(localId: string) {
    const att = attachments.find((a) => a.localId === localId);
    if (!att || att.status !== 'error') return;
    setAttachments((prev) => prev.map((a) => (a.localId === localId ? { ...a, status: 'uploading' } : a)));
    void uploadOne(localId, att.blob, att.width, att.height);
  }

  function clear() {
    setAttachments((prev) => {
      for (const a of prev) URL.revokeObjectURL(a.previewUrl);
      return [];
    });
    count.current = 0;
  }

  return {
    attachments,
    addFiles,
    remove,
    retry,
    clear,
    uploading: attachments.some((a) => a.status === 'uploading'),
    readyPhotoIds: attachments.flatMap((a) => (a.status === 'ready' && a.photoId ? [a.photoId] : [])),
  };
}
```

- [ ] **Step 5: Implement `src/ui/chat/PhotoStrip.tsx`**

```tsx
'use client';

import { useTranslations } from 'next-intl';
import type { Attachment } from './usePhotoAttachments';

export function PhotoStrip({
  attachments,
  onRemove,
  onRetry,
}: {
  attachments: Attachment[];
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
}) {
  const t = useTranslations('Chat');
  if (attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {attachments.map((a) => (
        <div key={a.localId} className="relative size-16 overflow-hidden rounded-lg border border-neutral-700">
          {/* Local object-URL preview, not the API (the file may still be uploading). */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={a.previewUrl}
            alt={t('photoAlt')}
            className={`size-full object-cover ${a.status !== 'ready' ? 'opacity-50' : ''}`}
          />
          {a.status === 'uploading' && (
            <div className="absolute inset-0 flex items-center justify-center" aria-label={t('photoUploading')}>
              <div className="size-5 animate-spin rounded-full border-2 border-neutral-300 border-t-transparent" />
            </div>
          )}
          {a.status === 'error' && (
            <button
              type="button"
              onClick={() => onRetry(a.localId)}
              className="absolute inset-0 flex items-center justify-center bg-red-950/70 text-[10px] text-red-200"
            >
              {t('photoRetry')}
            </button>
          )}
          <button
            type="button"
            onClick={() => onRemove(a.localId)}
            aria-label={t('photoRemove')}
            className="absolute right-0.5 top-0.5 rounded-full bg-black/70 px-1.5 text-xs text-neutral-200"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
```

- [ ] **Step 6: Implement `src/ui/chat/ChatComposer.tsx`**

```tsx
'use client';

import { useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { PhotoStrip } from './PhotoStrip';
import { usePhotoAttachments, type AttachmentError } from './usePhotoAttachments';

function PaperclipIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-4" aria-hidden>
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48" />
    </svg>
  );
}

// Shared chat composer (ChatPanel + ExerciseChatSheet): text input + photo
// attachments via picker, clipboard paste, and drag-drop.
export function ChatComposer({
  draft,
  onDraftChange,
  busy,
  onSend,
  inputRef,
}: {
  draft: string;
  onDraftChange: (v: string) => void;
  busy: boolean;
  onSend: (message: string, photoIds: string[]) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const t = useTranslations('Chat');
  const [error, setError] = useState<AttachmentError | null>(null);
  const att = usePhotoAttachments(setError);
  const fileRef = useRef<HTMLInputElement>(null);

  const canSend = !busy && !att.uploading && (draft.trim().length > 0 || att.readyPhotoIds.length > 0);

  return (
    <div
      className="flex flex-col gap-2 border-t border-neutral-800 pt-2"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        setError(null);
        void att.addFiles(Array.from(e.dataTransfer.files));
      }}
    >
      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error === 'too_many' ? t('photoTooMany') : t('photoProcessFailed')}
        </p>
      )}
      <PhotoStrip attachments={att.attachments} onRemove={att.remove} onRetry={att.retry} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!canSend) return;
          const ids = att.readyPhotoIds;
          att.clear();
          setError(null);
          onSend(draft, ids);
        }}
        className="flex gap-2"
      >
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          aria-label={t('attachPhoto')}
          onChange={(e) => {
            setError(null);
            if (e.target.files) void att.addFiles(Array.from(e.target.files));
            e.target.value = '';
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="icon"
          disabled={busy}
          aria-label={t('attachPhoto')}
          onClick={() => fileRef.current?.click()}
        >
          <PaperclipIcon />
        </Button>
        <Input
          ref={inputRef}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files);
            if (files.length > 0) {
              e.preventDefault();
              setError(null);
              void att.addFiles(files);
            }
          }}
          placeholder={t('placeholder')}
          disabled={busy}
          className="flex-1"
        />
        <Button type="submit" disabled={!canSend}>
          {t('send')}
        </Button>
      </form>
    </div>
  );
}
```

(If the project's `Button` has no `size="icon"` variant, drop the prop — check `src/components/ui/button.tsx`.)

- [ ] **Step 7: Extend `chatClient.ts` and `useChatStream.ts`**

`chatClient.ts` — user item and body:

```ts
export type ChatItem =
  | { kind: 'user'; text: string; formAnswers?: FormAnswerDisplay[]; exerciseName?: string; photos?: { id: string }[] }
  | { ... unchanged assistant variant ... };

export type ChatRequestBody = {
  message: string;
  formAnswers?: FormAnswerDisplay[];
  photoIds?: string[];
  exerciseContext?: { planItemId: string; exerciseName: string };
};
```

`useChatStream.ts` — `send` gains photos:

```ts
  async function send(message: string, formAnswers?: FormAnswerDisplay[], photoIds?: string[]) {
    if ((!message.trim() && !(photoIds && photoIds.length > 0)) || busy) return;
    setItems((prev) => [
      ...prev,
      {
        kind: 'user',
        text: message,
        formAnswers,
        ...(photoIds && photoIds.length > 0 ? { photos: photoIds.map((id) => ({ id })) } : {}),
      },
      { kind: 'assistant', text: '', toolChips: [] },
    ]);
    setBusy(true);
    try {
      await streamChat(
        { message, formAnswers, ...(photoIds && photoIds.length > 0 ? { photoIds } : {}), ...extraBody },
        (ev) => setItems((prev) => applyEvent(prev, ev)),
      );
    } ...rest unchanged
```

- [ ] **Step 8: Wire into `ChatPanel.tsx`** — replace the whole bottom `<form>...</form>` with:

```tsx
      <ChatComposer
        draft={draft}
        onDraftChange={setDraft}
        busy={busy}
        onSend={(message, photoIds) => {
          setDraft('');
          send(message, undefined, photoIds);
        }}
      />
```

(import `ChatComposer`, drop the now-unused `Input`/`Button` imports.)

- [ ] **Step 9: Wire into `ExerciseChatSheet.tsx`** — replace its bottom `<form>...</form>` with the same block plus `inputRef={inputRef}`; change `inputRef` declaration stays `useRef<HTMLInputElement>(null)`. Drop unused `Input`/`Button` imports. Wrap in a `div` with the existing padding: the composer brings its own `border-t`, so the wrapper is `className="px-4 pb-3"`.

```tsx
        <div className="px-4 pb-3">
          <ChatComposer
            draft={draft}
            onDraftChange={setDraft}
            busy={busy}
            onSend={(message, photoIds) => {
              setDraft('');
              send(message, undefined, photoIds);
            }}
            inputRef={inputRef}
          />
        </div>
```

- [ ] **Step 10: Run the suite**

Run: `pnpm test && pnpm exec tsc --noEmit`
Expected: PASS — including the 3 new composer tests; `ChatPanel.test.tsx` and `ExerciseChatSheet.test.tsx` keep passing (composer renders the same placeholder + send labels).

- [ ] **Step 11: Commit**

```bash
git add src/ui/chat/usePhotoAttachments.ts src/ui/chat/PhotoStrip.tsx src/ui/chat/ChatComposer.tsx src/ui/chat/chatClient.ts src/ui/chat/useChatStream.ts src/ui/chat/ChatPanel.tsx src/ui/today/ExerciseChatSheet.tsx messages/pl.json tests/ui/chat/ChatComposer.test.tsx
git commit -m "ui: shared chat composer with photo attachments (pick, paste, drop)"
```

---

### Task 12: Bubble rendering — PhotoGrid + lightbox + history mapping

**Files:**
- Create: `src/ui/chat/PhotoGrid.tsx`
- Modify: `src/ui/chat/Message.tsx`, `src/ui/chat/ChatThread.tsx`
- Modify: `src/app/(app)/chat/page.tsx` (metadata.photos -> ChatItem)
- Test: `tests/ui/chat/PhotoGrid.test.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { PhotoGrid } from '@/ui/chat/PhotoGrid';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

const P1 = { id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' };
const P2 = { id: '1d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' };

describe('PhotoGrid', () => {
  it('renders thumbnails from the photos API', () => {
    render(wrap(<PhotoGrid photos={[P1, P2]} />));
    const imgs = screen.getAllByAltText('Zdjęcie przesłane przez użytkownika');
    expect(imgs).toHaveLength(2);
    expect(imgs[0]).toHaveAttribute('src', `/api/photos/${P1.id}`);
  });

  it('opens and closes the lightbox', async () => {
    render(wrap(<PhotoGrid photos={[P1]} />));
    await userEvent.click(screen.getByRole('button', { name: 'Zdjęcie przesłane przez użytkownika' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Zamknij' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('navigates between photos in the lightbox', async () => {
    render(wrap(<PhotoGrid photos={[P1, P2]} />));
    await userEvent.click(screen.getAllByRole('button', { name: 'Zdjęcie przesłane przez użytkownika' })[0]!);
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Następne zdjęcie' }));
    expect(screen.getByText('2 / 2')).toBeInTheDocument();
  });

  it('shows a placeholder tile when the image fails to load', () => {
    render(wrap(<PhotoGrid photos={[P1]} />));
    fireEvent.error(screen.getByAltText('Zdjęcie przesłane przez użytkownika'));
    expect(screen.getByText('Zdjęcie niedostępne')).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/ui/chat/PhotoGrid.test.tsx`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement `src/ui/chat/PhotoGrid.tsx`**

```tsx
'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/ui/common/Modal';

// Thumbnails inside a user chat bubble + a Modal lightbox. Thumbnails and the
// full view both hit GET /api/photos/[id] (immutable-cached, so it's one fetch).
export function PhotoGrid({ photos }: { photos: { id: string }[] }) {
  const t = useTranslations('Chat');
  const [open, setOpen] = useState<number | null>(null);
  const [broken, setBroken] = useState<Record<string, boolean>>({});
  if (photos.length === 0) return null;
  const current = open !== null ? photos[open] : undefined;
  const navBtn =
    'rounded border border-neutral-800 px-2 py-1 text-xs text-neutral-400 hover:text-neutral-200';
  return (
    <>
      <div className={photos.length === 1 ? 'mb-1' : 'mb-1 grid grid-cols-2 gap-1'}>
        {photos.map((p, i) =>
          broken[p.id] ? (
            <div
              key={p.id}
              className="flex h-24 items-center justify-center rounded-lg bg-neutral-900 text-xs text-neutral-500"
            >
              {t('photoUnavailable')}
            </div>
          ) : (
            <button
              key={p.id}
              type="button"
              aria-label={t('photoAlt')}
              onClick={() => setOpen(i)}
              className="block"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/api/photos/${p.id}`}
                alt={t('photoAlt')}
                onError={() => setBroken((b) => ({ ...b, [p.id]: true }))}
                className={`rounded-lg object-cover ${photos.length === 1 ? 'max-h-60' : 'h-24 w-full'}`}
              />
            </button>
          ),
        )}
      </div>
      {current && open !== null && (
        <Modal
          ariaLabel={t('photoAlt')}
          onClose={() => setOpen(null)}
          headerTitle={`${open + 1} / ${photos.length}`}
          headerActions={
            photos.length > 1 ? (
              <>
                <button
                  type="button"
                  aria-label={t('photoPrev')}
                  onClick={() => setOpen((open + photos.length - 1) % photos.length)}
                  className={navBtn}
                >
                  &lt;
                </button>
                <button
                  type="button"
                  aria-label={t('photoNext')}
                  onClick={() => setOpen((open + 1) % photos.length)}
                  className={navBtn}
                >
                  &gt;
                </button>
              </>
            ) : undefined
          }
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/photos/${current.id}`} alt={t('photoAlt')} className="max-h-[70vh] w-full object-contain" />
        </Modal>
      )}
    </>
  );
}
```

- [ ] **Step 4: Wire into `Message.tsx` and `ChatThread.tsx`**

`Message.tsx`: add `photos` to props —

```ts
  photos?: { id: string }[];
```

(add `photos,` to the destructured params and `import { PhotoGrid } from './PhotoGrid';`). Render right before the formAnswers/text branch (inside the bubble, after the exercise pill):

```tsx
        {isUser && photos && photos.length > 0 && <PhotoGrid photos={photos} />}
```

`ChatThread.tsx`: pass it on the user branch —

```tsx
          <Message
            key={i}
            role="user"
            text={it.text}
            formAnswers={it.formAnswers}
            exerciseName={it.exerciseName}
            photos={it.photos}
          />
```

- [ ] **Step 5: Map history in `src/app/(app)/chat/page.tsx`**

Extend the metadata cast and the user mapping:

```ts
    const md = m.metadata as {
      form?: StructuredForm;
      citations?: Citation[];
      formAnswers?: FormAnswerDisplay[];
      exerciseContext?: { exerciseName: string };
      photos?: { id: string }[];
    } | null;
    if (m.role === 'user') {
      return {
        kind: 'user' as const,
        text: m.content,
        ...(md?.formAnswers ? { formAnswers: md.formAnswers } : {}),
        ...(md?.exerciseContext ? { exerciseName: md.exerciseContext.exerciseName } : {}),
        ...(md?.photos ? { photos: md.photos.map((p) => ({ id: p.id })) } : {}),
      };
    }
```

- [ ] **Step 6: Run the suite**

Run: `pnpm test && pnpm exec tsc --noEmit && pnpm lint`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/ui/chat/PhotoGrid.tsx src/ui/chat/Message.tsx src/ui/chat/ChatThread.tsx "src/app/(app)/chat/page.tsx" tests/ui/chat/PhotoGrid.test.tsx
git commit -m "ui: photo grid in chat bubbles with modal lightbox"
```

---

### Task 13: e2e walkthrough

**Files:**
- Create: `e2e/photos.spec.ts`

Pre-req: dev stack running (`pnpm dev:up`) with `LLM_MOCK=true` in `.env.local` (per CLAUDE.md: recreate the app container if the flag changed — `docker compose -f compose.dev.yml up -d app`).

- [ ] **Step 1: Write the spec**

```ts
import { test, expect, type Page } from '@playwright/test';

// Photo attachment walkthrough. Requires AUTH_DEV_LOGIN=true and LLM_MOCK=true.
// The mock replies "[MOCK] Widzę zdjęcie..." whenever the request carries an image part,
// and fakes a view_photos call on the "porownaj zdjecia" keyword.

async function devLogin(page: Page, label: string): Promise<void> {
  const email = `pw-${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;
  await page.goto(`/api/dev/login?email=${encodeURIComponent(email)}`);
  await expect(page).toHaveURL(/\/chat$/);
}

function chatSendButton(page: Page) {
  return page.locator('form button[type="submit"]:has-text("Wyślij")');
}

// Minimal valid 1x1 JPEG (decodable by the browser's createImageBitmap).
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==',
  'base64',
);

async function attachTinyJpeg(page: Page) {
  await page.locator('input[type="file"]').setInputFiles({
    name: 'test.jpg',
    mimeType: 'image/jpeg',
    buffer: TINY_JPEG,
  });
  // Wait for upload to finish: send button becomes enabled (photo-only message is valid).
  await expect(chatSendButton(page)).toBeEnabled({ timeout: 15_000 });
}

test.describe('chat photos', () => {
  test('upload, send, bubble renders the photo, mock acknowledges it', async ({ page }) => {
    await devLogin(page, 'photo-send');
    await attachTinyJpeg(page);

    // Thumbnail strip preview is visible before sending.
    await expect(page.getByAltText('Zdjęcie przesłane przez użytkownika').first()).toBeVisible();

    await page.getByPlaceholder('Napisz wiadomość...').fill('oto mój sprzęt');
    await chatSendButton(page).click();

    await expect(page.getByText('[MOCK] Widzę zdjęcie. Wygląda dobrze!')).toBeVisible({ timeout: 15_000 });
    // The bubble thumbnail is served from the photos API.
    await expect(page.locator('img[src^="/api/photos/"]').first()).toBeVisible();
  });

  test('draft can be removed before sending', async ({ page }) => {
    await devLogin(page, 'photo-remove');
    await attachTinyJpeg(page);
    await page.getByLabel('Usuń zdjęcie').click();
    await expect(page.getByAltText('Zdjęcie przesłane przez użytkownika')).toHaveCount(0);
    await expect(chatSendButton(page)).toBeDisabled();
  });

  test('lightbox opens from a sent photo and closes', async ({ page }) => {
    await devLogin(page, 'photo-lightbox');
    await attachTinyJpeg(page);
    await chatSendButton(page).click();
    await expect(page.getByText('[MOCK] Widzę zdjęcie. Wygląda dobrze!')).toBeVisible({ timeout: 15_000 });

    await page.locator('img[src^="/api/photos/"]').first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('button', { name: 'Zamknij' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('recall keyword triggers the view_photos tool chip', async ({ page }) => {
    await devLogin(page, 'photo-recall');
    await page.getByPlaceholder('Napisz wiadomość...').fill('porownaj zdjecia z zeszłego miesiąca');
    await chatSendButton(page).click();

    await expect(page.getByText('Oglądam zdjęcia')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });
  });
});
```

- [ ] **Step 2: Run e2e**

Run: `pnpm test:e2e e2e/photos.spec.ts`
Expected: 4 tests PASS. (Per CLAUDE.md, the first run after an app-container recreate can flake on cold compile — rerun once before investigating.)

- [ ] **Step 3: Commit**

```bash
git add e2e/photos.spec.ts
git commit -m "test: e2e walkthrough for chat photo attachments"
```

---

### Task 14: Docs + final verification

**Files:**
- Modify: `CLAUDE.md`

- [ ] **Step 1: Update CLAUDE.md**

1. In the "Where things live" tree, after the `exercises/` line, add:

```
│   ├── photos/                       # chat photo library: mime sniffing, fs storage, drizzle store
```

2. In "Testing without real auth or real Gemini", extend the `LLM_MOCK` pattern list sentence with: `an image part in the request → "[MOCK] Widzę zdjęcie..."` and `` `porownaj zdjecia` → fake `view_photos` call ``.

- [ ] **Step 2: Full verification**

Run, in order:

```bash
pnpm test
pnpm exec tsc --noEmit
pnpm lint
pnpm build
```

Expected: all PASS/clean. Then (stack running, LLM_MOCK=true): `pnpm test:e2e` — all suites green including the new photos spec.

- [ ] **Step 3: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: photo library module + mock photo patterns in CLAUDE.md"
```

- [ ] **Step 4: Code review (required by user's global CLAUDE.md)**

Run the `/code-review` skill on the full feature diff (`git diff <commit-before-task-1>..HEAD`), medium effort minimum — this feature touches API surface and the agent loop, so high effort is appropriate. Fix critical/major findings, re-run tests, re-review until clean.

---

## Spec coverage map (self-review)

| Spec section | Task(s) |
|---|---|
| photos table + statuses | 1, 4 |
| File storage + confinement | 3 |
| POST/GET/DELETE routes, magic bytes, reap | 2, 5 |
| Chat route photoIds, draft→sent, metadata, empty message | 7 |
| Client downscale/EXIF | 10 |
| Composer UX (pick/paste/drop, strip, retry, limits, send gating) | 11 |
| Bubble grid + lightbox + history reload + missing-file tile | 12 |
| Context inlineData + history window + placeholder + PHOTOS_INDEX | 6 |
| view_photos / set_photo_meta + loop injection + system prompt | 8 |
| Jobs get tools for free | 8 (registration is global — nothing extra) |
| Mock LLM patterns | 9 |
| e2e | 13 |
| Polish strings, toolLabels | 8, 11 |
| Out of scope items | not implemented anywhere (verified) |
