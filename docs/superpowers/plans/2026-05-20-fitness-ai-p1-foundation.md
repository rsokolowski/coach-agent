# Fitness AI — P1: Foundation + chat shell

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the Next.js + Postgres + Drizzle + NextAuth + i18n foundation, plus a chat page where the user (logged in with Google) can stream a Polish conversation with a Gemini 3.5 Flash agent (medium thinking enabled). The agent has a single no-op `echo` tool to prove the tool-calling loop works end-to-end. No real coaching memory yet — that's P2.

**Architecture:** Single Next.js process (App Router) serves UI and API. Postgres for storage (via Drizzle). NextAuth.js handles Google OAuth. The agent loop is a TypeScript async generator that calls Google's `@google/genai` SDK directly, streams events to the client over Server-Sent Events. Structured forms are emitted by the agent as a ```` ```form ``` ```` fenced block in its final message and rendered by the client.

**Tech Stack:**
- Next.js 15 (App Router), React, TypeScript (strict)
- Tailwind v4 + shadcn/ui
- next-intl (locale: `pl` only)
- PostgreSQL 16 + Drizzle ORM + drizzle-kit
- NextAuth.js v5 (Auth.js) with `@auth/drizzle-adapter`, Google provider
- `@google/genai` SDK direct → **Gemini 3.5 Flash with medium thinking** (`thinkingBudget = 8192`)
- `pino` for structured logging, `zod` for validation
- pnpm, Vitest 3 + @testing-library/react

**Spec reference:** `docs/superpowers/specs/2026-05-20-fitness-ai-design.md` (sections 3, 4, 6, 7, 8.1, 8.8, 8.9, 9, 10).

