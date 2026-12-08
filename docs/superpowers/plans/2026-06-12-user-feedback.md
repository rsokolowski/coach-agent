# User Feedback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A floating feedback button on every app screen that submits text + URL + viewport + a DOM screenshot to a new `feedback` DB table, plus a minimal CLI pull script for later processing.

**Architecture:** Client component (`FeedbackButton`) in the app shell opens the existing `Modal`; on submit it closes the modal, captures the page with `modern-screenshot`, and POSTs multipart form data to `/api/feedback`, which stores everything (screenshot as `bytea`) via a thin store module. `scripts/feedback.ts` lists/marks items using raw `pg` like the other one-off scripts.

**Tech Stack:** Next.js 16 App Router, Drizzle (Postgres `bytea` via `customType`), `modern-screenshot`, Vitest + Testing Library, Playwright.

**Spec:** `docs/superpowers/specs/2026-06-12-user-feedback-design.md`. Two deliberate divergences from the spec text, both following existing codebase patterns: (1) the dialog reuses `src/ui/common/Modal.tsx` instead of adding a shadcn dialog; (2) the API validates `FormData` fields manually like `src/app/api/photos/route.ts` does — zod buys nothing for multipart fields.

**Worktree note:** Work happens in the `worktree-feedback` worktree. e2e (Task 8) needs the dev stack to serve THIS worktree's code: stop any stack started from the main checkout first, then `pnpm dev:up` here. `.env.local` must have `LLM_MOCK=true` (per CLAUDE.md gotchas) — copy it from the main checkout if the worktree lacks it (`cp <repo>/.env.local .`).

---

### Task 1: Add the `modern-screenshot` dependency

**Files:**
- Modify: `package.json` (dependency)

- [ ] **Step 1: Install**

Run: `pnpm add modern-screenshot`
Expected: resolves to ^4.x, lockfile updated.

- [ ] **Step 2: Sanity-check the import surface**

Run: `node -e "import('modern-screenshot').then(m => console.log(typeof m.domToBlob))"`
Expected: `function`

- [ ] **Step 3: Commit**

```bash
git add package.json pnpm-lock.yaml
git commit -m "chore: add modern-screenshot for feedback screenshots"
```

---

### Task 2: `feedback` table + migration

**Files:**
- Modify: `src/server/db/schema.ts`
- Create: `drizzle/00XX_*.sql` (generated)

- [ ] **Step 1: Add the table to the schema**

In `src/server/db/schema.ts`: add `customType` to the existing `drizzle-orm/pg-core` import list, then append at the end of the file:

```ts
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
```

- [ ] **Step 2: Generate and inspect the migration**

Run: `pnpm db:generate`
Expected: a new `drizzle/00XX_*.sql` containing `CREATE TABLE "feedback"` with a `"screenshot" bytea` column, the FK to `"user"` with `ON DELETE cascade`, and the status/created index. Read the SQL; if it touches any other table, stop and investigate.

- [ ] **Step 3: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add src/server/db/schema.ts drizzle/
git commit -m "db: feedback table with bytea screenshot"
```

---

### Task 3: API — store module + `POST /api/feedback`

**Files:**
- Create: `src/server/feedback/store.ts`
- Create: `src/app/api/feedback/route.ts`
- Test: `tests/app/api/feedback-route.test.ts`

- [ ] **Step 1: Write the failing route tests**

Create `tests/app/api/feedback-route.test.ts`:

```ts
// @vitest-environment node
// Route handlers parse multipart bodies via undici's Request.formData(); jsdom's
// fetch shim hangs on a FormData-derived body, so this file runs in the node env.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/feedback/store', () => ({ insertFeedback: vi.fn() }));
vi.mock('@/server/log', () => ({ log: { warn: vi.fn() } }));

import { auth } from '@/server/auth';
import { insertFeedback } from '@/server/feedback/store';
import { POST } from '@/app/api/feedback/route';

// Minimal valid PNG magic bytes for the sniffer.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

