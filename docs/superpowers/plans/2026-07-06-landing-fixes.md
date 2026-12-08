# Landing page fixes — 2026-07-06

Four issues from the 2026-07-06 landing-page review, confirmed against the live prod site
(https://coach.example.com) with Playwright + computed-style checks.

## Global Constraints

- Polish user-visible strings live exclusively in `messages/pl.json`; English identifiers,
  keys, and code comments. No hardcoded Polish in components.
- No emoji in code or commits. Commits: imperative mood, scoped prefix (`ui:`, `i18n:`,
  `chore:`, `test:`), one commit per task.
- TypeScript strict + `noUncheckedIndexedAccess` must stay green: `pnpm exec tsc --noEmit`.
- Tests are host-side vitest, 100% mocked (no real LLM, no real DB). Run the targeted
  tests for what you change plus `pnpm exec tsc --noEmit`; the full suite runs once at
  branch end.
- Do NOT touch `src/middleware.ts`, auth, or anything under `src/server/` except where a
  task explicitly says so. Do NOT run `pnpm deploy` or touch the prod host.
- The landing is server components (`src/ui/landing/sections.tsx`) with client islands
  (`screens.tsx`, `AccessRequestForm.tsx`). Keep that boundary.
- Imports use the `@/` alias.
- Landing palette for reference: bg `#0b0a12`, card `#14111f`, border `#2a2440`, text
  `#e9e7f0`, muted `#bcb8cc`, accent `#a78bfa`, CTA gradient `#8b5cf6 -> #6366f1`.

## Task 1: Load a real font — fix app-wide Times New Roman fallback

**Problem.** The entire app renders in the browser's default serif on desktop Chrome and
iOS Safari. Root cause chain:
- `src/app/globals.css:133` sets `html { @apply font-sans; }` which emits
  `font-family: var(--font-sans)`.
- The `@theme inline` block defines `--font-sans: var(--font-sans)` (self-referential) and
  `--font-mono: var(--font-geist-mono)` — both expect `next/font` to inject runtime CSS
  variables via a className, but `src/app/layout.tsx` never loads any font.
- `var(--font-sans)` is invalid at computed-value time -> `font-family` unsets -> browser
  default (Times New Roman on desktop/iOS).

**Fix.**
1. `pnpm add geist` (Vercel's official package; ships Geist Sans + Geist Mono woff2 files
   locally — no build-time network fetch, which matters because prod builds on the prod host).
   Note the repo gotcha: if pnpm balks about build scripts, add to the allow list in
   `pnpm-workspace.yaml` (geist has no postinstall, so this should not trigger).
2. In `src/app/layout.tsx`: import `GeistSans` from `geist/font/sans` and `GeistMono` from
   `geist/font/mono`; add `${GeistSans.variable} ${GeistMono.variable}` to the `<html>`
   className (keep the existing `dark` class).
3. In `src/app/globals.css` `@theme inline`: point the tokens at the injected variables:
   `--font-sans: var(--font-geist-sans);` and `--font-mono: var(--font-geist-mono);`
   (the geist package injects `--font-geist-sans`/`--font-geist-mono`; each already
   carries its own generated fallback stack). Leave `--font-heading: var(--font-sans);`
   as is.
4. Add a unit test (`tests/app/layout.test.tsx` or similar) that renders/awaits the
   RootLayout server component (mock `next-intl/server`'s `getLocale`/`getMessages` and
   `@/ui/pwa/ServiceWorkerRegister`) and asserts the `<html>` element's className includes
   both font variable classes and `dark`. This pins the regression: the bug was precisely
   that layout.tsx never applied any font class.

**Verify.**
- `pnpm exec tsc --noEmit` green; new test green; `pnpm lint` green on changed files.
- `pnpm build` succeeds (proves the font files resolve at build time).
- Sanity-check Polish diacritic coverage: Geist covers Latin Extended (Polish
  ą/ć/ę/ł/ń/ó/ś/ź/ż). If you find evidence it does not, STOP and report BLOCKED rather
  than shipping a font without Polish glyphs.

**Commit:** `ui: load Geist via next/font, fix app-wide serif fallback`

## Task 2: Hero primary CTA — request access, not sign-in

**Problem.** The hero's primary gradient button is "Zaloguj się" (Google OAuth), which
dead-ends in AccessDenied for every non-allowlisted visitor — i.e. the landing page's
entire audience. The one action a stranger can complete (the access-request form,
`#dostep`) has no pointer from the hero. Returning users are already served by the
sticky-nav sign-in button.

**Fix.**
1. In `messages/pl.json` under `Landing`: add `heroCtaRequest: "Poproś o dostęp"`. Remove
   the now-unused `heroCta` key (check for other usages first; `navSignIn` stays).
2. In `src/ui/landing/sections.tsx` `Hero`: replace the `SignInButton` with an anchor
   `<a href="#dostep">` styled as the primary gradient pill (same visual treatment the
   sign-in button had: rounded-full, `bg-gradient-to-r from-[#8b5cf6] to-[#6366f1]`,
   white semibold text, the purple shadow — read `src/ui/landing/signin.tsx` and reuse
   its primary-variant classes; if that means extracting a small shared constant or
   component within `src/ui/landing/`, do it, but keep it landing-local). Keep the
   trailing arrow convention (`... →`). Keep the secondary "Zobacz jak działa ↓" anchor
   unchanged.
3. The nav `SignInButton` (ghost variant) is unchanged — it remains the returning-user
   path. Do not remove sign-in from the nav.
4. Grep `e2e/` and `tests/` for assertions on the hero CTA text or `heroCta` key and
   update them to the new behavior (the hero link should scroll to `#dostep`).

**Verify.** Targeted tests + `pnpm exec tsc --noEmit`. If an e2e spec covers the landing
hero, run just that spec via `pnpm exec tsx scripts/e2e.ts -g "<title substring>"`.

**Commit:** `ui: hero CTA requests access instead of sign-in`

## Task 3: Legal links on the landing + privacy note at the form

**Problem.** The access-request form collects personal data (email + name) but the landing
links to neither `/privacy` nor `/sub-processors` anywhere — the footer is just "Trener
osobisty · 2026". The `/login` page already has both links (see
`src/app/(auth)/login/page.tsx:30-37`); the public landing, where GDPR Art. 13 actually
applies (point of collection), has neither.