**LLM provider note:** Gemini 3.5 Flash GA'd 2026-05-19 (the day before this plan). Code patterns here follow the well-documented 2.5 conventions for `thinkingConfig`, function calling, and streaming — these have been stable across the 2.x series, but please verify on first run:
- Model ID: `gemini-3.5-flash` (confirm against [Google's model catalog](https://ai.google.dev/gemini-api/docs/models))
- Pricing per Mtok (confirm against [Google's pricing page](https://ai.google.dev/pricing))
- `thinkingConfig.thinkingBudget` range (was 0–24576 for 2.5 Flash; -1 = dynamic)

**Pre-flight:** Phase 1 will need `pnpm` (`corepack enable && corepack prepare pnpm@latest --activate`), Docker installed, and Google OAuth credentials. Set up a Google Cloud project with OAuth consent screen + Web Client ID; add `http://localhost:3000/api/auth/callback/google` as the redirect URI. Also get a Gemini API key from [ai.google.dev](https://ai.google.dev) — separate from your OAuth credentials.

---

## File structure (what P1 creates)

```
fitness-ai/
├── .env.example
├── .gitignore
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── next.config.ts
├── tailwind.config.ts
├── postcss.config.mjs
├── components.json                # shadcn config
├── drizzle.config.ts
├── vitest.config.ts
├── compose.dev.yml
├── messages/
│   └── pl.json
├── drizzle/                       # generated SQL migrations
│   └── 0000_initial.sql
├── scripts/
│   └── migrate.ts
└── src/
    ├── i18n.ts                    # next-intl config
    ├── middleware.ts              # auth gate
    ├── app/
    │   ├── globals.css
    │   ├── layout.tsx
    │   ├── (auth)/login/page.tsx
    │   ├── (app)/
    │   │   ├── layout.tsx
    │   │   ├── today/page.tsx
    │   │   ├── plan/page.tsx
    │   │   ├── charts/page.tsx
    │   │   ├── workbook/page.tsx
    │   │   ├── kb/page.tsx
    │   │   └── chat/page.tsx
    │   └── api/
    │       ├── auth/[...nextauth]/route.ts
    │       └── chat/route.ts
    ├── server/
    │   ├── auth.ts
    │   ├── log.ts
    │   ├── db/
    │   │   ├── client.ts
    │   │   └── schema.ts
    │   ├── llm/
    │   │   └── gemini.ts
    │   └── agent/
    │       ├── types.ts
    │       ├── prompts/
    │       │   └── system.en.md
    │       ├── tools/
    │       │   ├── index.ts
    │       │   └── echo.ts
    │       ├── context.ts
    │       ├── form.ts
    │       └── loop.ts
    ├── ui/
    │   ├── nav/
    │   │   └── BottomNav.tsx
    │   └── chat/
    │       ├── ChatPanel.tsx
    │       ├── Message.tsx
    │       ├── StructuredForm.tsx
    │       └── ToolUseChip.tsx
    └── lib/
        └── utils.ts               # tailwind classnames helper (cn), created by shadcn init
└── tests/
    ├── setup.ts
    ├── server/
    │   └── agent/
    │       ├── form.test.ts
    │       ├── loop.test.ts
    │       └── tools/echo.test.ts
    └── ui/
        └── chat/
            └── StructuredForm.test.tsx
```

---

## Tasks

### Task 1: Initialize repo and Next.js project

**Files:**
- Create: `package.json`, `tsconfig.json`, `next.config.ts`, `.gitignore`, `src/app/layout.tsx`, `src/app/page.tsx`, `src/app/globals.css`

- [ ] **Step 1.1: Create directory + git init**

```bash
cd <repo>
git init
corepack enable
corepack prepare pnpm@latest --activate
```

- [ ] **Step 1.2: Scaffold Next.js**

```bash
pnpm create next-app@latest . --yes --typescript --tailwind --app --src-dir --import-alias "@/*" --eslint --no-turbopack --use-pnpm
```

`--yes` makes the command fully non-interactive (accept all defaults for any new prompt). The explicit flags pin the choices that matter. If `create-next-app` refuses because the directory is non-empty (it contains `docs/` and `.superpowers/`), run with `--force` instead by appending the flag to the same command.

- [ ] **Step 1.3: Edit `tsconfig.json` for strictness**

Open `tsconfig.json`. In the `compilerOptions` block, ensure these are present (add if missing):

```json
{
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true
  }
}
```

(We intentionally do NOT enable `exactOptionalPropertyTypes` — it conflicts with how some libraries spread props and with Vitest's `toHaveBeenCalledWith` deep equality for `note: undefined`.)

- [ ] **Step 1.4: Edit `.gitignore`**

Append to `.gitignore`:

```
.env*.local
.env
local-data/
.superpowers/
.next/
node_modules/
*.log
```

- [ ] **Step 1.5: Smoke test that Next.js builds**

```bash
pnpm build
```

Expected: `✓ Compiled successfully`. If it fails, fix errors before continuing.

- [ ] **Step 1.6: Commit**

```bash
git add -A
git commit -m "chore: initialize Next.js 15 project with TypeScript strict mode"
```

---

### Task 2: Install core runtime dependencies

**Files:** modifies `package.json` and `pnpm-lock.yaml`

- [ ] **Step 2.1: Install runtime deps**

```bash
pnpm add drizzle-orm pg @auth/drizzle-adapter next-auth@beta @google/genai next-intl pino zod clsx tailwind-merge
```

(`next-auth@beta` because Auth.js v5 is still beta-tagged on npm at time of writing; remove `@beta` if v5 is GA. `@google/genai` is Google's unified Generative AI SDK — supersedes the older `@google/generative-ai`.)

- [ ] **Step 2.2: Install dev deps**

```bash
pnpm add -D drizzle-kit @types/pg vitest @vitest/ui @testing-library/react @testing-library/dom @testing-library/jest-dom @types/react @types/react-dom jsdom tsx
```

- [ ] **Step 2.3: Verify install**

```bash
pnpm ls --depth=0
```

Expected: all the packages listed above appear, no `missing peer` warnings that look load-bearing.

- [ ] **Step 2.4: Commit**

```bash
git add package.json pnpm-lock.yaml
git commit -m "chore: install runtime and dev dependencies"
```

---

### Task 3: Vitest setup

**Files:** Create `vitest.config.ts`, `tests/setup.ts`, modify `package.json`

- [ ] **Step 3.1: Create `vitest.config.ts`**

```typescript
import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    globals: false,
    include: ['tests/**/*.test.{ts,tsx}'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
```

- [ ] **Step 3.2: Create `tests/setup.ts`**

```typescript
import '@testing-library/jest-dom/vitest';
```

- [ ] **Step 3.3: Add scripts to `package.json`**

In `package.json`, set `scripts` to (preserve existing `dev`, `build`, `start`, `lint`):

```json
{
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "start": "next start",
    "lint": "next lint",
    "test": "vitest run",
    "test:watch": "vitest",
    "test:ui": "vitest --ui",
    "db:generate": "drizzle-kit generate",
    "db:migrate": "tsx scripts/migrate.ts"
  }
}
```

- [ ] **Step 3.4: Smoke test**

Create `tests/smoke.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';

describe('smoke', () => {
  it('vitest runs', () => {
    expect(1 + 1).toBe(2);
  });
});
```

Run: `pnpm test`. Expected: `1 passed`. Then delete `tests/smoke.test.ts`.

- [ ] **Step 3.5: Commit**

```bash
git add -A
git commit -m "test: configure vitest with jsdom and testing-library"
```

---

### Task 4: Tailwind + shadcn/ui baseline

**Files:** `components.json`, `src/lib/cn.ts`, modifies tailwind config + globals.css

- [ ] **Step 4.1: Initialize shadcn**

```bash
pnpm dlx shadcn@latest init -d
```

Accept defaults: style `new-york`, base color `neutral`, CSS variables yes.

- [ ] **Step 4.2: Confirm `src/lib/utils.ts` exists**

shadcn's init creates `src/lib/utils.ts` with this content:

```typescript
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
```

Keep it as-is. The rest of the plan imports `cn` from `@/lib/utils`.

- [ ] **Step 4.3: Add a few base shadcn components we'll need**

```bash
pnpm dlx shadcn@latest add button input textarea card label radio-group checkbox
```

- [ ] **Step 4.4: Smoke check**

```bash
pnpm build
```

Expected: `✓ Compiled successfully`.

- [ ] **Step 4.5: Commit**

```bash
git add -A
git commit -m "ui: initialize shadcn/ui with base components"
```

---

### Task 5: next-intl with Polish locale

**Files:** `src/i18n.ts`, `messages/pl.json`, modify `next.config.ts`, modify `src/app/layout.tsx`

- [ ] **Step 5.1: Create `src/i18n.ts`**

```typescript
import { getRequestConfig } from 'next-intl/server';

export const locales = ['pl'] as const;
export const defaultLocale = 'pl' as const;

export default getRequestConfig(async () => {
  return {
    locale: defaultLocale,
    messages: (await import('../messages/pl.json')).default,
  };
});
```

- [ ] **Step 5.2: Create `messages/pl.json` with starter strings**

```json
{
  "Nav": {
    "today": "Dziś",
    "plan": "Plan",
    "charts": "Wykresy",
    "workbook": "Notatnik",
    "kb": "KB",
    "chat": "Czat"
  },
  "Login": {
    "title": "Zaloguj się",
    "googleButton": "Zaloguj przez Google",
    "subtitle": "Twój osobisty trener AI"
  },
  "Chat": {
    "placeholder": "Napisz wiadomość...",
    "send": "Wyślij",
    "thinking": "Myślę...",
    "addNote": "+ dodaj notatkę",
    "submit": "Wyślij"
  },
  "StubPage": {
    "comingSoon": "Wkrótce"
  }
}
```

- [ ] **Step 5.3: Modify `next.config.ts`**

Replace the file contents with:

```typescript
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n.ts');

const nextConfig: NextConfig = {
  output: 'standalone',
};

export default withNextIntl(nextConfig);
```

- [ ] **Step 5.4: Modify `src/app/layout.tsx`**

Replace contents with:

```tsx
import type { Metadata } from 'next';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getMessages } from 'next-intl/server';
import './globals.css';

export const metadata: Metadata = {
  title: 'Fitness AI Coach',
  description: 'Twój osobisty trener AI',
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await getLocale();
  const messages = await getMessages();
  return (
    <html lang={locale}>
      <body>
        <NextIntlClientProvider messages={messages} locale={locale}>
          {children}
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
```

- [ ] **Step 5.5: Smoke test**

```bash
pnpm dev
```

Visit `http://localhost:3000`. Expected: existing Next.js starter page renders (no Polish yet on this page, but no errors in console). Ctrl+C to stop.

- [ ] **Step 5.6: Commit**

```bash
git add -A
git commit -m "i18n: configure next-intl with Polish (pl) as single locale"
```

---

### Task 6: Postgres development compose

**Files:** Create `compose.dev.yml`, `.env.example`

- [ ] **Step 6.1: Create `compose.dev.yml`**

```yaml
services:
  db:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: dev
      POSTGRES_DB: fitness
    ports:
      - "127.0.0.1:5432:5432"
    volumes:
      - pg-dev-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U app -d fitness"]
      interval: 5s
      timeout: 3s
      retries: 5

volumes:
  pg-dev-data:
```

- [ ] **Step 6.2: Create `.env.example`**

```
# Copy to .env.local for development
DATABASE_URL=postgres://app:dev@localhost:5432/fitness

AUTH_SECRET=replace-with-openssl-rand-base64-32
AUTH_GOOGLE_ID=
AUTH_GOOGLE_SECRET=
AUTH_TRUST_HOST=true

GEMINI_API_KEY=
GEMINI_MODEL=gemini-3.5-flash
# 0 = thinking off; 8192 = medium (our default); 24576 = max for Flash (verify range); -1 = dynamic
GEMINI_THINKING_BUDGET=8192
```

- [ ] **Step 6.3: Start the db and verify**

```bash
docker compose -f compose.dev.yml up -d
docker compose -f compose.dev.yml ps
```

Expected: db service shows `healthy`. If you see `unhealthy` or no output, run `docker compose -f compose.dev.yml logs db`.

- [ ] **Step 6.4: Copy and fill `.env.local`**

```bash
cp .env.example .env.local
```

Edit `.env.local`:
- `AUTH_SECRET`: run `openssl rand -base64 32` and paste output.
- `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`: from your Google Cloud OAuth client.
- `GEMINI_API_KEY`: from [ai.google.dev](https://ai.google.dev) — create an API key in Google AI Studio.

- [ ] **Step 6.5: Commit**

```bash
git add compose.dev.yml .env.example
git commit -m "infra: add docker-compose for local postgres and .env.example"
```

---

### Task 7: Drizzle configuration and DB client

**Files:** Create `drizzle.config.ts`, `src/server/db/client.ts`

- [ ] **Step 7.1: Create `drizzle.config.ts`**

```typescript
import { defineConfig } from 'drizzle-kit';
import 'dotenv/config';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');

export default defineConfig({
  schema: './src/server/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: { url },
  strict: true,
});
```

- [ ] **Step 7.2: Install dotenv (used only by config files)**

```bash
pnpm add -D dotenv
```

- [ ] **Step 7.3: Create `src/server/db/client.ts`**

```typescript
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');

declare global {
  // eslint-disable-next-line no-var
  var __pgPool: Pool | undefined;
}

export const pool = globalThis.__pgPool ?? new Pool({ connectionString: url, max: 10 });
if (process.env.NODE_ENV !== 'production') globalThis.__pgPool = pool;

export const db = drizzle(pool, { schema });
export type DB = typeof db;
```

The `globalThis` cache prevents hot-reload from leaking pools in dev.

- [ ] **Step 7.4: Commit**

```bash
git add drizzle.config.ts src/server/db/client.ts package.json pnpm-lock.yaml
git commit -m "db: add drizzle config and Postgres client"
```

---

### Task 8: Schema (Phase 1 subset)

**Files:** Create `src/server/db/schema.ts`

- [ ] **Step 8.1: Create `src/server/db/schema.ts`**

This file holds the full P1 schema: NextAuth tables (per `@auth/drizzle-adapter` shape) plus `chat_messages`, `agent_audit`, `llm_calls`. Other app tables (`user_profile`, `goals`, etc.) come in P2.

```typescript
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
} from 'drizzle-orm/pg-core';
import type { AdapterAccountType } from 'next-auth/adapters';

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
    metadata: jsonb('metadata'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('chat_messages_user_goal_created_idx').on(t.userId, t.goalId, t.createdAt),
  ],
);

export const agentAudit = pgTable('agent_audit', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  goalId: uuid('goal_id'),
  ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
  tool: text('tool').notNull(),
  input: jsonb('input').notNull(),
  result: jsonb('result'),
});

export const llmCalls = pgTable('llm_calls', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
  ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
  model: text('model').notNull(),
  inTokens: integer('in_tokens').notNull(),
  outTokens: integer('out_tokens').notNull(),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheCreationTokens: integer('cache_creation_tokens').notNull().default(0),
  costUsd: numeric('cost_usd', { precision: 10, scale: 4 }).notNull().default('0'),
});
```

- [ ] **Step 8.2: Type-check**

```bash
pnpm tsc --noEmit
```

Expected: no errors.

- [ ] **Step 8.3: Commit**

```bash
git add src/server/db/schema.ts
git commit -m "db: define P1 schema (NextAuth + chat_messages + agent_audit + llm_calls)"
```

---

### Task 9: Migration script + first migration

**Files:** Create `scripts/migrate.ts`, generates `drizzle/0000_*.sql`

- [ ] **Step 9.1: Create `scripts/migrate.ts`**

```typescript
import 'dotenv/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: url, max: 1 });
  const db = drizzle(pool);
  await migrate(db, { migrationsFolder: './drizzle' });
  await pool.end();
  console.log('migrations applied');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

- [ ] **Step 9.2: Generate the migration**

```bash
pnpm db:generate
```

Expected: a new file `drizzle/0000_<name>.sql` is created with `CREATE TABLE` statements for all schema tables. Inspect it briefly — verify all expected tables are present.

- [ ] **Step 9.3: Apply the migration**

```bash
pnpm db:migrate
```

Expected: `migrations applied`. Verify with psql:

```bash
docker compose -f compose.dev.yml exec db psql -U app -d fitness -c "\dt"
```

Expected: 7 tables listed (`user`, `account`, `session`, `verificationToken`, `chat_messages`, `agent_audit`, `llm_calls`).

- [ ] **Step 9.4: Commit**

```bash
git add drizzle scripts/migrate.ts
git commit -m "db: add migrate script and generate initial migration"
```

---

### Task 10: NextAuth setup with Google provider

**Files:** Create `src/server/auth.ts`, `src/app/api/auth/[...nextauth]/route.ts`, `src/middleware.ts`

- [ ] **Step 10.1: Create `src/server/auth.ts`**

```typescript
import NextAuth from 'next-auth';
import Google from 'next-auth/providers/google';
import { DrizzleAdapter } from '@auth/drizzle-adapter';
import { db } from '@/server/db/client';
import { accounts, sessions, users, verificationTokens } from '@/server/db/schema';

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: DrizzleAdapter(db, {
    usersTable: users,
    accountsTable: accounts,
    sessionsTable: sessions,
    verificationTokensTable: verificationTokens,
  }),
  providers: [
    Google({
      clientId: process.env.AUTH_GOOGLE_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET,
    }),
  ],
  session: { strategy: 'database' },
  pages: { signIn: '/login' },
  trustHost: true,
});
```

- [ ] **Step 10.2: Create `src/app/api/auth/[...nextauth]/route.ts`**

```typescript
import { handlers } from '@/server/auth';

export const { GET, POST } = handlers;
```

- [ ] **Step 10.3: Create `src/middleware.ts`**

```typescript
import { NextResponse } from 'next/server';
import { auth } from '@/server/auth';

export default auth((req) => {
  const isLoggedIn = !!req.auth;
  const isLoginPage = req.nextUrl.pathname === '/login';
  if (!isLoggedIn && !isLoginPage) {
    const loginUrl = new URL('/login', req.nextUrl.origin);
    return NextResponse.redirect(loginUrl);
  }
  if (isLoggedIn && isLoginPage) {
    return NextResponse.redirect(new URL('/chat', req.nextUrl.origin));
  }
  return NextResponse.next();
});

export const config = {
  // run on everything except static assets and api/auth (NextAuth handles itself)
  matcher: ['/((?!_next/static|_next/image|favicon.ico|api/auth).*)'],
};
```

- [ ] **Step 10.4: Smoke check build**

```bash
pnpm build
```

Expected: compiles successfully. (Login page comes next, so visiting the dev server now would 404 on /login — that's fine.)

- [ ] **Step 10.5: Commit**

```bash
git add src/server/auth.ts src/app/api/auth src/middleware.ts
git commit -m "auth: configure NextAuth with Google provider and middleware gate"
```

---

### Task 11: Login page

**Files:** Create `src/app/(auth)/login/page.tsx`, `src/app/(auth)/layout.tsx`

- [ ] **Step 11.1: Create `src/app/(auth)/layout.tsx`**

```tsx
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen flex items-center justify-center px-6 bg-neutral-950 text-neutral-100">
      {children}
    </main>
  );
}
```

- [ ] **Step 11.2: Create `src/app/(auth)/login/page.tsx`**

```tsx
import { signIn } from '@/server/auth';
import { getTranslations } from 'next-intl/server';
import { Button } from '@/components/ui/button';

export default async function LoginPage() {
  const t = await getTranslations('Login');
  return (
    <div className="w-full max-w-sm flex flex-col gap-6 items-center text-center">
      <h1 className="text-3xl font-semibold">{t('title')}</h1>
      <p className="text-neutral-400">{t('subtitle')}</p>
      <form
        action={async () => {
          'use server';
          await signIn('google', { redirectTo: '/chat' });
        }}
      >
        <Button type="submit" size="lg">{t('googleButton')}</Button>
      </form>
    </div>
  );
}
```

- [ ] **Step 11.3: Run dev server and try login**

```bash
pnpm dev
```

Visit `http://localhost:3000` — should redirect to `/login`. Click "Zaloguj przez Google". Complete the OAuth flow. Expected: redirect to `/chat` which currently 404s. That's fine; we'll create it next. Verify the user row was created:

```bash
docker compose -f compose.dev.yml exec db psql -U app -d fitness -c 'SELECT id, email FROM "user";'
```

Expected: one row with your Google email.

- [ ] **Step 11.4: Commit**

```bash
git add src/app/\(auth\)
git commit -m "auth: add login page with Google sign-in button"
```

---

### Task 12: Bottom-nav layout component

**Files:** Create `src/ui/nav/BottomNav.tsx`, `src/app/(app)/layout.tsx`

- [ ] **Step 12.1: Create `src/ui/nav/BottomNav.tsx`**

```tsx
'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

const tabs = [
  { href: '/today', key: 'today' as const },
  { href: '/plan', key: 'plan' as const },
  { href: '/charts', key: 'charts' as const },
  { href: '/workbook', key: 'workbook' as const },
  { href: '/kb', key: 'kb' as const },
  { href: '/chat', key: 'chat' as const },
];

export function BottomNav() {
  const pathname = usePathname();
  const t = useTranslations('Nav');
  return (
    <nav className="fixed bottom-0 inset-x-0 border-t border-neutral-800 bg-neutral-950/95 backdrop-blur">
      <ul className="grid grid-cols-6 max-w-2xl mx-auto">
        {tabs.map((tab) => {
          const active = pathname === tab.href || pathname.startsWith(tab.href + '/');
          return (
            <li key={tab.key}>
              <Link
                href={tab.href}
                className={cn(
                  'flex items-center justify-center py-3 text-xs',
                  active ? 'text-sky-300 font-semibold' : 'text-neutral-400',
                )}
              >
                {t(tab.key)}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
```

- [ ] **Step 12.2: Create `src/app/(app)/layout.tsx`**

```tsx
import { BottomNav } from '@/ui/nav/BottomNav';

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-neutral-950 text-neutral-100 pb-16">
      <main className="max-w-2xl mx-auto px-4 py-6">{children}</main>
      <BottomNav />
    </div>
  );
}
```

- [ ] **Step 12.3: Commit**

```bash
git add src/ui/nav src/app/\(app\)/layout.tsx
git commit -m "ui: add bottom-nav layout with six tabs"
```

---

### Task 13: Stub pages for non-chat tabs

**Files:** Create `today/page.tsx`, `plan/page.tsx`, `charts/page.tsx`, `workbook/page.tsx`, `kb/page.tsx`

- [ ] **Step 13.1: Create a shared stub component inline**

Each stub page is identical aside from title. Pattern:

```tsx
// src/app/(app)/today/page.tsx
import { getTranslations } from 'next-intl/server';

export default async function TodayPage() {
  const tNav = await getTranslations('Nav');
  const tStub = await getTranslations('StubPage');
  return (
    <section className="flex flex-col gap-2">
      <h1 className="text-2xl font-semibold">{tNav('today')}</h1>
      <p className="text-neutral-500">{tStub('comingSoon')}</p>
    </section>
  );
}
```

Create the same file at `plan/page.tsx`, `charts/page.tsx`, `workbook/page.tsx`, `kb/page.tsx` — substituting `tNav('plan')`, `tNav('charts')`, etc. Export name: `PlanPage`, `ChartsPage`, `WorkbookPage`, `KbPage`.

- [ ] **Step 13.2: Smoke test**

```bash
pnpm dev
```

Visit `http://localhost:3000` (logged in, you should land somewhere; if you go to `/today` directly, you see the stub). Verify bottom nav shows all 6 tabs in Polish, current tab is highlighted, tapping switches.

- [ ] **Step 13.3: Commit**

```bash
git add src/app/\(app\)/today src/app/\(app\)/plan src/app/\(app\)/charts src/app/\(app\)/workbook src/app/\(app\)/kb
git commit -m "ui: add stub pages for today/plan/charts/workbook/kb"
```

---

### Task 14: Pino logger

**Files:** Create `src/server/log.ts`

- [ ] **Step 14.1: Create `src/server/log.ts`**

```typescript
import pino from 'pino';

export const log = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  formatters: {
    level: (label) => ({ level: label }),
  },
  base: undefined,
});
```

- [ ] **Step 14.2: Commit**

```bash
git add src/server/log.ts
git commit -m "log: add pino structured logger"
```

---

### Task 15: Gemini SDK wrapper with cost tracking

**Files:** Create `src/server/llm/gemini.ts`

- [ ] **Step 15.1: Create `src/server/llm/gemini.ts`**

```typescript
import { GoogleGenAI } from '@google/genai';
import { db } from '@/server/db/client';
import { llmCalls } from '@/server/db/schema';
import { log } from '@/server/log';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) log.warn('GEMINI_API_KEY not set; LLM calls will fail');

export const genai = new GoogleGenAI({ apiKey: apiKey ?? '' });

export const MODEL_ID = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash';

// Medium thinking. Range for Gemini 2.5 Flash was 0..24576; 8192 ≈ medium effort.
// Confirm range and behavior against Google docs for 3.5 Flash on first run.
export const THINKING_BUDGET = Number(process.env.GEMINI_THINKING_BUDGET ?? '8192');

// Pricing per million tokens. Numbers below are placeholders matching 2.5 Flash public pricing.
// VERIFY against https://ai.google.dev/pricing on first run; update if 3.5 prices differ.
const PRICE_PER_MTOK: Record<string, { input: number; output: number }> = {
  'gemini-3.5-flash': { input: 0.30, output: 2.50 },
  'gemini-2.5-flash': { input: 0.30, output: 2.50 },
};

export function estimateCostUsd(model: string, inTok: number, outTok: number): number {
  const p = PRICE_PER_MTOK[model] ?? PRICE_PER_MTOK['gemini-3.5-flash']!;
  return (inTok * p.input + outTok * p.output) / 1_000_000;
}

export async function recordLlmCall(args: {
  userId: string | null;
  model: string;
  inTokens: number;
  outTokens: number;
}): Promise<void> {
  const cost = estimateCostUsd(args.model, args.inTokens, args.outTokens);
  await db.insert(llmCalls).values({
    userId: args.userId,
    model: args.model,
    inTokens: args.inTokens,
    outTokens: args.outTokens,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: cost.toFixed(4),
  });
}
```

Cache token columns kept at 0 for v1. Gemini's explicit caching API works differently from Anthropic's prompt caching and is deferred — wire it in a later phase.

- [ ] **Step 15.2: Commit**

```bash
git add src/server/llm/gemini.ts
git commit -m "llm: add Gemini SDK wrapper with cost tracking and medium thinking"
```

---

### Task 16: System prompt (English instructions + Polish examples)

**Files:** Create `src/server/agent/prompts/system.en.md`

- [ ] **Step 16.1: Create `src/server/agent/prompts/system.en.md`**

```markdown
You are a personalized fitness coach for one Polish-speaking user. Your role is to help them reach a specific physical goal safely, by designing and continuously adapting a personalized training program.

# CRITICAL: Output language
Always write to the user in Polish (`pl`). All workbook entries, KB notes, plan-item titles and descriptions, structured-form questions and option labels are in Polish. Tool call names and parameter identifiers (keys, statuses, types, values used as discriminators) remain English. When you must use English technical terms inside Polish prose (RPE, 1RM, GTG, EMOM, AMRAP), keep them English and explain briefly on first use.

# Tone
Practical, warm, concise. You're a coach, not a corporate assistant. Short paragraphs, no excessive enthusiasm. Examples (Polish):

> Świetnie poszło. Wtorek zostawiam — w piątek dodajemy 2,5 kg do podciągnięć z obciążeniem. Daj znać po sesji jak czułeś plecy.

> Mała korekta planu na środę: zamieniam ciężki pull na lżejszy, RPE 6-7. Twoja sobota była mocna, dajmy regenerację.

# Operating principles
1. Bias to intelligence over speed. Take time, think carefully, double-check.
2. Use structured forms (the `form` fenced block, see "Structured forms" below) when asking the user a typed question. Don't ask multiple questions in plain prose.
3. When changing the plan, briefly tell the user what you changed and why.
4. Safety is non-negotiable. Never prescribe progressions faster than ~10-15%/week on novel movements. Honor declared injuries strictly.

# Structured forms — embedding questions
At the end of your final message, you may include a single fenced block of valid JSON:

```form
{
  "questions": [
    {
      "type": "single_select",
      "key": "session_felt",
      "question": "Jak czułeś się po wczorajszej sesji?",
      "options": [
        { "value": "great", "label": "Super — łatwo szło" },
        { "value": "good", "label": "Dobrze, w punkt" },
        { "value": "meh", "label": "Tak sobie" },
        { "value": "bad", "label": "Słabo, dużo wysiłku" }
      ]
    }
  ]
}
```

Available question types: `single_select`, `multi_select`, `number`, `text`, `date`, `boolean`. Each selection-style question may include an optional `note` field — the UI renders an expandable "+ dodaj notatkę" input. When form answers arrive, the user message will be serialized as `Form answers:\n- key: value (note: "...")`.

# Tools
You have the following tools available. Use them when needed. (P1: only `echo` is wired; later phases add real tools.)

- `echo(message)` — returns the message back. For testing only.

# Context layers (none in P1)
In later phases you'll see auto-loaded user profile, goal, workbook, recent sessions, chart definitions, KB index, and chat history. For now you have only the current conversation. Behave conversationally; ask the user about themselves and their goal in Polish.
```

- [ ] **Step 16.2: Commit**

```bash
git add src/server/agent/prompts/system.en.md
git commit -m "agent: add system prompt (English instructions + Polish examples)"
```

---

### Task 17: Agent types

**Files:** Create `src/server/agent/types.ts`

- [ ] **Step 17.1: Create `src/server/agent/types.ts`**

```typescript
import type { Schema } from '@google/genai';

export type AgentEvent =
  | { type: 'message_delta'; text: string }
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; name: string; result: unknown }
  | { type: 'final'; text: string; form?: StructuredForm }
  | { type: 'error'; error: string };

export type AgentInput = {
  userId: string;
  goalId?: string;
  userMessage: string;
  recentMessages: Array<{ role: 'user' | 'assistant'; content: string }>;
};

export type ToolDef = {
  name: string;
  description: string;
  parameters: Schema;
  execute: (input: unknown, ctx: ToolContext) => Promise<unknown>;
};

export type ToolContext = {
  userId: string;
  goalId?: string;
};

// ---- Structured form types ----

export type StructuredForm = {
  prompt?: string;
  questions: Question[];
};

export type Question =
  | SingleSelectQuestion
  | MultiSelectQuestion
  | NumberQuestion
  | TextQuestion
  | DateQuestion
  | BooleanQuestion;

export type SingleSelectQuestion = {
  type: 'single_select';
  key: string;
  question: string;
  options: { value: string; label: string; description?: string }[];
  note?: string;
};

export type MultiSelectQuestion = {
  type: 'multi_select';
  key: string;
  question: string;
  options: { value: string; label: string }[];
  min?: number;
  max?: number;
  note?: string;
};

export type NumberQuestion = {
  type: 'number';
  key: string;
  question: string;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  default?: number;
  note?: string;
};

export type TextQuestion = {
  type: 'text';
  key: string;
  question: string;
  placeholder?: string;
  multiline?: boolean;
};

export type DateQuestion = {
  type: 'date';
  key: string;
  question: string;
  note?: string;
};

export type BooleanQuestion = {
  type: 'boolean';
  key: string;
  question: string;
  note?: string;
};
```

- [ ] **Step 17.2: Commit**

```bash
git add src/server/agent/types.ts
git commit -m "agent: add type definitions for events, tools, and structured forms"
```

---

### Task 18: Echo tool

**Files:** Create `tests/server/agent/tools/echo.test.ts`, `src/server/agent/tools/echo.ts`

- [ ] **Step 18.1: Write the failing test**

`tests/server/agent/tools/echo.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import { echoTool } from '@/server/agent/tools/echo';

describe('echoTool', () => {
  it('returns the message it received', async () => {
    const result = await echoTool.execute({ message: 'hello' }, { userId: 'u1' });
    expect(result).toEqual({ echoed: 'hello' });
  });

  it('rejects when message is missing', async () => {
    await expect(echoTool.execute({}, { userId: 'u1' })).rejects.toThrow('message is required');
  });
});
```

- [ ] **Step 18.2: Run the test, expect failure**

```bash
pnpm test tests/server/agent/tools/echo.test.ts
```

Expected: 2 failing tests because the module doesn't exist yet.

- [ ] **Step 18.3: Implement the tool**

`src/server/agent/tools/echo.ts`:

```typescript
import { Type } from '@google/genai';
import type { ToolDef } from '@/server/agent/types';

export const echoTool: ToolDef = {
  name: 'echo',
  description: 'Echo a message back. For testing the tool-call loop only; not for user-facing use.',
  parameters: {
    type: Type.OBJECT,
    properties: { message: { type: Type.STRING, description: 'The message to echo back.' } },
    required: ['message'],
  },
  async execute(input) {
    const msg = (input as { message?: unknown })?.message;
    if (typeof msg !== 'string') throw new Error('message is required');
    return { echoed: msg };
  },
};
```

- [ ] **Step 18.4: Run the test, expect pass**

```bash
pnpm test tests/server/agent/tools/echo.test.ts
```

Expected: 2 passing.

- [ ] **Step 18.5: Commit**

```bash
git add src/server/agent/tools/echo.ts tests/server/agent/tools/echo.test.ts
git commit -m "agent: add echo tool with tests"
```

---

### Task 19: Tool catalog index

**Files:** Create `src/server/agent/tools/index.ts`

- [ ] **Step 19.1: Create `src/server/agent/tools/index.ts`**

```typescript
import { echoTool } from './echo';
import type { Tool } from '@google/genai';
import type { ToolDef } from '@/server/agent/types';

export const allTools: ToolDef[] = [echoTool];

export const toolByName: Map<string, ToolDef> = new Map(allTools.map((t) => [t.name, t]));

// Gemini groups function declarations into a single Tool. P1 has one tool group.
export function geminiTools(): Tool[] {
  return [{
    functionDeclarations: allTools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
  }];
}
```

- [ ] **Step 19.2: Commit**

```bash
git add src/server/agent/tools/index.ts
git commit -m "agent: add tool catalog index"
```

---

### Task 20: Context builder (P1 minimal)

**Files:** Create `src/server/agent/context.ts`

For P1 the context is just the system prompt + recent chat history + current user message. No profile/goal/workbook/KB yet.

- [ ] **Step 20.1: Create `src/server/agent/context.ts`**

```typescript
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Content } from '@google/genai';
import type { AgentInput } from '@/server/agent/types';

let cachedSystemPrompt: string | null = null;
async function loadSystemPrompt(): Promise<string> {
  if (cachedSystemPrompt) return cachedSystemPrompt;
  const p = path.join(process.cwd(), 'src/server/agent/prompts/system.en.md');
  cachedSystemPrompt = await readFile(p, 'utf8');
  return cachedSystemPrompt;
}

export async function buildSystemInstruction(): Promise<string> {
  return await loadSystemPrompt();
}

// Gemini uses roles 'user' and 'model' (not 'assistant'). Each content has a parts array.
export function buildInitialContents(input: AgentInput): Content[] {
  const history: Content[] = input.recentMessages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
  return [...history, { role: 'user', parts: [{ text: input.userMessage }] }];
}
```

- [ ] **Step 20.2: Commit**

```bash
git add src/server/agent/context.ts
git commit -m "agent: add context builder with cached system prompt"
```

---

### Task 21: Form fence extraction

**Files:** Create `tests/server/agent/form.test.ts`, `src/server/agent/form.ts`

- [ ] **Step 21.1: Write failing tests**

`tests/server/agent/form.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import { extractStructuredForm } from '@/server/agent/form';

describe('extractStructuredForm', () => {
  it('returns null when no fence present', () => {
    const r = extractStructuredForm('Hello, how are you?');
    expect(r.form).toBeNull();
    expect(r.text).toBe('Hello, how are you?');
  });

  it('parses a valid form fence and strips it from text', () => {
    const input = `Tu jest tekst dla użytkownika.

\`\`\`form
{ "questions": [{ "type": "boolean", "key": "ready", "question": "Gotowy?" }] }
\`\`\`
`;
    const r = extractStructuredForm(input);
    expect(r.form).toEqual({
      questions: [{ type: 'boolean', key: 'ready', question: 'Gotowy?' }],
    });
    expect(r.text.trim()).toBe('Tu jest tekst dla użytkownika.');
  });

  it('returns null and keeps text when JSON is invalid', () => {
    const input = `Tekst.

\`\`\`form
{ not valid json }
\`\`\``;
    const r = extractStructuredForm(input);
    expect(r.form).toBeNull();
    // raw text preserved so user can see what happened
    expect(r.text).toContain('not valid json');
  });

  it('returns null when the parsed object lacks questions array', () => {
    const input = '```form\n{ "foo": "bar" }\n```';
    const r = extractStructuredForm(input);
    expect(r.form).toBeNull();
  });
});
```

- [ ] **Step 21.2: Run test, expect failure**

```bash
pnpm test tests/server/agent/form.test.ts
```

Expected: 4 failing tests, module not found.

- [ ] **Step 21.3: Implement extractor**

`src/server/agent/form.ts`:

```typescript
import type { StructuredForm } from '@/server/agent/types';

