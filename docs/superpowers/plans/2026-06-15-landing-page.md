# Landing Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the boilerplate at `/` with a mobile-first "Trener osobisty" marketing landing page (aurora-glow direction, recreated app renders, coach-driven low-typing framing) whose CTA logs the user in, plus an app-wide product rename.

**Architecture:** `src/app/page.tsx` becomes a server component that smart-redirects authenticated users into the app (`/today` if today is unfinished, else `/chat`) and renders the marketing `Landing` for everyone else. The CTA is a server action calling `signIn('google', { redirectTo: '/' })`; the whitelist still gates access at the NextAuth `signIn` callback. The landing UI lives in `src/ui/landing/` as pure presentational components with hardcoded demo data and a locally-scoped aurora palette (no `globals.css` token changes).

**Tech Stack:** Next.js 16 App Router, React 19 server components, Tailwind v4 (arbitrary values for the aurora palette), next-intl (`Landing` namespace), NextAuth v5, Drizzle, Vitest, Playwright.

**Reference spec:** `docs/superpowers/specs/2026-06-15-landing-page-design.md`

---

## File Structure

**Create:**
- `src/ui/landing/landingTarget.ts` — pure post-login route decision.
- `src/ui/landing/signin.tsx` — `signInAction` server action + `SignInButton` wrapper.
- `src/ui/landing/PhoneFrame.tsx` — glass device frame with aurora glow.
- `src/ui/landing/Renders.tsx` — the seven recreated app-screen mini-components (questionnaire, in-context, video, photo, today, week, chart).
- `src/ui/landing/sections.tsx` — `Nav`, `Hero`, `HowItWorks`, `FeatureBlock`, `OutputsTrio`, `ClosingCta`, `Footer`.
- `src/ui/landing/Landing.tsx` — composes the page from the sections.
- `tests/ui/landing/landingTarget.test.ts` — unit test for the decision helper.
- `e2e/landing.spec.ts` — logged-out renders hero, logged-in redirects.

**Modify:**
- `src/app/page.tsx` — rewrite: auth + smart redirect + `<Landing/>`.
- `src/app/layout.tsx:6-9` — metadata rename.
- `src/middleware.ts:12,42` — make `/` public for unauthenticated visitors.
- `messages/pl.json` — add `Landing` namespace; rename `Header.appTitle` and `Login.subtitle`.

**Decomposition note (deviation from spec):** the spec sketched a `renders/` folder of 7 files and separate section files. They are small and change together, so this plan consolidates them into `Renders.tsx` and `sections.tsx`. Same components, fewer files.

**Palette tokens used throughout** (Tailwind arbitrary values / inline style — keep consistent):
- backgrounds `#0b0a12`, `#14111f`, card `#171527`, border `#2a2440` / `#3a2f63`
- text `#e9e7f0` (primary), `#bcb8cc` (muted), `#8b82b3` (labels)
- accents violet `#8b5cf6`, indigo `#6366f1`, light violet `#a78bfa`, blue `#60a5fa`, chart sky `#38bdf8`, amber today-ring `#fbbf24`
- hero/closing glow: `radial-gradient(120% 90% at 80% -20%, #3b2a6b 0%, #14101f 55%, #0b0a12 100%)`

---

## Task 1: `landingTarget` decision helper (TDD)

**Files:**
- Create: `src/ui/landing/landingTarget.ts`
- Test: `tests/ui/landing/landingTarget.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// tests/ui/landing/landingTarget.test.ts
import { describe, it, expect } from 'vitest';
import { landingTarget } from '@/ui/landing/landingTarget';

describe('landingTarget', () => {
  it('no active goal → /chat (onboarding)', () => {
    expect(landingTarget({ hasGoal: false, todayItemStatus: null })).toBe('/chat');
    expect(landingTarget({ hasGoal: false, todayItemStatus: 'planned' })).toBe('/chat');
  });

  it('goal + today still planned → /today', () => {
    expect(landingTarget({ hasGoal: true, todayItemStatus: 'planned' })).toBe('/today');
  });

  it('goal + today done/skipped/absent → /chat', () => {
    expect(landingTarget({ hasGoal: true, todayItemStatus: 'done' })).toBe('/chat');
    expect(landingTarget({ hasGoal: true, todayItemStatus: 'skipped' })).toBe('/chat');
    expect(landingTarget({ hasGoal: true, todayItemStatus: null })).toBe('/chat');
  });
});
```

