# Rest timer on /today — design

**Date:** 2026-06-24
**Status:** approved, ready for implementation plan
**Scope:** small quality-of-life addition to the `/today` exercise logger.

## Problem

Each planned exercise can carry a `rest_sec` (przerwa) value, today rendered as read-only
text ("przerwa: 30 s") in `src/ui/today/SessionLogger.tsx`. During a workout the user wants a
hands-free rest timer: tap once when a set finishes, set the phone down, and get an
unmissable signal (sound + flash) when the rest is over — without holding, unlocking, or
even looking closely at the phone.

## Goals / non-goals

**Goals**
- One-tap rest timer per exercise, driven by the planned `rest_sec`.
- End signal reaches a hands-free user: short beep pattern + a brief full-screen flash +
  a single vibration pulse (Android).
- Reliable on a phone whose screen would otherwise auto-lock mid-rest.
- Tiny visual footprint: a small icon next to the existing "przerwa" text.

**Non-goals (YAGNI)**
- Editing / adjusting the duration (uses planned `rest_sec` as-is; no ±15s).
- Persisting a running timer across navigation or reload.
- A timer on the read-only `SessionReadonly` (done) view.
- Auto-start. The user taps to start.
- Server involvement, web-push, or scheduled OS notifications.

## Key decisions (from brainstorming)

1. **Reliability = Screen Wake Lock.** While a timer runs we acquire `navigator.wakeLock`
   ('screen') so the display stays lit and the page stays foreground — the beep + flash then
   fire reliably even with the phone on a bench. Released when the timer ends/cancels or the
   page is hidden. Feature-detected; absence degrades gracefully (still beeps/flashes).
2. **End signal = brief full-screen flash**, auto-dismissing after **2 seconds** (tunable
   constant). Names the exercise. Tapping anywhere dismisses early. Fire-and-forget — no
   acknowledgement required.
3. **Sound = synthesized beep pattern via Web Audio** (no audio asset bundled). Unlocked by
   the start tap (a user gesture), played from the same `AudioContext` at zero. Short enough
   to sit inside the 2s window.
4. **Vibration = a single pulse** (`navigator.vibrate`, Android only; silently absent on iOS).
5. **One timer at a time.** Starting a timer on another exercise cancels the running one.
   Tapping a *running* chip cancels it (the end-alarm is fire-and-forget; the countdown is
   cancelable).

## Architecture

A single owner for the active timer keeps the full-screen overlay singular and enforces the
"one timer at a time" rule. Per-exercise buttons are thin and stateless.

### Unit 1 — `RestTimerProvider` + `useRestTimer()` context
- **Location:** new `src/ui/today/RestTimerProvider.tsx` (client).
- **Mounted once** inside `TodayClient` (wrapping its subtree).
- **Owns:** the single active timer's state machine, the `AudioContext`, the wake-lock
  sentinel, and renders one `RestAlarmOverlay`.
- **State machine:** `idle → running → done → idle`.
  - State shape: `{ phase, exerciseKey, exerciseName, totalSec, remainingSec }`.
  - `start(exerciseKey, exerciseName, totalSec)`:
    - cancels any running timer first;
    - resumes/creates `AudioContext` and plays a near-silent blip to unlock audio (within
      the tap gesture);
    - requests the wake lock (best-effort, guarded);
    - ticks `remainingSec` down once per second via `setInterval`;
    - at zero → `phase='done'`: play beep pattern, vibrate once, release wake lock, show the
      overlay, then after `ALARM_VISIBLE_MS` (2000) auto-return to `idle`.
  - `cancel()`: clears the interval, releases the wake lock, returns to `idle` (no sound).
  - `dismiss()`: clears the `done` overlay early → `idle`.
- **Exposed via context:** `{ active: {exerciseKey, phase, remainingSec} | null, start, cancel }`
  so a button can tell whether *it* is the active timer and render its countdown.