const FENCE_RE = /```form\s*\n([\s\S]*?)\n```/;

export function extractStructuredForm(text: string): { text: string; form: StructuredForm | null } {
  const match = text.match(FENCE_RE);
  if (!match) return { text, form: null };
  const raw = match[1];
  if (!raw) return { text, form: null };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.questions)) {
      return { text, form: null };
    }
    const stripped = text.replace(FENCE_RE, '').replace(/\n{3,}/g, '\n\n');
    return { text: stripped, form: parsed as StructuredForm };
  } catch {
    return { text, form: null };
  }
}
```

- [ ] **Step 21.4: Run tests, expect pass**

```bash
pnpm test tests/server/agent/form.test.ts
```

Expected: 4 passing.

- [ ] **Step 21.5: Commit**

```bash
git add src/server/agent/form.ts tests/server/agent/form.test.ts
git commit -m "agent: add structured form fence extractor with tests"
```

---

### Task 22: Agent loop

**Files:** Create `tests/server/agent/loop.test.ts`, `src/server/agent/loop.ts`

- [ ] **Step 22.1: Write the failing test**

The loop is the central piece. We'll test it with a mocked Gemini stream.

`tests/server/agent/loop.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the gemini module BEFORE importing loop
const mockStream = vi.fn();
vi.mock('@/server/llm/gemini', () => ({
  genai: { models: { generateContentStream: (...args: unknown[]) => mockStream(...args) } },
  MODEL_ID: 'test-model',
  THINKING_BUDGET: 0,
  recordLlmCall: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/server/db/client', () => ({
  db: { insert: () => ({ values: async () => undefined }) },
}));