- [ ] **Step 2: Run the test, verify it fails**

Run: `pnpm test -- landingTarget`
Expected: FAIL — `Cannot find module '@/ui/landing/landingTarget'`.

- [ ] **Step 3: Implement the helper**

```ts
// src/ui/landing/landingTarget.ts

// Post-login destination. "Today not done" = a still-`planned` plan item exists for
// today (there is at most one plan item per day per the plan_items_goal_date_uq index).
// No active goal → send to chat, where onboarding lives.
export function landingTarget(input: {
  hasGoal: boolean;
  todayItemStatus: string | null;
}): '/today' | '/chat' {
  if (!input.hasGoal) return '/chat';
  return input.todayItemStatus === 'planned' ? '/today' : '/chat';
}
```

- [ ] **Step 4: Run the test, verify it passes**

Run: `pnpm test -- landingTarget`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/ui/landing/landingTarget.ts tests/ui/landing/landingTarget.test.ts
git commit -m "ui: landingTarget post-login route helper"
```

---

## Task 2: i18n `Landing` namespace + product rename

**Files:**
- Modify: `messages/pl.json`
- Modify: `src/app/layout.tsx:6-9`

- [ ] **Step 1: Rename existing brand strings in `messages/pl.json`**

In the `Login` namespace, change `subtitle`:
```json
"subtitle": "Twój osobisty trener",
```
In the `Header` namespace, change `appTitle`:
```json
"appTitle": "Trener osobisty",
```

- [ ] **Step 2: Add the `Landing` namespace to `messages/pl.json`** (add as a new top-level key)

```json
"Landing": {
  "brand": "Trener osobisty",
  "navSignIn": "Zaloguj się",
  "heroEyebrow": "Trener osobisty · plan na dziś",
  "heroTitleLead": "Zrealizuj",
  "heroTitleAccent": "swój cel.",
  "heroSubtitle": "Powiedz, co chcesz osiągnąć. Trener dopytuje, układa plan i prowadzi Cię dzień po dniu — prawie bez pisania.",
  "heroCta": "Zaloguj się",
  "heroSecondary": "Zobacz jak działa",
  "send": "Wyślij odpowiedzi",
  "heroQ1": "Ile razy w tygodniu możesz trenować?",
  "heroQ2": "Masz drążek w domu?",
  "heroQ2OptYes": "Tak",
  "heroQ2OptNo": "Nie",
  "heroQ2OptGym": "Na siłowni",
  "howTitle": "Jak to działa",
  "howStep1": "Opisz cel — jednym zdaniem.",
  "howStep2": "Odpowiadasz na pytania kliknięciem.",
  "howStep3": "Dostajesz plan i codzienne korekty.",
  "featQuestionnaireTitle": "Trener pyta — Ty wybierasz",
  "featQuestionnaireBody": "Zamiast pisać elaboraty, klikasz odpowiedzi. Trener sam dopytuje o resztę.",
  "featQuestionnaireQ": "Jak się dziś czujesz?",
  "featContextTitle": "Pytania w kontekście",
  "featContextBody": "Dopytujesz przy konkretnym ćwiczeniu — trener zna sytuację bez tłumaczenia od zera.",
  "featContextExercise": "Podciągnięcia",
  "featContextReply": "Boli Cię nadgarstek? Pokażę regresję.",
  "featVideoTitle": "Wideo techniki do każdego ćwiczenia",
  "featVideoBody": "Nie wiesz jak wykonać ruch? Sprawdzony filmik czeka przy nazwie.",
  "featVideoEx1": "Martwy ciąg",
  "featVideoEx2": "Przysiad ze sztangą",
  "featPhotoTitle": "Pokaż zdjęciem",
  "featPhotoBody": "Sprzęt, technika, postępy — wrzuć zdjęcie, trener je „widzi” i wykorzysta.",
  "featPhotoReply": "Widzę kettlebell 16 kg — użyjemy go w planie.",
  "outputsTitle": "A wszystko zamienia się w plan i postępy",
  "outputsPlanLabel": "Plan na dziś",
  "outputsPlanItem1": "Rozgrzewka",
  "outputsPlanItem2": "Podciągnięcia 3×5",
  "outputsPlanItem3": "Plank 3×40 s",
  "outputsWeekLabel": "Tydzień",
  "outputsProgressLabel": "Postępy",
  "closingTitle": "Twój cel czeka.",
  "closingCta": "Zrealizuj swój cel",
  "inviteOnly": "Dostęp na zaproszenie",
  "footer": "Trener osobisty · 2026"
}
```

- [ ] **Step 3: Rename the app metadata in `src/app/layout.tsx`**

Replace lines 6-9:
```ts
export const metadata: Metadata = {
  title: 'Trener osobisty',
  description: 'Twój osobisty trener',
};
```

- [ ] **Step 4: Verify JSON parses and types compile**

Run: `node -e "JSON.parse(require('fs').readFileSync('messages/pl.json','utf8')); console.log('ok')"`
Expected: `ok`.
Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add messages/pl.json src/app/layout.tsx
git commit -m "i18n: rename product to Trener osobisty; add Landing namespace"
```

