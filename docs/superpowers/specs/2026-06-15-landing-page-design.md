# Landing page — design

**Date:** 2026-06-15
**Status:** approved (brainstorm), pending implementation plan
**Owner:** project author

## Overview

Replace the Next.js boilerplate at `/` with a real, mobile-first marketing landing page for the app — now branded **"Trener osobisty"**. The page sells the product's core idea: you state a goal in plain language and a personal coach drives everything (asking questions, building the plan, adapting daily) with **almost no typing** from you. A single CTA logs the user in via Google. The whitelist (email allowlist) stays fully in force.

This is a single, self-contained page plus an app-wide product rename. No new dependencies, no DB/schema changes, no screenshot pipeline.

### Goals

- A polished, modern, mobile-first landing at the public root `/` that also works well on desktop.
- Communicate the differentiator: **coach-driven, low-typing** — structured questionnaires, in-context questions, technique videos, photos — "essential chat, but not a chatbot."
- One CTA ("Zaloguj się" / "Zrealizuj swój cel") that triggers Google sign-in; the whitelist still gates access.
- In-app "renders" are **recreated as responsive HTML/CSS** (not captured screenshots), styled to read as the real app screens.
- Rename the user-facing product from "Trener AI" / "Fitness AI Coach" to **"Trener osobisty"** everywhere it surfaces.

### Non-goals / out of scope

- No screenshot/Playwright capture pipeline; the renders are hand-built components.
- No pricing, testimonials, social-proof, or signup form (invite-only, n=1).
- No redesign of the existing `/login` page beyond the rename string change; it remains the bare Google-button + `AccessDenied` error surface.
- No changes to the app's monochrome theme tokens in `globals.css`. The landing's aurora palette is local to landing components.
- No new auth provider, no change to the allowlist mechanism.

## Visual direction

**Aurora glow** (dark base, a colored gradient glow behind the hero, glassy/"premium AI product" feel, gradient on the headline word). Palette is violet→blue (`#8b5cf6`/`#6366f1`/`#a78bfa`/`#60a5fa`) over near-black (`#0b0a12`/`#14111f`), with the app's existing sky-blue (`rgb(56 189 248)`) reused for chart lines so the recreated chart matches the real one. Recreated app screens sit inside **glass phone frames** with a soft violet glow.

This palette lives only in landing components (Tailwind arbitrary values / a small scoped set). It must not alter the app's monochrome design tokens.

## Page structure & copy

Mobile-first single column. On desktop, the feature blocks alternate (render left / copy right, then swap); max content width ~`max-w-5xl`/`6xl` centered. All copy below is canonical Polish and belongs in the `Landing` i18n namespace.

1. **Nav** (sticky, minimal): wordmark **"Trener osobisty"** (with a small mark) + a secondary "Zaloguj się" button (same sign-in action as the hero CTA).

2. **Hero** (aurora glow):
   - Eyebrow: `Trener osobisty · plan na dziś`
   - Headline: **Zrealizuj swój cel.** ("swój cel." in the violet→blue gradient)
   - Subhead: `Powiedz, co chcesz osiągnąć. Trener dopytuje, układa plan i prowadzi Cię dzień po dniu — prawie bez pisania.`
   - Primary CTA: **Zaloguj się →** · secondary anchor: `Zobacz jak działa ↓` (scrolls to "Jak to działa")
   - Hero render (in a phone frame): the **coach asking + tap-to-answer chips**, e.g. "Ile razy w tygodniu możesz trenować?" → chips `2× / 3× / 4× / 5×`; "Masz drążek w domu?" → chips `Tak / Nie / Na siłowni`; a "Wyślij odpowiedzi" button. This sells "not a chatbot" in the first second.

3. **Jak to działa** — 3 steps:
   1. `Opisz cel — jednym zdaniem.`
   2. `Odpowiadasz na pytania kliknięciem.`
   3. `Dostajesz plan i codzienne korekty.`