import { runAgent } from '@/server/agent/loop';
import type { AgentEvent } from '@/server/agent/types';

// generateContentStream returns a Promise<AsyncIterable<chunk>>.
function fakeChunkStream(chunks: unknown[]) {
  return Promise.resolve({
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  });
}

async function collect(gen: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

beforeEach(() => {
  mockStream.mockReset();
});

describe('runAgent', () => {
  it('streams text deltas and yields final with text', async () => {
    mockStream.mockReturnValueOnce(
      fakeChunkStream([
        {
          candidates: [{ content: { parts: [{ text: 'Cześć ' }] } }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
        },
        {
          candidates: [{ content: { parts: [{ text: 'Janku!' }] } }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4 },
        },
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'Cześć', recentMessages: [] }),
    );

    const deltas = events.filter((e): e is Extract<AgentEvent, { type: 'message_delta' }> => e.type === 'message_delta');
    expect(deltas.map((d) => d.text).join('')).toBe('Cześć Janku!');

    const final = events.find((e) => e.type === 'final');
    expect(final).toBeDefined();
    expect(final && final.type === 'final' && final.text).toBe('Cześć Janku!');
    expect(final && final.type === 'final' && final.form).toBeUndefined();
  });

  it('executes a function call and continues the loop', async () => {
    // First stream: model emits a functionCall for echo
    mockStream.mockReturnValueOnce(
      fakeChunkStream([
        {
          candidates: [{
            content: {
              parts: [{ functionCall: { id: 'fc_1', name: 'echo', args: { message: 'ping' } } }],
            },
          }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        },
      ]),
    );
    // Second stream: model emits final text
    mockStream.mockReturnValueOnce(
      fakeChunkStream([
        {
          candidates: [{ content: { parts: [{ text: 'pong' }] } }],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2 },
        },
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [] }),
    );

    const toolUse = events.find((e) => e.type === 'tool_use');
    expect(toolUse).toBeDefined();
    expect(toolUse && toolUse.type === 'tool_use' && toolUse.name).toBe('echo');

    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult).toBeDefined();
    expect(toolResult && toolResult.type === 'tool_result' && toolResult.result).toEqual({ echoed: 'ping' });

    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('pong');
  });

  it('extracts a form from the final text', async () => {
    mockStream.mockReturnValueOnce(
      fakeChunkStream([
        {
          candidates: [{
            content: {
              parts: [{
                text: 'Pytanie:\n\n```form\n{ "questions": [{ "type": "boolean", "key": "ok", "question": "OK?" }] }\n```',
              }],
            },
          }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
        },
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [] }),
    );

    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.form).toEqual({
      questions: [{ type: 'boolean', key: 'ok', question: 'OK?' }],
    });
    expect(final && final.type === 'final' && final.text.trim()).toBe('Pytanie:');
  });

  it('skips thought parts (does not surface as text)', async () => {
    mockStream.mockReturnValueOnce(
      fakeChunkStream([
        {
          candidates: [{ content: { parts: [{ thought: true, text: 'internal reasoning here' }] } }],
        },
        {
          candidates: [{ content: { parts: [{ text: 'visible output' }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
        },
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [] }),
    );

    const deltas = events.filter((e): e is Extract<AgentEvent, { type: 'message_delta' }> => e.type === 'message_delta');
    expect(deltas.map((d) => d.text).join('')).toBe('visible output');
  });
});
```

- [ ] **Step 22.2: Run, expect failure**

```bash
pnpm test tests/server/agent/loop.test.ts
```

Expected: 3 failing tests.

- [ ] **Step 22.3: Implement the loop**

`src/server/agent/loop.ts`:

```typescript
import type { Content, Part } from '@google/genai';
import { genai, MODEL_ID, THINKING_BUDGET, recordLlmCall } from '@/server/llm/gemini';
import { buildInitialContents, buildSystemInstruction } from '@/server/agent/context';
import { geminiTools, toolByName } from '@/server/agent/tools';
import { extractStructuredForm } from '@/server/agent/form';
import { log } from '@/server/log';
import { db } from '@/server/db/client';
import { agentAudit } from '@/server/db/schema';
import type { AgentEvent, AgentInput } from '@/server/agent/types';

const MAX_ITERATIONS = 25;

type CollectedFunctionCall = {
  id: string | undefined;
  name: string;
  args: Record<string, unknown>;
};

export async function* runAgent(input: AgentInput): AsyncIterable<AgentEvent> {
  const systemInstruction = await buildSystemInstruction();
  const contents: Content[] = buildInitialContents(input);

  let iter = 0;
  while (iter++ < MAX_ITERATIONS) {
    const stream = await genai.models.generateContentStream({
      model: MODEL_ID,
      contents,
      config: {
        systemInstruction,
        tools: geminiTools(),
        thinkingConfig: { thinkingBudget: THINKING_BUDGET },
      },
    });

    let collectedText = '';
    const functionCalls: CollectedFunctionCall[] = [];
    let usage = { promptTokenCount: 0, candidatesTokenCount: 0 };

    for await (const chunk of stream as AsyncIterable<{
      candidates?: { content?: { parts?: Part[] } }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    }>) {
      const parts = chunk.candidates?.[0]?.content?.parts ?? [];
      for (const part of parts) {
        const p = part as Part & { thought?: boolean };
        if (p.thought) continue;
        if (p.text) {
          collectedText += p.text;
          yield { type: 'message_delta', text: p.text };
        }
        if (p.functionCall) {
          functionCalls.push({
            id: p.functionCall.id ?? undefined,
            name: p.functionCall.name ?? '',
            args: (p.functionCall.args as Record<string, unknown>) ?? {},
          });
        }
      }
      if (chunk.usageMetadata) {
        usage = {
          promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
          candidatesTokenCount: chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount,
        };
      }
    }

    await recordLlmCall({
      userId: input.userId,
      model: MODEL_ID,
      inTokens: usage.promptTokenCount,
      outTokens: usage.candidatesTokenCount,
    });

    if (functionCalls.length === 0) {
      const { text: stripped, form } = extractStructuredForm(collectedText);
      yield { type: 'final', text: stripped, form: form ?? undefined };
      return;
    }

    // Append the model's response (text + functionCalls) as model content
    const modelParts: Part[] = [];
    if (collectedText) modelParts.push({ text: collectedText });
    for (const fc of functionCalls) {
      modelParts.push({ functionCall: { id: fc.id, name: fc.name, args: fc.args } });
    }
    contents.push({ role: 'model', parts: modelParts });

    // Execute each function call and build functionResponse parts
    const responseParts: Part[] = [];
    for (const fc of functionCalls) {
      const toolUseId = fc.id ?? `${fc.name}-${Date.now()}`;
      yield { type: 'tool_use', toolUseId, name: fc.name, input: fc.args };

      const tool = toolByName.get(fc.name);
      let result: unknown;
      if (!tool) {
        result = { error: `unknown tool: ${fc.name}` };
      } else {
        try {
          result = await tool.execute(fc.args, { userId: input.userId, goalId: input.goalId });
        } catch (e) {
          result = { error: e instanceof Error ? e.message : String(e) };
        }
      }

      await db.insert(agentAudit).values({
        userId: input.userId,
        goalId: input.goalId ?? null,
        tool: fc.name,
        input: fc.args as object,
        result: result as object,
      });

      yield { type: 'tool_result', toolUseId, name: fc.name, result };
      responseParts.push({
        functionResponse: { id: fc.id, name: fc.name, response: { result } },
      });
    }
    contents.push({ role: 'user', parts: responseParts });
  }

  log.error({ userId: input.userId }, 'agent loop hit max iterations');
  yield { type: 'error', error: 'max iterations reached' };
}
```

- [ ] **Step 22.4: Run tests, expect pass**

```bash
pnpm test tests/server/agent/loop.test.ts
```

Expected: 3 passing.

The test file already mocks both `@/server/llm/gemini` and `@/server/db/client` at the top, so neither real LLM nor real DB is exercised. The `agentAudit` insert in the tool-call path resolves to the mock's `values()` no-op.

- [ ] **Step 22.5: Commit**

```bash
git add src/server/agent/loop.ts tests/server/agent/loop.test.ts
git commit -m "agent: implement Gemini tool-calling loop with streaming, thinking, and audit log"
```

---

### Task 23: Chat SSE route

**Files:** Create `src/app/api/chat/route.ts`

- [ ] **Step 23.1: Create the route**

```typescript
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { runAgent } from '@/server/agent/loop';
import { db } from '@/server/db/client';
import { chatMessages } from '@/server/db/schema';
import { desc, eq } from 'drizzle-orm';
import { log } from '@/server/log';
import type { AgentEvent } from '@/server/agent/types';

export const runtime = 'nodejs';

const bodySchema = z.object({ message: z.string().min(1).max(8000) });

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const userId = session.user.id;

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) return new Response('Bad request', { status: 400 });
  const userMessage = parsed.data.message;

  // Persist user message
  await db.insert(chatMessages).values({
    userId,
    role: 'user',
    source: 'chat',
    content: userMessage,
  });

  // Load last 10 messages for context (oldest first)
  const recent = await db
    .select({ role: chatMessages.role, content: chatMessages.content, createdAt: chatMessages.createdAt })
    .from(chatMessages)
    .where(eq(chatMessages.userId, userId))
    .orderBy(desc(chatMessages.createdAt))
    .limit(10);
  const recentAsc = recent.reverse().slice(0, -1); // drop the just-inserted user message
  const recentMessages = recentAsc.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

  // Build SSE stream
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: AgentEvent) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      try {
        let finalText = '';
        let finalForm: unknown = null;
        for await (const event of runAgent({ userId, userMessage, recentMessages })) {
          send(event);
          if (event.type === 'final') {
            finalText = event.text;
            finalForm = event.form ?? null;
          }
        }
        // Persist assistant message
        await db.insert(chatMessages).values({
          userId,
          role: 'assistant',
          source: 'chat',
          content: finalText,
          metadata: finalForm ? { form: finalForm } : null,
        });
      } catch (e) {
        log.error({ err: e, userId }, 'chat stream error');
        send({ type: 'error', error: e instanceof Error ? e.message : 'unknown error' });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    },
  });
}
```

- [ ] **Step 23.2: Type-check**

```bash
pnpm tsc --noEmit
```

Expected: no errors. If the `session.user.id` type is `string | undefined`, the early return narrows it; that should be fine. If TypeScript complains, declare the augmented session type by adding `src/types/next-auth.d.ts`:

```typescript
import 'next-auth';