---

## Task 3: `signin.tsx` + `PhoneFrame.tsx`

**Files:**
- Create: `src/ui/landing/signin.tsx`
- Create: `src/ui/landing/PhoneFrame.tsx`

- [ ] **Step 1: Create the sign-in action + button**

```tsx
// src/ui/landing/signin.tsx
import { signIn } from '@/server/auth';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

// After Google returns, land back on `/`; the root page's smart redirect routes the
// now-authenticated user to /today or /chat. Whitelist is enforced by the signIn callback.
export async function signInAction() {
  'use server';
  await signIn('google', { redirectTo: '/' });
}

export function SignInButton({
  label,
  variant = 'solid',
  className,
}: {
  label: string;
  variant?: 'solid' | 'ghost';
  className?: string;
}) {
  return (
    <form action={signInAction}>
      <Button
        type="submit"
        size="lg"
        className={cn(
          'rounded-full font-semibold',
          variant === 'solid'
            ? 'bg-gradient-to-r from-[#8b5cf6] to-[#6366f1] text-white shadow-[0_8px_30px_-10px_#8b5cf6] hover:opacity-90'
            : 'border border-[#4a3f73] bg-transparent text-[#d9d4ec] hover:bg-white/5',
          className,
        )}
      >
        {label}
      </Button>
    </form>
  );
}
```

- [ ] **Step 2: Create the phone frame**

```tsx
// src/ui/landing/PhoneFrame.tsx
import type { ReactNode } from 'react';

// Glass device frame with a soft violet glow. `children` is the recreated screen.
export function PhoneFrame({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={`mx-auto w-[230px] rounded-[30px] border-[7px] border-[#211c36] bg-[#0c0a14] p-2.5 shadow-[0_30px_80px_-24px_#8b5cf688] ${className ?? ''}`}
    >
      <div className="flex h-[420px] flex-col gap-2 overflow-hidden rounded-[22px] border border-[#2a2440] bg-[#111018] p-3">
        {children}
      </div>
    </div>
  );
}
```

- [ ] **Step 3: Verify it compiles**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/ui/landing/signin.tsx src/ui/landing/PhoneFrame.tsx
git commit -m "ui: landing sign-in button + phone frame"
```

---

## Task 4: `Renders.tsx` — recreated app screens

**Files:**
- Create: `src/ui/landing/Renders.tsx`

These are pure presentational recreations that mirror the real app's card language. They take their Polish copy via props (the section components pass translated strings) so no Polish is hardcoded here.

- [ ] **Step 1: Create `Renders.tsx`**