function feedbackRequest(opts: {
  text?: string;
  screenshot?: Buffer;
  screenshotName?: string;
} = {}): Request {
  const fd = new FormData();
  if (opts.text !== undefined) fd.append('text', opts.text);
  fd.append('url', '/today?x=1');
  fd.append('viewport', '390x844');
  if (opts.screenshot) {
    fd.append('screenshot', new Blob([new Uint8Array(opts.screenshot)]), opts.screenshotName ?? 'screenshot.png');
  }
  return new Request('http://test/api/feedback', {
    method: 'POST',
    body: fd,
    headers: { 'user-agent': 'test-agent' },
  });
}

beforeEach(() => {
  vi.mocked(auth).mockReset().mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(insertFeedback).mockReset().mockResolvedValue('f-1');
});

describe('POST /api/feedback', () => {
  it('401 when unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await POST(feedbackRequest({ text: 'x' }))).status).toBe(401);
    expect(insertFeedback).not.toHaveBeenCalled();
  });

  it('400 when text is missing or blank', async () => {
    expect((await POST(feedbackRequest())).status).toBe(400);
    expect((await POST(feedbackRequest({ text: '   ' }))).status).toBe(400);
    expect(insertFeedback).not.toHaveBeenCalled();
  });

  it('400 when the body is not multipart', async () => {
    const req = new Request('http://test/api/feedback', { method: 'POST', body: 'nope' });
    expect((await POST(req)).status).toBe(400);
  });

  it('413 when content-length exceeds the cap', async () => {
    const req = new Request('http://test/api/feedback', {
      method: 'POST',
      body: 'x',
      headers: { 'content-length': String(20 * 1024 * 1024) },
    });
    expect((await POST(req)).status).toBe(413);
  });

  it('201 with screenshot: stores trimmed text, metadata, and PNG bytes', async () => {
    const res = await POST(feedbackRequest({ text: '  za mały przycisk  ', screenshot: PNG }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: 'f-1' });
    expect(insertFeedback).toHaveBeenCalledWith({
      userId: 'u1',
      text: 'za mały przycisk',
      url: '/today?x=1',
      viewport: '390x844',
      userAgent: 'test-agent',
      screenshot: expect.any(Buffer),
    });
  });

  it('201 without screenshot: stores null', async () => {
    const res = await POST(feedbackRequest({ text: 'bez zrzutu' }));
    expect(res.status).toBe(201);
    expect(vi.mocked(insertFeedback).mock.calls[0]?.[0]?.screenshot).toBeNull();
  });

  it('201 with a non-PNG screenshot: drops the image, keeps the feedback', async () => {
    const res = await POST(feedbackRequest({ text: 'zły obrazek', screenshot: Buffer.from('not a png') }));
    expect(res.status).toBe(201);
    expect(vi.mocked(insertFeedback).mock.calls[0]?.[0]?.screenshot).toBeNull();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/app/api/feedback-route.test.ts`
Expected: FAIL — cannot resolve `@/app/api/feedback/route` / `@/server/feedback/store`.

- [ ] **Step 3: Implement the store**

Create `src/server/feedback/store.ts`:

```ts
import { db } from '@/server/db/client';
import { feedback } from '@/server/db/schema';

export async function insertFeedback(input: {
  userId: string;
  text: string;
  url: string;
  viewport: string;
  userAgent: string;
  screenshot: Buffer | null;
}): Promise<string> {
  const [row] = await db.insert(feedback).values(input).returning({ id: feedback.id });
  if (!row) throw new Error('feedback insert returned no row');
  return row.id;
}
```

- [ ] **Step 4: Implement the route**

Create `src/app/api/feedback/route.ts`:

```ts
import { auth } from '@/server/auth';
import { insertFeedback } from '@/server/feedback/store';
import { sniffImageMime } from '@/server/photos/validate';
import { jsonError } from '@/lib/api-errors';
import { log } from '@/server/log';

export const runtime = 'nodejs';

const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;

function str(v: FormDataEntryValue | null): string {
  return typeof v === 'string' ? v : '';
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;

  // req.formData() buffers the whole body; reject oversized requests from the header
  // first (same pattern as /api/photos).
  const contentLength = Number(req.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_SCREENSHOT_BYTES + 64 * 1024) {
    return jsonError(413, 'payload too large', { code: 'too_large' });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonError(400, 'expected multipart form data', { code: 'bad_form' });
  }

  const text = str(form.get('text')).trim();
  if (!text) return jsonError(400, 'text is required', { code: 'missing_text' });

  // The screenshot is best-effort context — a bad image must never lose the text.
  let screenshot: Buffer | null = null;
  const shot = form.get('screenshot');
  if (shot instanceof Blob && shot.size > 0 && shot.size <= MAX_SCREENSHOT_BYTES) {
    const data = Buffer.from(await shot.arrayBuffer());
    if (sniffImageMime(data) === 'image/png') {
      screenshot = data;
    } else {
      log.warn({ userId, bytes: data.byteLength }, 'feedback screenshot dropped: not a png');
    }
  }

  const id = await insertFeedback({
    userId,
    text,
    url: str(form.get('url')).slice(0, 2000),
    viewport: str(form.get('viewport')).slice(0, 32),
    userAgent: req.headers.get('user-agent') ?? '',
    screenshot,
  });
  return Response.json({ id }, { status: 201 });
}
```

Note: `sniffImageMime` already exists in `src/server/photos/validate.ts` — verify it recognises PNG magic bytes (it does for the photos route); do not duplicate it.

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/app/api/feedback-route.test.ts`
Expected: all 7 PASS.

- [ ] **Step 6: Typecheck and commit**

Run: `pnpm exec tsc --noEmit` — expected clean.

```bash
git add src/server/feedback/ src/app/api/feedback/ tests/app/api/feedback-route.test.ts
git commit -m "feat: POST /api/feedback stores text + metadata + screenshot"
```

---

### Task 4: Polish strings

**Files:**
- Modify: `messages/pl.json`

- [ ] **Step 1: Add the `Feedback` namespace**

Add a top-level namespace (alphabetical placement is not required; put it after `Chat`):

```json
"Feedback": {
  "buttonLabel": "Zgłoś uwagę",
  "title": "Twoja opinia",
  "placeholder": "Opisz problem lub pomysł...",
  "send": "Wyślij",
  "thanks": "Dziękujemy za opinię!",
  "error": "Nie udało się wysłać. Spróbuj ponownie."
}
```

- [ ] **Step 2: Commit**

```bash
git add messages/pl.json
git commit -m "i18n: feedback dialog strings"
```

---

### Task 5: `FeedbackButton` component

**Files:**
- Create: `src/ui/feedback/FeedbackButton.tsx`
- Test: `tests/ui/feedback/FeedbackButton.test.tsx`

- [ ] **Step 1: Write the failing component tests**

Create `tests/ui/feedback/FeedbackButton.test.tsx`:

```tsx
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

vi.mock('modern-screenshot', () => ({ domToBlob: vi.fn() }));

import { domToBlob } from 'modern-screenshot';
import { FeedbackButton } from '@/ui/feedback/FeedbackButton';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

const t = messages.Feedback;

function openAndType(text: string) {
  fireEvent.click(screen.getByRole('button', { name: t.buttonLabel }));
  fireEvent.change(screen.getByPlaceholderText(t.placeholder), { target: { value: text } });
}

afterEach(() => vi.unstubAllGlobals());

describe('FeedbackButton', () => {
  it('renders the floating button; dialog opens on click and closes on Zamknij', () => {
    render(wrap(<FeedbackButton />));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: t.buttonLabel }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('submits text + metadata + screenshot, closes the dialog, shows thanks', async () => {
    const blob = new Blob(['png'], { type: 'image/png' });
    vi.mocked(domToBlob).mockResolvedValue(blob);
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    render(wrap(<FeedbackButton />));
    openAndType('za mały przycisk');
    fireEvent.click(screen.getByRole('button', { name: t.send }));

    // The dialog closes BEFORE capture so it is not in the screenshot.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await waitFor(() => expect(screen.getByText(t.thanks)).toBeInTheDocument());
    const fd = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(fetchMock).toHaveBeenCalledWith('/api/feedback', expect.objectContaining({ method: 'POST' }));
    expect(fd.get('text')).toBe('za mały przycisk');
    expect(typeof fd.get('url')).toBe('string');
    expect(String(fd.get('viewport'))).toMatch(/^\d+x\d+$/);
    expect(fd.get('screenshot')).toBeInstanceOf(Blob);
  });

  it('still submits (screenshot omitted) when capture fails', async () => {
    vi.mocked(domToBlob).mockRejectedValue(new Error('boom'));
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    render(wrap(<FeedbackButton />));
    openAndType('bez zrzutu');
    fireEvent.click(screen.getByRole('button', { name: t.send }));

    await waitFor(() => expect(screen.getByText(t.thanks)).toBeInTheDocument());
    const fd = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(fd.get('screenshot')).toBeNull();
  });

  it('on POST failure reopens the dialog with the text preserved and an error', async () => {
    vi.mocked(domToBlob).mockResolvedValue(new Blob(['png']));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })));

    render(wrap(<FeedbackButton />));
    openAndType('utracone?');
    fireEvent.click(screen.getByRole('button', { name: t.send }));

    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    expect(screen.getByText(t.error)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(t.placeholder)).toHaveValue('utracone?');
  });
});
```

Note on jsdom: `requestAnimationFrame` exists in jsdom; no stubbing needed.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/ui/feedback/FeedbackButton.test.tsx`
Expected: FAIL — cannot resolve `@/ui/feedback/FeedbackButton`.

- [ ] **Step 3: Implement the component**

Create `src/ui/feedback/FeedbackButton.tsx`:

```tsx
'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { domToBlob } from 'modern-screenshot';
import { Modal } from '@/ui/common/Modal';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

// Two RAFs so the closed dialog is actually painted out before capture.
const nextPaint = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

export function FeedbackButton() {
  const t = useTranslations('Feedback');
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [phase, setPhase] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');

  async function submit() {
    const message = text.trim();
    if (!message || phase === 'sending') return;
    setPhase('sending');
    setOpen(false); // the screenshot must not contain the form
    await nextPaint();

    let screenshot: Blob | null = null;
    try {
      screenshot = await domToBlob(document.body, { type: 'image/png' });
    } catch {
      // non-fatal: feedback still submits without the image
    }

    const fd = new FormData();
    fd.append('text', message);
    fd.append('url', window.location.pathname + window.location.search);
    fd.append('viewport', `${window.innerWidth}x${window.innerHeight}`);
    if (screenshot) fd.append('screenshot', screenshot, 'screenshot.png');

    try {
      const res = await fetch('/api/feedback', { method: 'POST', body: fd });
      if (!res.ok) throw new Error(String(res.status));
      setText('');
      setPhase('sent');
      setTimeout(() => setPhase('idle'), 3000);
    } catch {
      setPhase('error');
      setOpen(true); // reopen with the text preserved so the user can retry
    }
  }

  return (
    <>
      <button
        type="button"
        aria-label={t('buttonLabel')}
        onClick={() => setOpen(true)}
        className="fixed bottom-20 right-4 z-40 flex h-10 w-10 items-center justify-center rounded-full border border-neutral-700 bg-neutral-900/90 text-neutral-400 shadow-lg hover:text-neutral-200"
      >
        <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M8 10h8M8 14h5M21 12a8.96 8.96 0 0 1-9 9 8.96 8.96 0 0 1-4.2-1L3 21l1-4.8A8.96 8.96 0 0 1 3 12a9 9 0 1 1 18 0Z"
          />
        </svg>
      </button>
      {phase === 'sent' && (
        <div className="fixed bottom-32 right-4 z-40 rounded border border-neutral-700 bg-neutral-900 px-3 py-2 text-xs text-neutral-200">
          {t('thanks')}
        </div>
      )}
      {open && (
        <Modal ariaLabel={t('title')} headerTitle={t('title')} onClose={() => setOpen(false)}>
          {phase === 'error' && <p className="text-xs text-red-400">{t('error')}</p>}
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('placeholder')}
            rows={4}
          />
          <Button onClick={submit} disabled={!text.trim()}>
            {t('send')}
          </Button>
        </Modal>
      )}
    </>
  );
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/ui/feedback/FeedbackButton.test.tsx`
Expected: all 4 PASS.

- [ ] **Step 5: Typecheck and commit**

Run: `pnpm exec tsc --noEmit` — expected clean.

```bash
git add src/ui/feedback/ tests/ui/feedback/
git commit -m "ui: feedback dialog with DOM screenshot capture"
```

---

### Task 6: Mount in the app shell

**Files:**
- Modify: `src/app/(app)/layout.tsx`

- [ ] **Step 1: Render the button in the shell**

In `src/app/(app)/layout.tsx`, import and render it next to `BottomNav`:

```tsx
import { FeedbackButton } from '@/ui/feedback/FeedbackButton';
```

```tsx
return (
  <div className="min-h-screen bg-neutral-950 text-neutral-100 pb-16">
    <main className="max-w-2xl mx-auto px-4 py-6">{children}</main>
    <FeedbackButton />
    <BottomNav unreadProactive={unread} />
  </div>
);
```

- [ ] **Step 2: Verify the build accepts a client component in the server layout**

Run: `pnpm exec tsc --noEmit` — expected clean.
Run: `pnpm test` — expected: full suite passes (no regressions).

- [ ] **Step 3: Commit**

```bash
git add "src/app/(app)/layout.tsx"
git commit -m "ui: mount feedback button in the app shell"
```

---

### Task 7: Pull script

**Files:**
- Create: `scripts/feedback.ts`
- Modify: `package.json` (scripts)

No unit test — one-off operational scripts in this repo (`requeue-no-video.ts`, `migrate.ts`) aren't unit-tested; Step 3 verifies manually against the dev DB.

- [ ] **Step 1: Write the script**

Create `scripts/feedback.ts` (raw `pg`, same style as `scripts/requeue-no-video.ts`; remember the dotenv caveat — `.env.local` is NOT auto-loaded, pass `DATABASE_URL` explicitly from the host):

```ts
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';

// Minimal feedback puller (spec: "Pull script"). Usage:
//   pnpm feedback            list status='new' items, dump screenshots to tmp
//   pnpm feedback --all      include processed items
//   pnpm feedback:done <id...>   mark items processed
async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: url, max: 1 });
  const args = process.argv.slice(2);

  if (args[0] === 'done') {
    const ids = args.slice(1);
    if (ids.length === 0) throw new Error('usage: pnpm feedback:done <id...>');
    const res = await pool.query(
      `UPDATE feedback SET status = 'processed' WHERE id = ANY($1::uuid[]) RETURNING id`,
      [ids],
    );
    console.log(`marked ${res.rowCount ?? 0} item(s) processed`);
  } else {
    const all = args.includes('--all');
    const res = await pool.query(
      `SELECT f.id, f.text, f.url, f.viewport, f.user_agent, f.status, f.created_at,
              u.email, octet_length(f.screenshot) AS screenshot_bytes, f.screenshot
       FROM feedback f JOIN "user" u ON u.id = f.user_id
       ${all ? '' : `WHERE f.status = 'new'`}
       ORDER BY f.created_at ASC`,
    );
    const outDir = join(tmpdir(), 'fitness-feedback');
    mkdirSync(outDir, { recursive: true });
    for (const r of res.rows) {
      console.log(`--- ${r.id} [${r.status}]`);
      console.log(`date: ${r.created_at.toISOString()}  user: ${r.email}`);
      console.log(`url: ${r.url}  viewport: ${r.viewport}`);
      console.log(`ua: ${r.user_agent}`);
      if (r.screenshot) {
        const file = join(outDir, `${r.id}.png`);
        writeFileSync(file, r.screenshot);
        console.log(`screenshot: ${file} (${r.screenshot_bytes} bytes)`);
      } else {
        console.log('screenshot: none');
      }
      console.log(`text:\n${r.text}\n`);
    }
    console.log(`${res.rowCount ?? 0} item(s)`);
  }
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

- [ ] **Step 2: Add pnpm scripts**

In `package.json` `scripts`, after `"db:migrate"`:

```json
"feedback": "tsx scripts/feedback.ts",
"feedback:done": "tsx scripts/feedback.ts done",
```

- [ ] **Step 3: Verify against the dev DB**

With the dev stack up (`pnpm dev:up`):

```bash
DATABASE_URL=postgres://app:dev@localhost:15432/fitness pnpm feedback
```

Expected: `0 item(s)` (or lists rows if Task 8's e2e already ran). If rows exist, also verify `feedback:done <id>` flips one to processed and it disappears from the default listing.

- [ ] **Step 4: Commit**

```bash
git add scripts/feedback.ts package.json
git commit -m "chore: feedback pull script (pnpm feedback / feedback:done)"
```

---

### Task 8: e2e test

**Files:**
- Create: `e2e/feedback.spec.ts`

- [ ] **Step 1: Ensure the dev stack serves this worktree**

From the worktree root: confirm `.env.local` exists with `LLM_MOCK=true` and the `pw-admin@example.test` admin entry (copy from the main checkout if missing). If a dev stack from the main checkout is running, stop it there first (`docker compose -f compose.dev.yml down` in `<repo>`), then here:

Run: `pnpm dev:up`
Expected: app healthy on :3000 (`curl -s localhost:3000/api/health`). The `--build` in `dev:up` picks up the new `modern-screenshot` dependency.

- [ ] **Step 2: Write the e2e test**

Create `e2e/feedback.spec.ts` (devLogin helper copied from `e2e/photos.spec.ts` — the two spec files already duplicate it):

```ts
import { test, expect, type Page } from '@playwright/test';

async function devLogin(page: Page, label: string): Promise<void> {
  const email = `pw-${label}-${Date.now()}@example.test`;
  await page.goto(`/api/dev/login?email=${encodeURIComponent(email)}`);
}

test('feedback: floating button submits text with a screenshot', async ({ page }) => {
  await devLogin(page, 'feedback');
  await page.goto('/today');

  await page.getByRole('button', { name: 'Zgłoś uwagę' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('Opisz problem lub pomysł...').fill('Testowa uwaga z e2e');

  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/feedback') && r.request().method() === 'POST'),
    dialog.getByRole('button', { name: 'Wyślij' }).click(),
  ]);
  expect(resp.status()).toBe(201);

  // Real-browser capture ran; the dialog is gone and the thanks toast shows.
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByText('Dziękujemy za opinię!')).toBeVisible();
});
```

- [ ] **Step 3: Run it**

Run: `pnpm exec playwright test e2e/feedback.spec.ts`
Expected: PASS. Then verify the screenshot actually landed:

```bash
DATABASE_URL=postgres://app:dev@localhost:15432/fitness pnpm feedback
```

Expected: one item, `screenshot: /tmp/fitness-feedback/<id>.png` with a plausible byte count (>10 KB). Open the PNG and eyeball that it shows the /today page WITHOUT the feedback dialog.

- [ ] **Step 4: Commit**

```bash
git add e2e/feedback.spec.ts
git commit -m "test: e2e feedback submission with screenshot"
```

---

### Task 9: Final verification

- [ ] **Step 1: Full checks**

```bash
pnpm exec tsc --noEmit && pnpm lint && pnpm test && pnpm build
```

Expected: all clean/passing.

- [ ] **Step 2: Full e2e**

Run: `pnpm test:e2e`
Expected: all specs pass (first run after a container recreate can flake on session-review timing — rerun once before investigating, per CLAUDE.md).

- [ ] **Step 3: Code review**

Run `/code-review` (medium effort) on the branch diff per global CLAUDE.md; fix critical/major findings, re-run tests after fixes.