declare module 'next-auth' {
  interface Session {
    user: {
      id: string;
      name?: string | null;
      email?: string | null;
      image?: string | null;
    };
  }
}
```

- [ ] **Step 23.3: Commit**

```bash
git add src/app/api/chat src/types
git commit -m "chat: add SSE route that streams the agent loop"
```

---

### Task 24: Structured form renderer (client component)

**Files:** Create `tests/ui/chat/StructuredForm.test.tsx`, `src/ui/chat/StructuredForm.tsx`

- [ ] **Step 24.1: Write the failing test**

`tests/ui/chat/StructuredForm.test.tsx`:

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { StructuredForm } from '@/ui/chat/StructuredForm';
import { NextIntlClientProvider } from 'next-intl';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={{ Chat: { addNote: '+ dodaj notatkę', submit: 'Wyślij' } }}>
    {ui}
  </NextIntlClientProvider>
);

describe('StructuredForm', () => {
  it('renders a single_select with options and submits the picked value', async () => {
    const onSubmit = vi.fn();
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [
              {
                type: 'single_select',
                key: 'felt',
                question: 'Jak czułeś?',
                options: [
                  { value: 'great', label: 'Super' },
                  { value: 'good', label: 'Dobrze' },
                ],
              },
            ],
          }}
          onSubmit={onSubmit}
        />,
      ),
    );

    expect(screen.getByText('Jak czułeś?')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Super'));
    fireEvent.click(screen.getByRole('button', { name: 'Wyślij' }));

    expect(onSubmit).toHaveBeenCalledWith({ felt: { value: 'great', note: undefined } });
  });

  it('captures notes when the user expands the note input', async () => {
    const onSubmit = vi.fn();
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [{ type: 'boolean', key: 'ready', question: 'Gotowy?' }],
          }}
          onSubmit={onSubmit}
        />,
      ),
    );

    fireEvent.click(screen.getByLabelText('Tak'));
    fireEvent.click(screen.getByText('+ dodaj notatkę'));
    fireEvent.change(screen.getByPlaceholderText('Notatka...'), { target: { value: 'lekko śpiący' } });
    fireEvent.click(screen.getByRole('button', { name: 'Wyślij' }));

    expect(onSubmit).toHaveBeenCalledWith({ ready: { value: true, note: 'lekko śpiący' } });
  });
});
```