```tsx
// src/ui/landing/Renders.tsx
// Recreated app-screen fragments for the landing. Pure presentational; Polish strings
// are passed in by the section components (which read the Landing i18n namespace).

function Bubble({ children, who = 'ai' }: { children: React.ReactNode; who?: 'ai' | 'me' }) {
  return (
    <div
      className={
        who === 'ai'
          ? 'max-w-[92%] self-start rounded-xl bg-[#1b1830] px-3 py-2 text-[11px] text-[#cfc9e3]'
          : 'max-w-[80%] self-end rounded-xl bg-[#3b2f63] px-3 py-2 text-[11px] text-[#efeaff]'
      }
    >
      {children}
    </div>
  );
}

function Chip({ label, selected = false }: { label: string; selected?: boolean }) {
  return (
    <span
      className={
        selected
          ? 'rounded-full border border-[#8b5cf6] bg-[#8b5cf6] px-2.5 py-1 text-[10px] font-medium text-white'
          : 'rounded-full border border-[#4a3f73] bg-[#1a1730] px-2.5 py-1 text-[10px] text-[#d9d4ec]'
      }
    >
      {label}
    </span>
  );
}

function SendPill({ label }: { label: string }) {
  return (
    <span className="mt-auto self-end rounded-full bg-gradient-to-r from-[#8b5cf6] to-[#6366f1] px-3 py-1.5 text-[10px] font-semibold text-white">
      {label}
    </span>
  );
}

// Hero: the coach asks, you tap.
export function RenderHero(props: {
  q1: string;
  q2: string;
  q2opts: string[];
  send: string;
}) {
  return (
    <>
      <Bubble>{props.q1}</Bubble>
      <div className="flex flex-wrap gap-1.5">
        <Chip label="2×" />
        <Chip label="3×" selected />
        <Chip label="4×" />
        <Chip label="5×" />
      </div>
      <Bubble>{props.q2}</Bubble>
      <div className="flex flex-wrap gap-1.5">
        {props.q2opts.map((o, i) => (
          <Chip key={o} label={o} selected={i === 0} />
        ))}
      </div>
      <SendPill label={props.send} />
    </>
  );
}

export function RenderQuestionnaire(props: { q: string; send: string }) {
  return (
    <>
      <Bubble>{props.q}</Bubble>
      <div className="flex flex-wrap gap-1.5">
        <Chip label="😴" />
        <Chip label="🙂" selected />
        <Chip label="💪" />
      </div>
      <SendPill label={props.send} />
    </>
  );
}

export function RenderInContext(props: { exercise: string; reply: string }) {
  return (
    <>
      <div className="flex items-center justify-between rounded-md border border-[#2a2440] bg-[#171527] px-2.5 py-2 text-[11px]">
        <span>{props.exercise}</span>
        <span className="text-[#a78bfa]">?</span>
      </div>
      <Bubble>{props.reply}</Bubble>
    </>
  );
}

function VideoRow({ name }: { name: string }) {
  return (
    <div className="flex items-center justify-between rounded-md border border-[#2a2440] bg-[#171527] px-2.5 py-2 text-[11px]">
      <span className="text-[#c4b5fd] underline decoration-[#4a3f73] underline-offset-2">{name}</span>
      <span className="grid size-5 place-items-center rounded bg-[#8b5cf6] text-[9px] text-white">▶</span>
    </div>
  );
}

export function RenderVideo(props: { ex1: string; ex2: string }) {
  return (
    <>
      <div className="h-20 rounded-lg bg-gradient-to-br from-[#3b2f63] to-[#1b1830]" />
      <VideoRow name={props.ex1} />
      <VideoRow name={props.ex2} />
    </>
  );
}

export function RenderPhoto(props: { reply: string }) {
  return (
    <>
      <div className="h-28 rounded-lg bg-gradient-to-br from-[#3b2f63] to-[#14111f]" />
      <Bubble>{props.reply}</Bubble>
    </>
  );
}

// Today: plan-na-dziś list with a logged session line.
export function RenderToday(props: { label: string; items: string[] }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-[9px] uppercase tracking-[0.14em] text-[#8b82b3]">{props.label}</p>
      {props.items.map((it, i) => (
        <div
          key={it}
          className="flex items-center justify-between rounded-md border border-[#2a2440] bg-[#171527] px-2 py-1.5 text-[10px] text-[#cfc9e3]"
        >
          <span>{it}</span>
          <span className="text-[#86efac]">{i === 0 ? '✓' : ''}</span>
        </div>
      ))}
    </div>
  );
}

// Week grid: 7 columns; one cell ringed as "today".
export function RenderWeek(props: { label: string }) {
  const cells = Array.from({ length: 14 });
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-[9px] uppercase tracking-[0.14em] text-[#8b82b3]">{props.label}</p>
      <div className="grid grid-cols-7 gap-1">
        {cells.map((_, i) => (
          <div
            key={i}
            className={`aspect-square rounded-sm bg-[#1b1830] ${i === 2 ? 'outline outline-[1.5px] outline-[#fbbf24aa]' : ''}`}
          />
        ))}
      </div>
    </div>
  );
}

