# Inline video toggles — collapsed, in-context, in-app — design

Date: 2026-06-19
Status: approved (brainstormed interactively; all decisions reviewed by the user)

## Goal

The inline-exercise-videos feature (spec `2026-06-18-inline-exercise-videos-design.md`)
shipped and works, but the presentation has two problems the user hit in prod:

1. **Out of context.** In chat, every fetched video renders as one undivided block
   of embedded players dumped at the *bottom* of the message, disconnected from the
   exercise each one illustrates.
2. **Too intrusive.** That block auto-embeds the iframes, so several videos dominate
   the message. The user wants playback to be a *choice*, not the default.
3. **Plan/today jump to YouTube.** On `/today` (logger) and `/plan` (week drawer),
   the video affordance is a plain `<a target="_blank">` that navigates away to
   youtube.com. Mid-workout, the user wants to watch *in the app*, not lose their
   place.

The fix is one consistent interaction across all three surfaces: **the exercise
name is itself a collapsed play toggle; tapping it expands a cued player in place;
a YouTube deep-link remains as the escape hatch.**

## Decisions (from brainstorming)

1. **The exercise text is the control, authored as a markdown link.** The trainer
   writes the exercise it has a video for as an ordinary markdown link whose label
   is its prose and whose href is a **server-resolvable slug sentinel**, e.g.
   `[Przysiad — 8 powt.](#video:przysiad)`. The slug is the canonical one the
   `fetch_exercise_videos` tool returned for that exercise. We render it as a
   `▶ <label>` toggle. (Same visual treatment `/plan` already uses, now everywhere.)