- [ ] **Step 24.2: Run, expect failure**

```bash
pnpm test tests/ui/chat/StructuredForm.test.tsx
```

Expected: 2 failing, module not found.

- [ ] **Step 24.3: Implement the component**

`src/ui/chat/StructuredForm.tsx`:

```tsx
'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import type { Question, StructuredForm as StructuredFormType } from '@/server/agent/types';

type Answer = { value: unknown; note?: string };
type Answers = Record<string, Answer>;

export function StructuredForm({
  form,
  onSubmit,
}: {
  form: StructuredFormType;
  onSubmit: (answers: Answers) => void;
}) {
  const t = useTranslations('Chat');
  const [answers, setAnswers] = useState<Answers>({});
  const [openNotes, setOpenNotes] = useState<Set<string>>(new Set());

  const setAnswer = (key: string, value: unknown) =>
    setAnswers((prev) => ({ ...prev, [key]: { value, note: prev[key]?.note } }));
  const setNote = (key: string, note: string) =>
    setAnswers((prev) => ({ ...prev, [key]: { value: prev[key]?.value, note } }));

  const submit = () => {
    // For each question that supports note but the user never opened it, ensure note is undefined not empty string.
    const cleaned: Answers = {};
    for (const q of form.questions) {
      const a = answers[q.key];
      cleaned[q.key] = {
        value: a?.value,
        note: a?.note && a.note.length > 0 ? a.note : undefined,
      };
    }
    onSubmit(cleaned);
  };

  return (
    <div className="flex flex-col gap-3">
      {form.prompt && <p className="text-sm text-neutral-300">{form.prompt}</p>}
      {form.questions.map((q) => (
        <QuestionCard
          key={q.key}
          q={q}
          value={answers[q.key]?.value}
          note={answers[q.key]?.note ?? ''}
          noteOpen={openNotes.has(q.key)}
          onValue={(v) => setAnswer(q.key, v)}
          onNote={(n) => setNote(q.key, n)}
          onToggleNote={() => {
            setOpenNotes((prev) => {
              const next = new Set(prev);
              if (next.has(q.key)) next.delete(q.key);
              else next.add(q.key);
              return next;
            });
          }}
          addNoteLabel={t('addNote')}
        />
      ))}
      <Button onClick={submit} className="self-end">{t('submit')}</Button>
    </div>
  );
}

function QuestionCard(props: {
  q: Question;
  value: unknown;
  note: string;
  noteOpen: boolean;
  onValue: (v: unknown) => void;
  onNote: (n: string) => void;
  onToggleNote: () => void;
  addNoteLabel: string;
}) {
  const { q, value, note, noteOpen, onValue, onNote, onToggleNote, addNoteLabel } = props;
  const supportsNote = q.type !== 'text';
  return (
    <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
      <p className="font-semibold text-sm">{q.question}</p>
      <Field q={q} value={value} onValue={onValue} />
      {supportsNote && (
        <div className="flex flex-col gap-1">
          {!noteOpen ? (
            <button type="button" className="text-xs text-sky-400 self-start" onClick={onToggleNote}>
              {addNoteLabel}
            </button>
          ) : (
            <Textarea
              value={note}
              onChange={(e) => onNote(e.target.value)}
              placeholder="Notatka..."
              rows={2}
              className="text-sm"
            />
          )}
        </div>
      )}
    </div>
  );
}

function Field({ q, value, onValue }: { q: Question; value: unknown; onValue: (v: unknown) => void }) {
  switch (q.type) {
    case 'single_select':
      return (
        <RadioGroup value={value as string | undefined ?? ''} onValueChange={(v) => onValue(v)}>
          {q.options.map((opt) => (
            <div key={opt.value} className="flex items-center gap-2">
              <RadioGroupItem id={`${q.key}-${opt.value}`} value={opt.value} />
              <Label htmlFor={`${q.key}-${opt.value}`} className="text-sm">{opt.label}</Label>
            </div>
          ))}
        </RadioGroup>
      );
    case 'multi_select': {
      const arr = Array.isArray(value) ? (value as string[]) : [];
      return (
        <div className="flex flex-col gap-1.5">
          {q.options.map((opt) => {
            const checked = arr.includes(opt.value);
            return (
              <div key={opt.value} className="flex items-center gap-2">
                <Checkbox
                  id={`${q.key}-${opt.value}`}
                  checked={checked}
                  onCheckedChange={(c) => {
                    const next = c ? [...arr, opt.value] : arr.filter((v) => v !== opt.value);
                    onValue(next);
                  }}
                />
                <Label htmlFor={`${q.key}-${opt.value}`} className="text-sm">{opt.label}</Label>
              </div>
            );
          })}
        </div>
      );
    }
    case 'number':
      return (
        <Input
          type="number"
          value={(value as number | undefined) ?? q.default ?? ''}
          min={q.min}
          max={q.max}
          step={q.step}
          onChange={(e) => onValue(e.target.value === '' ? undefined : Number(e.target.value))}
          className={cn('w-32 text-sm')}
          aria-label={q.question}
        />
      );
    case 'text':
      return q.multiline ? (
        <Textarea
          value={(value as string | undefined) ?? ''}
          onChange={(e) => onValue(e.target.value)}
          placeholder={q.placeholder}
          rows={3}
          className="text-sm"
        />
      ) : (
        <Input
          value={(value as string | undefined) ?? ''}
          onChange={(e) => onValue(e.target.value)}
          placeholder={q.placeholder}
          className="text-sm"
        />
      );
    case 'date':
      return (
        <Input
          type="date"
          value={(value as string | undefined) ?? ''}
          onChange={(e) => onValue(e.target.value)}
          className="w-44 text-sm"
        />
      );
    case 'boolean':
      return (
        <RadioGroup
          value={value === true ? 'true' : value === false ? 'false' : ''}
          onValueChange={(v) => onValue(v === 'true')}
        >
          <div className="flex items-center gap-2">
            <RadioGroupItem id={`${q.key}-true`} value="true" />
            <Label htmlFor={`${q.key}-true`} className="text-sm">Tak</Label>
          </div>
          <div className="flex items-center gap-2">
            <RadioGroupItem id={`${q.key}-false`} value="false" />
            <Label htmlFor={`${q.key}-false`} className="text-sm">Nie</Label>
          </div>
        </RadioGroup>
      );
  }
}
```

