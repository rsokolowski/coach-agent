# PWA — installable "add to home screen" — design

**Date:** 2026-06-19
**Status:** approved, implementing
**Scope:** Make the app installable to a phone/desktop home screen with the existing
runner icon, launching standalone (no browser chrome), plus a small in-app install hint.
Explicitly **no offline caching** — this is a live, LLM/SSE-backed app where offline has
little meaning. The service worker exists only to satisfy Chrome's install criteria.

## Why

The user wants the browser's native "Install" / "Add to Home Screen" affordance and a nice
home-screen icon. That requires Progressive Web App plumbing the project does not yet have:
a web app manifest, correctly-sized icons (incl. Android maskable), and a minimal service
worker. The app is already served over HTTPS (`https://coach.example.com`), which is the
other hard requirement.

Per [Chrome's installability criteria](https://web.dev/articles/install-criteria) and the
[revisiting-install-criteria post](https://developer.chrome.com/blog/update-install-criteria),
the `beforeinstallprompt` event fires only when there is a manifest **and** a registered
service worker **with a `fetch` handler**. The handler may be a trivial network passthrough
(the SW check was originally an "is there an offline story" proxy; an empty fetch handler
satisfies it). So we get the real install prompt without any caching.

## Components

### 1. Web app manifest — `src/app/manifest.ts`

A Next.js metadata route (`MetadataRoute.Manifest`) auto-served at `/manifest.webmanifest`;
Next auto-injects `<link rel="manifest">` app-wide. Fields:

- `name: "Trener osobisty"`, `short_name: "Trener"`, `description: "Twój osobisty trener"`
- `lang: "pl"`, `dir: "ltr"`
- `start_url: "/today"` — the daily home. Unauthenticated launches redirect to `/login` as
  usual via middleware.
- `display: "standalone"`
- `background_color: "#0a0a0a"`, `theme_color: "#0a0a0a"` — matches the app's `neutral-950`
  dark theme; drives the splash background and Android status-bar tint.
- `icons`: 192 + 512 in both `purpose: "any"` and `purpose: "maskable"`.

### 2. Icons — `public/icons/`

Keep the existing App-Router metadata icons untouched: `src/app/icon.png` (512, favicon /
generic PWA) and `src/app/apple-icon.png` (180, iOS touch icon).

Generate (committed PNGs) from the 512 master via ImageMagick (`convert`, already on the host
— no new dependency):

- `icon-192.png`, `icon-512.png` — straight resize, `purpose: "any"`.
- `icon-192-maskable.png`, `icon-512-maskable.png` — the runner composited at ~80% on a solid
  `#0a0a0a` square so Android's circle/squircle mask doesn't clip the figure. The source icon
  is opaque RGB (the rounded look is painted, not transparent), so it composites cleanly.

A small committed script (`scripts/gen-pwa-icons.sh`) documents/reproduces the generation. It
is a one-time dev step (host-only `convert`); the app container never runs it.

### 3. Service worker — `public/sw.js` + `ServiceWorkerRegister`

`public/sw.js`: `skipWaiting()` on install, `clients.claim()` on activate, and a passthrough
`fetch` listener (no `respondWith` caching) — the minimum that satisfies Chrome's install
criteria. Served from the origin root so its scope is `/`.

`ServiceWorkerRegister`: a tiny `'use client'` component that registers `/sw.js` on mount
(guarded by `'serviceWorker' in navigator`). Mounted in the **root layout** so registration
covers the whole origin.

Root-layout metadata additions: `appleWebApp` (`{ capable: true, statusBarStyle:
"black-translucent", title: "Trener" }`) and a `viewport` export with `themeColor: "#0a0a0a"`
(Next moved `themeColor` to the `viewport` export). The manifest `<link>` is auto-injected by
the manifest route.

### 4. In-app install hint — `InstallHint`

A dismissible `'use client'` component mounted in the **`(app)` shell** (auth-gated). Behavior:

- **Android / desktop Chrome:** capture `beforeinstallprompt` (preventDefault + stash the
  event), render a "Zainstaluj aplikację" button that calls `deferredPrompt.prompt()`.
- **iPhone / iOS Safari** (no `beforeinstallprompt`): render a short Polish hint — tap Share →
  "Dodaj do ekranu początkowego".
- **Hidden** when already installed (`window.matchMedia('(display-mode: standalone)').matches`
  or `navigator.standalone`) or previously dismissed (a `localStorage` flag). Dismiss sets the
  flag.

Rendered as a slim dismissible banner within the app shell. Strings live in `messages/pl.json`
under an `Install` namespace (no hardcoded Polish in components).

### 5. Middleware

The auth gate's matcher must **not** redirect the PWA assets to `/login` (a 307'd manifest or
service worker breaks install). Add `manifest.webmanifest`, `sw.js`, and `icons/` to the
existing negative-lookahead exclusions in `src/middleware.ts` (alongside `icon.png`,
`apple-icon.png`, `landing/`).

## Testing

- **Unit** (`tests/`, host-side, mocked): `manifest.ts` returns the expected fields/icons;
  `InstallHint` renders the correct branch for an iOS UA, for a `beforeinstallprompt` event,
  for standalone mode, and for the dismissed state (mock `matchMedia` / `navigator` /
  `localStorage`).
- **e2e** (`e2e/`): `/manifest.webmanifest` and `/sw.js` return 200; the home document carries
  `<link rel="manifest">`.
- The `beforeinstallprompt` flow can't be triggered reliably in headless Chromium, so the
  Android button path is covered by the unit test, not e2e.

## Acceptance

On a real Android phone at `https://coach.example.com`, Chrome offers Install and the app
launches standalone with the runner icon (and a maskable icon in the app drawer). On iPhone,
the in-app hint shows the Share → "Dodaj do ekranu początkowego" steps.

## Out of scope (YAGNI)

Offline caching / app-shell precaching, background sync, push notifications, install
analytics, a custom splash screen beyond what `background_color` + icon give for free.