4. **Feature blocks** (alternating), each = heading + one-line copy + a recreated screen render:
   - **Trener pyta — Ty wybierasz** — `Zamiast pisać elaboraty, klikasz odpowiedzi. Trener sam dopytuje o resztę.` Render: a structured-form mini (question + option chips + "Wyślij odpowiedzi"), mirroring `StructuredForm`.
   - **Pytania w kontekście** — `Dopytujesz przy konkretnym ćwiczeniu — trener zna sytuację bez tłumaczenia od zera.` Render: a today exercise row with an inline coach reply (mirrors `ExerciseChatSheet`).
   - **Wideo techniki do każdego ćwiczenia** — `Nie wiesz jak wykonać ruch? Sprawdzony filmik czeka przy nazwie.` Render: exercise rows where the name is a video link with a play affordance (mirrors `ExerciseVideoLink`).
   - **Pokaż zdjęciem** — `Sprzęt, technika, postępy — wrzuć zdjęcie, trener je „widzi" i wykorzysta.` Render: a chat with a photo thumbnail + coach note ("Widzę kettlebell 16 kg — użyjemy go w planie.").

5. **Outputs trio** — heading `A wszystko zamienia się w plan i postępy`, then three compact cards in a row:
   - **Plan na dziś** — a task list (mirrors the today plan-item cards / a logged session: serie · powt. · ciężar · mood).
   - **Tydzień** — a 7-col week grid with type-icon dots and an amber "today" ring (mirrors `PlanWeekGrid`/`PlanDayCell`).
   - **Postępy** — a sky-blue line trending up (mirrors `ChartCard`'s recharts line).

6. **Closing CTA** (aurora glow): `Twój cel czeka.` + button **Zrealizuj swój cel →** + small note **🔒 Dostęp na zaproszenie** (honest about the whitelist so a non-allowed clicker isn't surprised by `AccessDenied`).

7. **Footer** (minimal): `Trener osobisty · 2026`.

The renders are *stylized recreations* using the app's real card language (`rounded-lg border border-neutral-800 bg-neutral-900/40`, etc.) but fed hardcoded Polish demo data. They are not pixel-exact and need not stay in sync with the app automatically.

## Routing & auth

`src/app/page.tsx` (currently boilerplate) becomes the landing — a **server component** that does double duty:

- **Authenticated request → smart redirect** (the user never sees the landing, per decision):
  1. Resolve the active goal via `getActiveGoal(userId)`.
  2. No active goal → `redirect('/chat')` (onboarding happens in chat).
  3. Otherwise query today's plan item for that goal (`plan_items` where `goal_id = active.id AND planned_date = todayLocalIso()`; at most one row per the `plan_items_goal_date_uq` unique index).
  4. `redirect(item?.status === 'planned' ? '/today' : '/chat')` — "today not done" = a still-`planned` item exists.
- **Unauthenticated request → render the landing.**

The decision is factored into a pure, unit-testable helper so the DB I/O stays in the page:

```ts
// returns the post-login destination
export function landingTarget(input: { hasGoal: boolean; todayItemStatus: string | null }): '/today' | '/chat' {
  if (!input.hasGoal) return '/chat';
  return input.todayItemStatus === 'planned' ? '/today' : '/chat';
}
```

**CTA → sign-in.** Both CTAs are `<form action={serverAction}>` calling `signIn('google', { redirectTo: '/' })` (same pattern as the current login page). After Google returns, `/` re-runs and the smart redirect routes the (now authenticated) user to `/today` or `/chat`. One entry point handles both the marketing page and post-login routing.

**Whitelist unchanged.** A non-allowed Google account still fails the `signIn` callback (`isEmailAllowed`) and lands on the existing `/login?error=AccessDenied` page (NextAuth `pages.error = '/login'`). No change to allowlist logic or `/login` behavior.

**Middleware — one change.** Today the middleware bounces every unauthenticated request (except `/login`) to `/login`. Make `/` public too so logged-out visitors can see the landing:

- Add `isPublic = pathname === '/' || pathname === '/login'`.
- Change the unauth gate from `if (!isLoggedIn && !isLoginPage)` to `if (!isLoggedIn && !isPublic)`.
- Everything else stays: allowlist revocation block, the `isLoggedIn && isLoginPage → /chat` redirect, the matcher, the Node runtime. (Authenticated `/` requests fall through to the page, which performs the smart redirect.)

## Product rename → "Trener osobisty"

Concrete touchpoints (all user-visible):

- `src/app/layout.tsx` metadata: `title: 'Fitness AI Coach'` → `'Trener osobisty'`; `description: 'Twój osobisty trener AI'` → `'Twój osobisty trener'`.
- `messages/pl.json` → `Header.appTitle`: `"Trener AI"` → `"Trener osobisty"`.
- `messages/pl.json` → `Login.subtitle`: `"Twój osobisty trener AI"` → `"Twój osobisty trener"` (drops the "AI" framing, consistent with the "not a chatbot" positioning).
- Landing wordmark + hero eyebrow use "Trener osobisty" (new `Landing` strings).

The landing page may also export its own `metadata` (marketing title/description) for the `/` route.

## Components & file layout

New, presentational, **zero imports from `src/server`** (pure client/server-safe UI with hardcoded demo data):

```
src/ui/landing/
  Landing.tsx            # composes all sections (server component is fine; sections are static)
  Nav.tsx
  Hero.tsx
  HowItWorks.tsx
  FeatureBlock.tsx       # reusable: heading + copy + render slot, alternating side
  OutputsTrio.tsx
  ClosingCta.tsx
  Footer.tsx
  PhoneFrame.tsx         # glass device frame with aurora glow
  renders/
    RenderQuestionnaire.tsx   # coach question + option chips + "Wyślij odpowiedzi"
    RenderInContext.tsx       # exercise row + inline coach reply
    RenderVideo.tsx           # exercise rows with play/video link
    RenderPhoto.tsx           # chat with photo thumbnail + coach note
    RenderToday.tsx           # plan-na-dziś task list / logged session
    RenderWeek.tsx            # 7-col week grid
    RenderChart.tsx           # sky-blue line trending up (static SVG, not recharts)
  SignInButton.tsx       # form + server action wrapper (or pass the action down)
  landingTarget.ts       # pure decision helper (above)
```

- `src/app/page.tsx`: landing + smart-redirect logic (uses `auth()`, `getActiveGoal`, `todayLocalIso`, `db`/`planItems`, `landingTarget`, `redirect`).
- The chart render is a **static inline SVG**, not a recharts `ResponsiveContainer`, to keep the landing free of client-side chart fetching.

## i18n

All landing copy goes in a new `Landing` namespace in `messages/pl.json` (no hardcoded Polish in components, per project rule). Consumed via `getTranslations('Landing')` (server) where used.

## Testing

- **Unit** (`tests/`): `landingTarget` truth table — no goal → `/chat`; goal + today `planned` → `/today`; goal + today `done`/`skipped`/no-item (`null`) → `/chat`.
- **e2e** (`e2e/walkthrough.spec.ts` or a new spec):
  - Logged-out visit to `/` renders the hero (assert the headline "Zrealizuj swój cel." and a visible "Zaloguj się" CTA) — no redirect to `/login`.
  - Logged-in visit to `/` (via `devLogin`) redirects into the app (lands on `/chat` for a fresh user with no active goal/plan).
- Run host vitest + e2e before any deploy (no CI).

## Risks & edge cases

- **Authenticated user can't see their own landing** (they're always redirected). Accepted; view logged-out / incognito to iterate. (The "show landing + enter app" alternative was considered and declined.)
- **Onboarding-incomplete users** (profile empty but somehow an active goal): `getActiveGoal` returning a goal is treated as "onboarded enough" to route to `/today`/`/chat`; the chat onboarding still owns profile completion. Mirrors `requireOnboarded`'s reliance on an active goal.
- **Middleware DB cost**: unchanged — the smart-redirect query runs in the page (server component), only on `/`, only when authenticated; the middleware change is a pure path check.
- **Render drift**: recreated screens may diverge from the real UI over time. Accepted — they're marketing renders, not a source of truth.

## Files touched (summary)

- `src/app/page.tsx` — rewritten (landing + smart redirect).
- `src/app/layout.tsx` — metadata rename.
- `src/middleware.ts` — make `/` public for unauth (one branch).
- `src/ui/landing/**` — new components + `landingTarget.ts`.
- `messages/pl.json` — new `Landing` namespace; rename `Header.appTitle`, `Login.subtitle`.
- `tests/**` — `landingTarget` unit test.
- `e2e/**` — landing render + redirect e2e.