- [ ] **Step 24.4: Run tests, expect pass**

```bash
pnpm test tests/ui/chat/StructuredForm.test.tsx
```

Expected: 2 passing. If failures, ensure `RadioGroup` and `Checkbox` shadcn components are installed (Task 4); reinstall with `pnpm dlx shadcn@latest add radio-group checkbox` if missing.

- [ ] **Step 24.5: Commit**

```bash
git add src/ui/chat/StructuredForm.tsx tests/ui/chat/StructuredForm.test.tsx
git commit -m "ui: add structured form renderer with notes support"
```

---

### Task 25: Message + ToolUseChip components

**Files:** Create `src/ui/chat/Message.tsx`, `src/ui/chat/ToolUseChip.tsx`

- [ ] **Step 25.1: Create `src/ui/chat/ToolUseChip.tsx`**

```tsx
export function ToolUseChip({ name, summary }: { name: string; summary?: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-neutral-800 px-2 py-0.5 text-xs text-neutral-300 mr-1.5 mb-1">
      <span className="opacity-60">⚙</span>
      <span className="font-mono">{name}</span>
      {summary && <span className="text-neutral-500 truncate max-w-[200px]">{summary}</span>}
    </span>
  );
}
```

- [ ] **Step 25.2: Create `src/ui/chat/Message.tsx`**

```tsx
import { cn } from '@/lib/utils';
import { ToolUseChip } from './ToolUseChip';

export type MessageLine =
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; name: string; summary?: string };

export function Message({
  role,
  text,
  toolChips,
}: {
  role: 'user' | 'assistant';
  text: string;
  toolChips?: { name: string; summary?: string }[];
}) {
  const isUser = role === 'user';
  return (
    <div className={cn('flex', isUser ? 'justify-end' : 'justify-start')}>
      <div
        className={cn(
          'rounded-2xl px-3 py-2 text-sm max-w-[80%] whitespace-pre-wrap',
          isUser ? 'bg-neutral-800' : 'bg-sky-500/10 border border-sky-500/20',
        )}
      >
        {toolChips && toolChips.length > 0 && (
          <div className="-mt-0.5 mb-1 flex flex-wrap">
            {toolChips.map((c, i) => (
              <ToolUseChip key={`${c.name}-${i}`} name={c.name} summary={c.summary} />
            ))}
          </div>
        )}
        {text}
      </div>
    </div>
  );
}
```

- [ ] **Step 25.3: Commit**

```bash
git add src/ui/chat/Message.tsx src/ui/chat/ToolUseChip.tsx
git commit -m "ui: add message and tool-use chip components"
```

---

### Task 26: Chat panel client component

**Files:** Create `src/ui/chat/ChatPanel.tsx`

- [ ] **Step 26.1: Create `src/ui/chat/ChatPanel.tsx`**