// Progress: static sky-blue line trending up (matches ChartCard's stroke color).
export function RenderChart(props: { label: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-[9px] uppercase tracking-[0.14em] text-[#8b82b3]">{props.label}</p>
      <div className="h-24 rounded-md bg-gradient-to-b from-[#1b1830] to-[#14111f] p-1">
        <svg viewBox="0 0 100 60" preserveAspectRatio="none" className="h-full w-full">
          <polyline
            points="2,52 20,44 38,46 56,30 76,20 98,8"
            fill="none"
            stroke="#38bdf8"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    </div>
  );
}
```

- [ ] **Step 2: Verify it compiles**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/ui/landing/Renders.tsx
git commit -m "ui: landing recreated app-screen renders"
```

---

## Task 5: `sections.tsx` — page sections

**Files:**
- Create: `src/ui/landing/sections.tsx`

- [ ] **Step 1: Create `sections.tsx`**

```tsx
// src/ui/landing/sections.tsx
import { getTranslations } from 'next-intl/server';
import { PhoneFrame } from './PhoneFrame';
import { SignInButton } from './signin';
import {
  RenderHero,
  RenderQuestionnaire,
  RenderInContext,
  RenderVideo,
  RenderPhoto,
  RenderToday,
  RenderWeek,
  RenderChart,
} from './Renders';

const GLOW = {
  background:
    'radial-gradient(120% 90% at 80% -20%, #3b2a6b 0%, #14101f 55%, #0b0a12 100%)',
};

export async function Nav() {
  const t = await getTranslations('Landing');
  return (
    <header className="sticky top-0 z-20 border-b border-[#2a2440]/60 bg-[#0b0a12]/80 backdrop-blur">
      <div className="mx-auto flex max-w-5xl items-center justify-between px-5 py-3">
        <span className="text-sm font-bold tracking-tight text-[#e9e7f0]">◆ {t('brand')}</span>
        <SignInButton label={t('navSignIn')} variant="ghost" className="px-4 py-1.5 text-xs" />
      </div>
    </header>
  );
}

export async function Hero() {
  const t = await getTranslations('Landing');
  return (
    <section
      className="relative overflow-hidden border-b border-[#3a2f63]/40 px-5 pb-20 pt-14"
      style={GLOW}
    >
      <div className="mx-auto grid max-w-5xl items-center gap-10 md:grid-cols-2">
        <div>
          <p className="text-[11px] uppercase tracking-[0.14em] text-[#8b82b3]">{t('heroEyebrow')}</p>
          <h1 className="mt-4 text-4xl font-bold leading-[1.03] tracking-tight text-[#fafafa] sm:text-5xl">
            {t('heroTitleLead')}{' '}
            <span className="bg-gradient-to-r from-[#a78bfa] to-[#60a5fa] bg-clip-text text-transparent">
              {t('heroTitleAccent')}
            </span>
          </h1>
          <p className="mt-4 max-w-md text-base leading-relaxed text-[#bcb8cc]">{t('heroSubtitle')}</p>
          <div className="mt-7 flex flex-wrap items-center gap-3">
            <SignInButton label={`${t('heroCta')} →`} />
            <a href="#jak-to-dziala" className="text-sm text-[#c4b5fd] hover:text-[#d9d4ec]">
              {t('heroSecondary')} ↓
            </a>
          </div>
        </div>
        <PhoneFrame className="md:ml-auto">
          <RenderHero
            q1={t('heroQ1')}
            q2={t('heroQ2')}
            q2opts={[t('heroQ2OptYes'), t('heroQ2OptNo'), t('heroQ2OptGym')]}
            send={t('send')}
          />
        </PhoneFrame>
      </div>
    </section>
  );
}

export async function HowItWorks() {
  const t = await getTranslations('Landing');
  const steps = [t('howStep1'), t('howStep2'), t('howStep3')];
  return (
    <section id="jak-to-dziala" className="mx-auto max-w-5xl px-5 py-16">
      <h2 className="text-center text-2xl font-semibold text-[#e9e7f0]">{t('howTitle')}</h2>
      <div className="mt-8 grid gap-4 sm:grid-cols-3">
        {steps.map((s, i) => (
          <div key={s} className="rounded-2xl border border-[#2a2440] bg-[#14111f] p-5">
            <span className="text-2xl font-bold text-[#a78bfa]">{i + 1}</span>
            <p className="mt-2 text-sm text-[#cfc9e3]">{s}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

// Alternating feature block: render on one side, copy on the other.
export function FeatureBlock({
  title,
  body,
  render,
  flip = false,
}: {
  title: string;
  body: string;
  render: React.ReactNode;
  flip?: boolean;
}) {
  return (
    <div className="mx-auto grid max-w-5xl items-center gap-8 px-5 py-10 md:grid-cols-2">
      <div className={flip ? 'md:order-2' : ''}>
        <PhoneFrame>{render}</PhoneFrame>
      </div>
      <div className={flip ? 'md:order-1' : ''}>
        <h3 className="text-2xl font-semibold text-[#e9e7f0]">{title}</h3>
        <p className="mt-3 max-w-md text-[15px] leading-relaxed text-[#bcb8cc]">{body}</p>
      </div>
    </div>
  );
}

export async function Features() {
  const t = await getTranslations('Landing');
  return (
    <section>
      <FeatureBlock
        title={t('featQuestionnaireTitle')}
        body={t('featQuestionnaireBody')}
        render={<RenderQuestionnaire q={t('featQuestionnaireQ')} send={t('send')} />}
      />
      <FeatureBlock
        flip
        title={t('featContextTitle')}
        body={t('featContextBody')}
        render={<RenderInContext exercise={t('featContextExercise')} reply={t('featContextReply')} />}
      />
      <FeatureBlock
        title={t('featVideoTitle')}
        body={t('featVideoBody')}
        render={<RenderVideo ex1={t('featVideoEx1')} ex2={t('featVideoEx2')} />}
      />
      <FeatureBlock
        flip
        title={t('featPhotoTitle')}
        body={t('featPhotoBody')}
        render={<RenderPhoto reply={t('featPhotoReply')} />}
      />
    </section>
  );
}

export async function OutputsTrio() {
  const t = await getTranslations('Landing');
  return (
    <section className="mx-auto max-w-5xl px-5 py-16">
      <h2 className="text-center text-2xl font-semibold text-[#e9e7f0]">{t('outputsTitle')}</h2>
      <div className="mt-8 grid gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-[#2a2440] bg-[#14111f] p-4">
          <RenderToday
            label={t('outputsPlanLabel')}
            items={[t('outputsPlanItem1'), t('outputsPlanItem2'), t('outputsPlanItem3')]}
          />
        </div>
        <div className="rounded-2xl border border-[#2a2440] bg-[#14111f] p-4">
          <RenderWeek label={t('outputsWeekLabel')} />
        </div>
        <div className="rounded-2xl border border-[#2a2440] bg-[#14111f] p-4">
          <RenderChart label={t('outputsProgressLabel')} />
        </div>
      </div>
    </section>
  );
}

export async function ClosingCta() {
  const t = await getTranslations('Landing');
  return (
    <section className="border-y border-[#3a2f63]/40 px-5 py-20 text-center" style={GLOW}>
      <h2 className="text-3xl font-bold tracking-tight text-[#fafafa]">{t('closingTitle')}</h2>
      <div className="mt-6 flex justify-center">
        <SignInButton label={`${t('closingCta')} →`} />
      </div>
      <p className="mt-5 text-sm text-[#bcb8cc]">🔒 {t('inviteOnly')}</p>
    </section>
  );
}

export async function Footer() {
  const t = await getTranslations('Landing');
  return (
    <footer className="px-5 py-8 text-center text-xs text-[#7d75a3]">{t('footer')}</footer>
  );
}
```

- [ ] **Step 2: Verify it compiles**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/ui/landing/sections.tsx
git commit -m "ui: landing page sections"
```

---

## Task 6: `Landing.tsx` composition

**Files:**
- Create: `src/ui/landing/Landing.tsx`

- [ ] **Step 1: Create the composition**

```tsx
// src/ui/landing/Landing.tsx
import { Nav, Hero, HowItWorks, Features, OutputsTrio, ClosingCta, Footer } from './sections';

export function Landing() {
  return (
    <div className="min-h-screen bg-[#0b0a12] text-[#e9e7f0]">
      <Nav />
      <main>
        <Hero />
        <HowItWorks />
        <Features />
        <OutputsTrio />
        <ClosingCta />
      </main>
      <Footer />
    </div>
  );
}
```

- [ ] **Step 2: Verify it compiles**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/ui/landing/Landing.tsx
git commit -m "ui: compose landing page"
```

---

## Task 7: Wire `src/app/page.tsx` (landing + smart redirect)

**Files:**
- Modify (rewrite): `src/app/page.tsx`

- [ ] **Step 1: Replace the boilerplate with the landing + redirect**

```tsx
// src/app/page.tsx
import { and, eq } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { getActiveGoal } from '@/server/db/queries';
import { todayLocalIso } from '@/lib/format';
import { landingTarget } from '@/ui/landing/landingTarget';
import { Landing } from '@/ui/landing/Landing';

export default async function RootPage() {
  const session = await auth();
  if (session?.user?.id) {
    const active = await getActiveGoal(session.user.id);
    let todayItemStatus: string | null = null;
    if (active) {
      const [item] = await db
        .select({ status: planItems.status })
        .from(planItems)
        .where(
          and(eq(planItems.goalId, active.id), eq(planItems.plannedDate, todayLocalIso())),
        );
      todayItemStatus = item?.status ?? null;
    }
    redirect(landingTarget({ hasGoal: !!active, todayItemStatus }));
  }
  return <Landing />;
}
```

- [ ] **Step 2: Verify the `getActiveGoal` return shape**

Run: `grep -n "export async function getActiveGoal" -A 12 src/server/db/queries.ts`
Expected: it returns the goal row (with an `id` field) or `undefined`/`null`. If the property name differs from `.id`, adjust `active.id` accordingly. The `!!active` and `active.id` access must match the real shape.

- [ ] **Step 3: Verify it compiles**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/app/page.tsx
git commit -m "ui: landing at / with smart post-login redirect"
```

---

## Task 8: Make `/` public in middleware

**Files:**
- Modify: `src/middleware.ts` (the `isLoginPage`/unauth-gate block, ~lines 12 and 42)

- [ ] **Step 1: Add a public-path check**

Just below `const isLoginPage = req.nextUrl.pathname === '/login';` add:
```ts
  // `/` (the public landing) and `/login` are reachable without auth.
  const isPublicPath = req.nextUrl.pathname === '/' || isLoginPage;
```

- [ ] **Step 2: Use it in the unauth gate**

Change:
```ts
  const isLoggedIn = !!req.auth;
  if (!isLoggedIn && !isLoginPage) {
    const loginUrl = new URL('/login', req.nextUrl.origin);
    return NextResponse.redirect(loginUrl);
  }
```
to:
```ts
  const isLoggedIn = !!req.auth;
  if (!isLoggedIn && !isPublicPath) {
    const loginUrl = new URL('/login', req.nextUrl.origin);
    return NextResponse.redirect(loginUrl);
  }
```
Leave the `isLoggedIn && isLoginPage → /chat` branch and everything else unchanged. (Authenticated `/` requests fall through to `NextResponse.next()`, and the page performs the smart redirect.)

- [ ] **Step 3: Verify it compiles**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/middleware.ts
git commit -m "auth: make / public so the landing is reachable logged-out"
```

---

## Task 9: e2e — landing renders logged-out, redirects logged-in

**Files:**
- Create: `e2e/landing.spec.ts`

- [ ] **Step 1: Inspect the existing e2e helpers**

Run: `grep -n "devLogin\|chatSendButton\|baseURL\|test(" e2e/walkthrough.spec.ts | head -30`
Expected: confirms the `devLogin(page, label)` helper import path and signature. Import `devLogin` from the same module `e2e/walkthrough.spec.ts` uses (a shared helpers file or the spec itself). Match that import in the new spec.

- [ ] **Step 2: Write the e2e spec** (adjust the helper import to match Step 1)

```ts
// e2e/landing.spec.ts
import { test, expect } from '@playwright/test';
import { devLogin } from './helpers'; // ADJUST to the real helper location found in Step 1

test('landing renders for logged-out visitors at /', async ({ page }) => {
  await page.context().clearCookies();
  await page.goto('/');
  await expect(page).toHaveURL(/\/$/); // no redirect to /login
  await expect(page.getByRole('heading', { name: /Zrealizuj/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Zaloguj się/ }).first()).toBeVisible();
});

test('logged-in visitor to / is redirected into the app', async ({ page }) => {
  await devLogin(page, 'landing-redirect');
  await page.goto('/');
  // Fresh user has no active goal → /chat.
  await expect(page).toHaveURL(/\/chat/);
});
```

- [ ] **Step 3: Run the new e2e spec**

Run: `pnpm test:e2e -- landing`
Expected: both tests PASS. (First run may cold-compile; rerun once if it flakes on timing per CLAUDE.md.)

- [ ] **Step 4: Commit**

```bash
git add e2e/landing.spec.ts
git commit -m "test: e2e for landing render + logged-in redirect"
```

---

## Task 10: Full verification + visual polish + review

**Files:** none (verification + iterative polish on the files above)

- [ ] **Step 1: Run the full host test suite + typecheck + lint + build**

Run: `pnpm exec tsc --noEmit && pnpm lint && pnpm test && pnpm build`
Expected: all green.

- [ ] **Step 2: Visual polish pass (frontend-design)**

Bring up the dev stack (`pnpm dev:up`) and, logged out, screenshot `/` at mobile (390px) and desktop (1280px) widths with Playwright. Use the **frontend-design** skill to refine spacing, type scale, glow intensity, and the render fidelity until it reads as a polished, modern page on both. Re-verify nothing imports `src/server` from a client boundary and the app's monochrome theme is untouched (no `globals.css` token edits). Commit any refinements:
```bash
git add -A && git commit -m "ui: polish landing visuals"
```

- [ ] **Step 3: Run e2e once more after polish**

Run: `pnpm test:e2e`
Expected: green (landing + existing walkthrough).

- [ ] **Step 4: Request code review**

Stage everything and request review via `mcp__claude-reviewer__request_review` (per the user's global CLAUDE.md), summary covering: the public-root routing change, the smart redirect, the whitelist-unchanged claim, and the product rename. Address feedback, then mark complete.

---

## Self-Review (against the spec)

- **Public landing at `/`, mobile-first** → Tasks 6–8 (page render + middleware) + Task 10 polish. ✅
- **Coach-driven low-typing framing** → hero render (Task 4 `RenderHero`) + feature copy/renders (Tasks 4–5). ✅
- **Recreated HTML renders, no screenshot pipeline** → Task 4. ✅
- **Aurora direction, palette local to landing (no `globals.css` change)** → palette is inline/arbitrary in Tasks 3–5; Task 10 re-verifies. ✅
- **Smart post-login redirect (today-unfinished → /today else /chat; no goal → /chat)** → `landingTarget` (Task 1) + page wiring (Task 7). ✅
- **CTA = signIn('google', redirectTo: '/'); whitelist unchanged** → Task 3 `signInAction`; no auth-callback edits anywhere. ✅
- **Middleware one-line change to make `/` public** → Task 8. ✅
- **Rename to "Trener osobisty" (metadata, Header.appTitle, Login.subtitle, landing wordmark)** → Task 2. ✅
- **`Landing` i18n namespace; no hardcoded Polish** → Task 2 (strings) + Tasks 4–5 (props, not literals). ✅
- **Tests: landingTarget unit + e2e render/redirect** → Tasks 1 and 9. ✅

No placeholders; render component prop names (`q1/q2/q2opts/send`, `exercise/reply`, `ex1/ex2`, `label/items`) are consistent between `Renders.tsx` (Task 4) and `sections.tsx` (Task 5).