**Fix.**
1. In `messages/pl.json` under `Landing`: add `footerPrivacy: "Polityka prywatności"` and
   `footerSubProcessors: "Podmioty przetwarzające"`.
2. In `src/ui/landing/sections.tsx` `Footer`: alongside the existing text, render both as
   `next/link` links to `/privacy` and `/sub-processors`, styled consistently with the
   footer's muted color (`#7d75a3`), underlined, with a hover state — mirror the login
   page's pattern.
3. In `messages/pl.json` under `AccessRequest`: add
   `privacyNote: "Wysyłając prośbę, zgadzasz się na przetwarzanie podanych danych w celu obsługi dostępu do aplikacji. Szczegóły w <link>polityce prywatności</link>."`
4. In `src/ui/landing/AccessRequestForm.tsx`: render `privacyNote` below the submit button
   as small muted text (`text-xs`, `#8b82b3`-ish), using `t.rich('privacyNote', { link:
   (chunks) => <Link href="/privacy" ...underline...>{chunks}</Link> })` (next-intl rich
   text). The note must also appear in the success state? No — collection happens on the
   form; the note is only needed pre-submit. Leave the success card unchanged.
5. Add/extend a component test for `AccessRequestForm` asserting the privacy link renders
   with `href="/privacy"` (check `tests/` for an existing form test to extend; if none
   exists, add a minimal one with `NextIntlClientProvider` and the real `pl.json`
   messages).

**Verify.** Targeted tests + `pnpm exec tsc --noEmit`. Confirm `/privacy` and
`/sub-processors` are publicly routable (they are linked from `/login` today — do not
change middleware, just confirm no change is needed).

**Commit:** `ui: landing legal links and access-form privacy note`

## Task 4: Open Graph image + metadataBase

**Problem.** `src/app/page.tsx` sets OG title/description but no image, and the app has no
`metadataBase` — shared links (WhatsApp/Messenger, the main spread channel for an
invite-only product) render bare. Depends on Task 1 (uses the Geist files from
`node_modules/geist`).

**Fix.**
1. In `src/app/layout.tsx` metadata: add
   `metadataBase: new URL('https://coach.example.com')`.
2. Create `scripts/generate-og-image.mjs`: a small script using the repo's installed
   Playwright (`playwright` is a devDependency) that opens a 1200x630 chromium page,
   renders an inline HTML template, and screenshots it to `src/app/opengraph-image.png`.
   Template design (match the landing hero):
   - background `#0b0a12` with the hero glow:
     `radial-gradient(120% 90% at 80% -20%, #3b2a6b 0%, #14101f 55%, #0b0a12 100%)`
   - Geist Sans via `@font-face` pointing at the woff2 files in `node_modules/geist/dist/`
     (font must render before the screenshot — use `document.fonts.ready`).
   - top-left wordmark: `◆ Trener osobisty` small, `#e9e7f0`.
   - centered-left headline: `Zrealizuj swój cel.` — `Zrealizuj` in `#fafafa`,
     `swój cel.` in `#a78bfa`; bold, tight leading, roughly 96-110px.
   - below it, one subtitle line in `#bcb8cc`, ~32-36px:
     `Osobisty trener, który układa plan i prowadzi Cię dzień po dniu.`
   - keep it uncluttered; no screenshots or fake UI inside the OG image.
3. Run the script; commit the generated `src/app/opengraph-image.png` (Next.js
   file-convention: it auto-wires `og:image` for the whole app). Also create
   `src/app/opengraph-image.alt.txt` containing
   `Trener osobisty — zrealizuj swój cel`.
4. The script is a committed dev utility (rerun after design changes); it must be
   idempotent and runnable via `node scripts/generate-og-image.mjs`.

**Verify.**
- PNG exists at 1200x630 exactly (assert dimensions in the script after screenshot).
- Read the PNG yourself (the Read tool renders images) and confirm: no clipped text, both
  headline colors present, diacritics (ó, ę, C with acute in "Cię") render in Geist, not a
  fallback serif.
- `pnpm build` green (metadata files are picked up at build).
- `pnpm exec tsc --noEmit` green.

**Commit:** `ui: og image for link sharing + metadataBase`