2. **Sentinel href, never a real URL.** The model carries only a slug it just
   received from the tool — never a YouTube URL. This preserves the existing
   anti-hallucination invariant ("video URLs stay server-authoritative; the model
   never reproduces a URL"). The playable `videoId`/`startSec` is resolved
   **client-side, locally**, from the `videos[]` array that already ships with the
   message — no extra request, no slug→URL round-trip. A hallucinated or mistyped
   slug that matches no collected video renders as plain inert text, never a wrong
   video.

3. **Collapsed by default, no autoplay.** Nothing plays until the user taps. Tapping
   expands the cued iframe (honoring `demo_start_sec` via `start=`) in place; the
   user presses play. Tapping again collapses it. This holds on all three surfaces.

4. **One shared component, three callers.** A single `ExerciseVideoToggle` renders
   the collapsed `▶ <label>` control, the expand/collapse, the in-place
   `youtube-nocookie` iframe, and the "Otwórz w YouTube ↗" deep-link. Chat, `/today`,
   and `/plan` all use it. Its props are surface-agnostic: `{ videoId, startSec,
   label, title?, author? }`.

5. **`/today` mirrors `/plan` exactly.** The exercise name becomes the toggle; the
   separate small "wideo: technika" link is dropped. The chat, plan, and today
   surfaces are visually identical in their video affordance.

6. **Inline placement with a fallback list (chat only).** A pre-scan of the message
   text finds every `#video:<slug>` link, so we know which collected videos were
   placed inline. Any video in `videos[]` the model did *not* link inline renders in
   a compact **collapsed** fallback list under the message — so a fetched video is
   never lost, even if the model forgets to link it. (Same collapsed toggle, just
   grouped below instead of in-prose.)

7. **No data-model or pipeline change.** `exercise_videos`, the research pipeline,
   `fetch_exercise_videos`'s fetch/poll/timeout behavior, and `collectVideos` are
   untouched in substance. This is a presentation + prompt change. The only server
   change is `resolveExerciseVideos` additionally parsing `videoId` so plan/today
   feed the shared component the same shape chat does.

## Background — what exists today (reused, not rebuilt)

- **Chat path.** `fetch_exercise_videos` (`src/server/agent/tools/exercises.ts`)
  returns `{ videos: InlineVideoRef[], results: [{name, slug, status}] }`. The loop's
  `collectVideos` (`src/server/agent/loop.ts`) folds every tool result's `videos`
  into one run-wide list and attaches it to the `final` event as `videos[]`. The
  route persists it to `chat_messages.metadata.videos`; `historyItems.ts` rehydrates
  it. `InlineVideoRef = { slug, namePl, videoId, startSec, title, author }` — already
  carries a parsed `videoId`, so chat needs no resolution change.
- **Chat render.** `ChatThread.tsx` mounts `<InlineVideo videos={it.videos} />` as a
  sibling block after the `<Message>` bubble. `Message.tsx` renders the prose via
  `<ReactMarkdown>` with a custom component map.
- **Plan/today path.** `resolveExerciseVideos` (`src/server/exercises/resolve.ts`)
  maps `exercise_name → { id, url, demoStartSec }` server-side by slug (only
  `researchStatus='done'` rows with a url). `/today` renders `ExerciseVideoLink`
  (`<a target="_blank">`, "wideo: technika"); `/plan`'s `PlanItemReadonly` makes the
  exercise name an `<a target="_blank">` via the shared `videoHref` helper. Neither
  carries a parsed `videoId` — they hold the raw `url`.
- **`youtubeVideoId()`** parses an 11-char id from a watch URL; today it runs only on
  the chat path inside `toInlineVideo`.

## Design

### Component: `ExerciseVideoToggle` (new, shared)

`src/ui/video/ExerciseVideoToggle.tsx` (a new surface-agnostic home, since it serves
chat + today + plan).

- **Props:** `{ videoId: string; startSec: number; label: ReactNode; title?: string;
  author?: string }`.
- **Collapsed (default):** an inline control — a `▶` play icon followed by `label`.
  `aria-expanded={false}`, keyboard-activable (it's a `<button>`).
- **Expanded:** below the control, a `16:9` `youtube-nocookie` iframe
  (`src={`https://www.youtube-nocookie.com/embed/${videoId}?start=${startSec}`}` —
  **no `autoplay`**), the optional `title · author` caption, and an "Otwórz w
  YouTube ↗" link to `https://www.youtube.com/watch?v=${videoId}&t=${startSec}s`
  (`target="_blank" rel="noopener noreferrer"`).
- **Lazy mount:** the iframe is only rendered while expanded (so collapsed toggles
  cost nothing and nothing preloads/plays).
- State is local `useState` per instance — independent expand/collapse, no accordion
  coupling. The "Otwórz w YouTube" string comes from `messages/pl.json`.

### Chat: sentinel resolution + fallback list

- **Prompt.** Update the `fetch_exercise_videos` guidance in
  `prompts/system.en.md`: after the tool returns, for each exercise whose result
  `status` is `ready`, write that exercise as a markdown link
  `[<naturalny opis ćwiczenia>](#video:<slug>)` using the **exact slug from the tool
  result**. Never write a real URL. Videos not linked inline still appear below
  automatically. Remove the old "embedded as a trailing player; refer to it by
  timestamp" wording.
- **Resolution index.** Build `Map<slug, InlineVideoRef>` from the message's
  `videos[]`. To guarantee every distinct slug resolves, `collectVideos` dedups by
  **slug** (today it dedups by `videoId`); this keeps two exercises that happen to
  share a video both addressable, and still avoids listing the same slug twice.
- **Markdown `<a>` renderer** (in `Message.tsx`'s component map): if `href` matches
  `^#video:(.+)$`, look the slug up in the index. Hit → render
  `<ExerciseVideoToggle videoId startSec label={children} title author />`. Miss →
  render `children` as plain text (drop the dead link; no navigation).
- **Pre-scan + fallback.** Before render, regex-scan the message text for
  `#video:<slug>` to compute the set of inlined slugs. Replace the always-on
  `<InlineVideo>` block with a **fallback list** that renders a collapsed
  `ExerciseVideoToggle` (label = `namePl`) for each `videos[]` entry whose slug is
  **not** in the inlined set. If every video was inlined, the fallback list renders
  nothing. The list is visually a compact, labeled group (small "Wideo techniki"
  heading from `pl.json`), not a wall of players.

### Plan/today: in-app expansion

- **`resolveExerciseVideos`** additionally returns a parsed `videoId` per entry
  (`youtubeVideoId(row.videoUrl)`); rows whose URL won't parse are dropped from the
  map (same effect as today's "no link"). `ResolvedExerciseVideo` becomes
  `{ id, url, videoId, demoStartSec }`. (`url` retained for the YouTube deep-link.)
- **`/plan` `PlanItemReadonly`:** replace the exercise-name `<a href={videoHref}>`
  with `<ExerciseVideoToggle videoId startSec={demoStartSec} label={exercise_name} />`.
  The player expands inside the drawer in place. The no-video branch (plain `<span>`)
  is unchanged.
- **`/today` `SessionLogger`:** drop `ExerciseVideoLink`; render the exercise name in
  the logger header as the same toggle. The player expands in the logger card.
- **`videoHref`** moves into `ExerciseVideoToggle` (it builds the deep-link from
  `videoId` + `startSec` now); `ExerciseVideoLink.tsx` is deleted.

## Data flow (no round-trip)

```
Chat:   tool → collectVideos → final.videos[]  ─┐ (same SSE event / metadata)
        final.text  (…[Przysiad](#video:przysiad)…) ─┘→ client has both →
        Message <a> renderer resolves #video:slug from in-memory Map → toggle
Plan/today: page → resolveExerciseVideos() → {name → {videoId,startSec,url}} as props
        → ExerciseVideoToggle reads props → toggle
```

No surface issues a follow-up request to turn a slug into a URL; the slug→video data
is always co-located with the thing being rendered.

## Edge cases

- **Model forgets a link** → video shows in the collapsed fallback list (never lost).
- **Model writes `#video:slug` not in `videos[]`** (typo/hallucination) → label
  renders as plain text, no player, no crash.
- **Same video for two exercises** → both slugs resolve (slug-keyed dedup); fallback
  list still shows each video at most once.
- **Reload** → message text + `metadata.videos` both rehydrate; identical render path.
- **Plan/today row with unparseable URL** → dropped from the map → plain text (today's
  behavior for a missing video).

## Localization

New `pl.json` strings: the fallback-list heading ("Wideo techniki") and the
"Otwórz w YouTube" link label (reuse/relocate the existing chat key if present). No
hardcoded Polish in components.

## Testing

- **Component (Testing Library):** `ExerciseVideoToggle` — collapsed by default (no
  iframe in DOM), click expands (iframe present, `src` has correct `videoId` +
  `start=`, **no `autoplay`**), YouTube deep-link href correct, click again collapses.
- **Chat mapping (unit):** `#video:<slug>` → toggle resolution from a `videos[]`
  index; unmatched slug → plain text; pre-scan computes the inlined-slug set;
  fallback list = `videos[]` minus inlined; all-inlined → empty fallback.
- **Server (unit):** `resolveExerciseVideos` returns `videoId`, drops unparseable
  URLs. `collectVideos` dedups by slug.
- **e2e:** **seed** state via the dev route (extend `api/dev/seed-chat-video`), do
  **not** drive a fresh gemini-mock branch (known Turbopack staleness gotcha). Assert:
  chat message with a `#video:slug` link renders a collapsed toggle (no iframe),
  clicking expands the iframe in place, the YouTube link is present, and an extra
  unlinked video appears in the fallback list. Seed a plan item + `exercise_videos`
  row and assert `/plan` (and `/today`) expand in place instead of navigating away.

## File-by-file change list

- **new** `src/ui/video/ExerciseVideoToggle.tsx` — the shared toggle.
- `src/ui/chat/Message.tsx` — custom `<a>` renderer resolves `#video:slug`; accept a
  `videos` prop + build the resolution index; render fallback list.
- `src/ui/chat/ChatThread.tsx` — pass `it.videos` into `<Message>`; remove the
  standalone `<InlineVideo>` mount.
- **delete** `src/ui/chat/InlineVideo.tsx` — replaced by the toggle + fallback list
  (or kept only as the thin fallback-list wrapper if cleaner).
- `src/server/agent/loop.ts` — `collectVideos` dedups by slug.
- `src/server/agent/prompts/system.en.md` — the markdown-link authoring convention.
- `src/server/exercises/resolve.ts` — parse + return `videoId`; drop unparseable.
- `src/ui/plan/PlanItemReadonly.tsx` — exercise name → `ExerciseVideoToggle`.
- `src/ui/today/SessionLogger.tsx` — exercise name → `ExerciseVideoToggle`.
- **delete** `src/ui/today/ExerciseVideoLink.tsx` — folded into the toggle.
- `src/ui/today/TodayList.tsx` / types — `ExerciseVideoInfo` gains `videoId`.
- `messages/pl.json` — fallback heading + YouTube link label.
- `src/app/api/dev/seed-chat-video/route.ts` — extend to seed text-with-link +
  an extra unlinked video (for the fallback-list e2e).
- Tests as above.

## Out of scope

- No change to the research pipeline, fetch/poll/timeout, `fetch_exercise_videos`
  fetch behavior, or the `exercise_videos` schema.
- No verified/unverified affordance (still dormant, per the prior spec).
- No accordion/single-open behavior; toggles are independent.
- No autoplay, no thumbnail-preview-before-expand (collapsed is just the labeled
  control).