- **Cleanup:** release wake lock + clear interval on unmount and on `visibilitychange`→hidden
  (wake lock is auto-released by the browser when hidden; we re-sync state).

### Unit 2 — `RestTimerButton`
- **Location:** new `src/ui/today/RestTimerButton.tsx` (client).
- **Props:** `{ exerciseKey: string; exerciseName: string; restSec: number }`.
- **Renders:** a small `Timer` (lucide) icon button styled like the existing inline actions.
  - idle → timer icon, aria-label `restTimerStart`.
  - running (this exercise is the active one) → live `M:SS` countdown + a stop affordance;
    tap calls `cancel()`, aria-label `restTimerCancel`.
- Pure consumer of `useRestTimer()` — no timer logic of its own.

### Unit 3 — `RestAlarmOverlay`
- **Location:** new `src/ui/today/RestAlarmOverlay.tsx` (client), rendered by the provider.
- A fixed, full-viewport flashing overlay (pulsing accent) with the exercise name and
  `restTimerDone` text. `role="alert"`, `aria-live="assertive"`. Click anywhere → `dismiss()`.
  Only mounted while `phase === 'done'`.

### Unit 4 — browser-API helpers
- **Location:** new `src/ui/today/restTimerEffects.ts` (client, framework-free).
- `playBeepPattern(ctx)`, `unlockAudio(ctx)`, `vibrateOnce()`, `acquireWakeLock()`,
  `releaseWakeLock(sentinel)`. Each feature-detected; all no-op safely when unsupported or on
  the server. Keeps the React units clean and the browser APIs unit-testable via mocks.

### Wiring
- `SessionLogger.tsx`: after the rest text (~line 399, where `restSec !== undefined`), render
  `<RestTimerButton exerciseKey={exKey} exerciseName={exercise_name} restSec={restSec} />`.
  `exKey` already exists in that scope as the per-exercise key.
- `TodayClient.tsx`: wrap its content in `<RestTimerProvider>`.

## i18n (new `Today` keys in `messages/pl.json`)

- `restTimerStart` — aria-label, e.g. `"Uruchom minutnik przerwy"`.
- `restTimerCancel` — aria-label, e.g. `"Zatrzymaj minutnik"`.
- `restTimerDone` — overlay text, e.g. `"Koniec przerwy — czas na kolejny set"`.

## Tunable constants (one module, e.g. top of the provider)

- `ALARM_VISIBLE_MS = 2000`
- beep pattern definition (count / frequency / gap) — short enough to fit in 2s.
- vibration pattern = single pulse, e.g. `200` ms.

## Error handling / degradation

- No `AudioContext` → skip sound, still flash + (maybe) vibrate.
- No `wakeLock` → run the timer anyway (best effort); document the reduced reliability.
- No `vibrate` → skip silently.
- All guards must be SSR-safe (`typeof navigator/window` checks) since these are client
  components but must not throw during render or in jsdom.

## Testing (Vitest + Testing Library, all mocked — no real browser APIs)

- **State machine** (`useRestTimer`): with `vi.useFakeTimers()`, assert `start` → counts down
  → at zero fires the `done` phase, plays beep (mock), vibrates once (mock), and auto-returns
  to `idle` after `ALARM_VISIBLE_MS`. Assert `cancel()` stops cleanly and `start` on a second
  exercise cancels the first.
- **`RestTimerButton`**: renders the icon only when given a `restSec`; clicking starts; while
  running shows the `M:SS` countdown; clicking again cancels.
- **`SessionLogger` integration**: a planned exercise with `rest_sec` renders the button; one
  without does not.
- Mock `AudioContext`, `navigator.wakeLock`, `navigator.vibrate` at the test boundary; assert
  they are invoked/guarded and that missing APIs don't throw.

## Out-of-scope follow-ups (note, do not build)

- Optional setting to keep timer running across navigation.
- Per-set auto-start after logging a set.