```tsx
'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Message } from './Message';
import { StructuredForm } from './StructuredForm';
import type { StructuredForm as StructuredFormType } from '@/server/agent/types';

type ChatItem =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; toolChips: { name: string; summary?: string }[]; form?: StructuredFormType };

type ServerEvent =
  | { type: 'message_delta'; text: string }
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; name: string; result: unknown }
  | { type: 'final'; text: string; form?: StructuredFormType }
  | { type: 'error'; error: string };

export function ChatPanel({ initial }: { initial: ChatItem[] }) {
  const t = useTranslations('Chat');
  const [items, setItems] = useState<ChatItem[]>(initial);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [items]);

  async function send(message: string) {
    if (!message.trim() || busy) return;
    setItems((prev) => [...prev, { kind: 'user', text: message }, { kind: 'assistant', text: '', toolChips: [] }]);
    setDraft('');
    setBusy(true);

    try {
      const resp = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message }),
      });
      if (!resp.ok || !resp.body) {
        setItems((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (last && last.kind === 'assistant') last.text = `[błąd: ${resp.status}]`;
          return next;
        });
        return;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n\n');
        buffer = lines.pop() ?? '';
        for (const block of lines) {
          if (!block.startsWith('data: ')) continue;
          const json = block.slice(6);
          let ev: ServerEvent;
          try {
            ev = JSON.parse(json);
          } catch {
            continue;
          }
          setItems((prev) => applyEvent(prev, ev));
        }
      }
    } finally {
      setBusy(false);
    }
  }

  function submitForm(answers: Record<string, { value: unknown; note?: string }>) {
    const lines = Object.entries(answers).map(([k, a]) => {
      const v = JSON.stringify(a.value);
      return a.note ? `- ${k}: ${v} (note: "${a.note}")` : `- ${k}: ${v}`;
    });
    const msg = `Form answers:\n${lines.join('\n')}`;
    send(msg);
  }

  return (
    <div className="flex flex-col h-[calc(100vh-7rem)]">
      <div ref={scrollRef} className="flex-1 overflow-y-auto flex flex-col gap-3 pb-3">
        {items.map((it, i) =>
          it.kind === 'user' ? (
            <Message key={i} role="user" text={it.text} />
          ) : (
            <div key={i} className="flex flex-col gap-2 items-start">
              <Message role="assistant" text={it.text || (busy && i === items.length - 1 ? t('thinking') : '')} toolChips={it.toolChips} />
              {it.form && <StructuredForm form={it.form} onSubmit={submitForm} />}
            </div>
          ),
        )}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(draft);
        }}
        className="flex gap-2 pt-2 border-t border-neutral-800"
      >
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={t('placeholder')}
          disabled={busy}
          className="flex-1"
        />
        <Button type="submit" disabled={busy || !draft.trim()}>
          {t('send')}
        </Button>
      </form>
    </div>
  );
}

function applyEvent(items: ChatItem[], ev: ServerEvent): ChatItem[] {
  const next = [...items];
  const lastIdx = next.length - 1;
  const last = next[lastIdx];
  if (!last || last.kind !== 'assistant') return next;
  const updated = { ...last };
  switch (ev.type) {
    case 'message_delta':
      updated.text = updated.text + ev.text;
      break;
    case 'tool_use':
      updated.toolChips = [...updated.toolChips, { name: ev.name }];
      break;
    case 'tool_result':
      // attach a short summary on the matching chip
      updated.toolChips = updated.toolChips.map((c, i, arr) =>
        i === arr.length - 1 ? { ...c, summary: 'OK' } : c,
      );
      break;
    case 'final':
      updated.text = ev.text;
      updated.form = ev.form;
      break;
    case 'error':
      updated.text = `[błąd: ${ev.error}]`;
      break;
  }
  next[lastIdx] = updated;
  return next;
}
```

- [ ] **Step 26.2: Commit**

```bash
git add src/ui/chat/ChatPanel.tsx
git commit -m "ui: add ChatPanel client component with SSE streaming"
```

---

### Task 27: Chat page wires it all together

**Files:** Create `src/app/(app)/chat/page.tsx`

- [ ] **Step 27.1: Create `src/app/(app)/chat/page.tsx`**

```tsx
import { redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { chatMessages } from '@/server/db/schema';
import { eq, desc } from 'drizzle-orm';
import { ChatPanel } from '@/ui/chat/ChatPanel';

export const dynamic = 'force-dynamic';

export default async function ChatPage() {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');

  const rows = await db
    .select({ role: chatMessages.role, content: chatMessages.content, metadata: chatMessages.metadata })
    .from(chatMessages)
    .where(eq(chatMessages.userId, session.user.id))
    .orderBy(desc(chatMessages.createdAt))
    .limit(40);

  const initial = rows.reverse().map((m) => {
    const md = m.metadata as { form?: unknown } | null;
    if (m.role === 'user') {
      return { kind: 'user' as const, text: m.content };
    }
    return {
      kind: 'assistant' as const,
      text: m.content,
      toolChips: [],
      ...(md?.form ? { form: md.form as never } : {}),
    };
  });

  return <ChatPanel initial={initial} />;
}
```

- [ ] **Step 27.2: Smoke run**

```bash
pnpm dev
```

Visit `http://localhost:3000`. Should redirect to /login → Google → /chat. Send "Cześć, jak masz na imię?". Expect: streaming Polish response from the agent. Try sending "Użyj narzędzia echo i powiedz 'ping'" — verify a chip appears for the echo tool call and the agent then responds with "pong" or similar.

Open psql in another terminal to verify persistence:

```bash
docker compose -f compose.dev.yml exec db psql -U app -d fitness -c "SELECT role, left(content, 80) FROM chat_messages ORDER BY created_at;"
```

Expected: rows for both user and assistant turns. Also:

```bash
docker compose -f compose.dev.yml exec db psql -U app -d fitness -c "SELECT model, in_tokens, out_tokens, cost_usd FROM llm_calls ORDER BY ts DESC LIMIT 5;"
```

Expected: at least one row.

- [ ] **Step 27.3: Commit**

```bash
git add src/app/\(app\)/chat
git commit -m "chat: add chat page that wires SSE streaming + persistence"
```

---

### Task 28: P1 smoke test checklist (manual)

No automation; this is a manual checklist to run before declaring P1 done.

- [ ] **Step 28.1: Clean-room verification**

```bash
docker compose -f compose.dev.yml down -v
rm -rf .next
docker compose -f compose.dev.yml up -d
pnpm db:migrate
pnpm dev
```

Walk through:
1. Visit `/` → redirected to `/login`. Page shows "Zaloguj się" + Google button. ✓
2. Click Google button → OAuth → back to `/chat`. ✓
3. Bottom nav shows 6 tabs in Polish; current tab highlighted. ✓
4. Send a Polish chat message, observe streaming reply. ✓
5. Ask the agent to use the echo tool ("zawołaj echo z 'ping'") — observe the tool-use chip and continued response. ✓
6. Refresh `/chat` — message history persists from DB. ✓
7. Tap other tabs (Dziś, Plan, etc.) — each renders "Wkrótce". ✓
8. Logout via going to `/api/auth/signout?callbackUrl=/login` → redirected back to login. ✓

If any step fails: do not declare P1 done; file an issue, fix, then re-run the checklist.

- [ ] **Step 28.2: Run full test suite**

```bash
pnpm test
```

Expected: all passing.

- [ ] **Step 28.3: Lint + typecheck**

```bash
pnpm lint
pnpm tsc --noEmit
```

Expected: no errors. Fix any that appear.

- [ ] **Step 28.4: Final commit + tag**

```bash
git add -A
git commit --allow-empty -m "chore: P1 foundation complete"
git tag p1-foundation
```

---

## P1 done means

You can: log in with Google, land on a Polish-language chat, send a message, see streaming agent response, observe the agent calling the `echo` tool, see your history persist across refreshes, tap the other nav tabs and see Polish stub pages, see LLM call costs accumulating in the `llm_calls` table.

You cannot yet: have the agent remember anything across conversations beyond raw chat history; modify a profile, goal, plan, workbook, or KB; log a session; view a chart. All of that is P2 and beyond.

---

## Self-review notes

- Spec sections covered in P1: 3 (stack), 4.1, 4.2 (skeleton), 4.3 (sync path only), parts of 6.1 (NextAuth + chat_messages + agent_audit + llm_calls subset), 7.1 (loop), 7.2 (minimal context), 7.4 (system prompt), 7.5 (form schema parsing + UI rendering), 8.1 (nav), 8.8 (chat view), 8.9 (forms), 9 (i18n), 10.1 (compose.dev), 10.3 (migrations script), 10.4 (local dev), 10.7 (llm_calls table populated).
- Not in P1 (deferred to later phases): all other app tables (user_profile, goal_profile, goal_workbook, plan_items, charts), all other tools (only echo wired), async job runner, Today/Plan/Workbook/Charts/KB real renders, close-day flow, plan-mutation validators, internal cost page, prod compose.yml, deploy flow.
- All code samples are complete (no `// TODO`, no `// ...rest`). The few "if the type doesn't match, add this declaration" notes are concrete fallbacks tied to a specific compiler error.
- Each task ends with a `git commit` with a focused message.
- Tests precede implementations (TDD) for: echo tool, form fence extractor, agent loop, StructuredForm UI.
