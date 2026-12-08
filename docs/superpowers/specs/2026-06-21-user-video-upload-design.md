# User exercise-video upload + technique analysis — design

Date: 2026-06-21 (revised 2026-06-23 — synchronous two-pass: auto watch + directed analysis;
2026-06-23b — codebase-verified; ffprobe duration cap; v1 `analyze_clip` safety net; trainer
confirmed = DeepSeek v4 Pro via OpenRouter, Gemini = eyes. See §14.)
Status: design (pre-implementation; brainstormed interactively, prototyped against real Gemini)
Author: project author (with Claude collaboration)

Measurements that justify the parameters here live in
`docs/experiments/2026-06-21-user-video-analysis.md` (Files API transport, fps tuning,
cost, timestamp/highlight accuracy, run-to-run variance). Runnable prototypes:
`prototype/analyze-{video,highlights,coach}.ts`.

## 1. Goal

Let the user attach a short **exercise clip** to a chat message; the coach analyzes the
technique **within the turn** and replies with a structured critique plus **still frames cut
from the clip at the moments it's discussing**. This is the video analogue of the existing
chat-photos feature, with one extra capability the photo path doesn't need: Gemini video
understanding via the **Files API**.

This serves the app's core loop: the user is mid-program, films a set, and gets coached on
form the same way a remote trainer would react to a sent video.

## 2. Naming (avoid the existing `video` namespace)

The codebase already has a `video` domain: `exerciseVideos` (schema), `src/server/video/`,
`src/ui/video/`, `InlineVideoRef` — the **agent-recommended YouTube technique-video**
feature (no user bytes). To avoid collision, the user-upload feature uses **`clip`** for
all code identifiers (table `clips`, `src/server/clips/`, `/api/clips`, the `analyze_clip`
tool) and **"nagranie"** for Polish UI strings. Do not name anything in this feature `video*`.

## 3. Decisions (from brainstorming + prototyping)

1. **Purpose = technique analysis.** Not a media library; the value is the coaching.
2. **Entry point = chat composer**, exactly like photos (paperclip → picker; mobile offers
   camera). One clip per message in v1 (video is heavy; analysis is per-clip).
3. **Two passes, both synchronous, one locked turn — no background job.** Mirrors the photo
   pipeline (auto-describe at ingest + on-demand deep tool), enriched for video:
   - **Pass 1 — auto whole-clip watch on upload.** Like `describeNewPhoto`, it runs
     synchronously in the chat route the moment a clip is sent, producing a lightweight
     **overview** (what exercise, the time window where it actually happens, camera angle,
     motion type, candidate focus areas). Injected into the trainer's context.
   - **Pass 2 — trainer-directed deep analysis (`analyze_clip` tool).** Reading the overview,
     the trainer decides the angle/focus and calls one tool that does the focused critique +
     timestamped highlight frames on the exercise window.

   Both run inside the single chat request; the critique is the turn's reply. **No fork is
   possible** because the composer is disabled while a turn streams, so the user can't send a
   concurrent message. One execution model per request (no sync/async mix). Status events
   ("oglądam nagranie…", then the `analyze_clip` tool chip) cover the wait.
   - **Forward-compatible with durable turns.** When the durable-turn backbone
     (`docs/superpowers/specs/2026-06-22-durable-agent-turns-design.md`) lands, this turn
     becomes durable + resumable (survives disconnect/background) with **no clip-specific
     change** — it's just a turn with an ingest step and a tool call. Robustness is solved
     app-wide there, not per-feature here.
4. **Durable storage on our disk; Files API as transport, uploaded once per clip.** Clips are
   stored per-user on disk like photos. Pass 1 uploads the clip to the Gemini Files API and
   **caches the handle on the `clips` row**; pass 2 (and any later follow-up `analyze_clip`
   within the file's ~48 h life) **reuse** it instead of re-uploading a 90 s file repeatedly.
5. **Why two passes (not one blind pass).** The trainer is text-only and otherwise picks the
   angle/focus blind. The overview lets it (a) **scope** pass 2 to the exercise window — Gemini
   clips server-side via `videoMetadata.{startOffset,endOffset}` (already used in
   `research.ts`), so pass 2 is cheaper *and* undiluted by walking-to-the-bar footage; (b)
   **steer** pass 2 — "front view, can't assess spinal flexion; focus on knee tracking at the
   bottom"; (c) handle a bad angle conversationally (ask for a re-film *before* the deep pass);
   (d) classify motion from the actual video so fps is right; (e) skip pass 2 on junk. The
   detail lost by a single blind pass is the *direction*.
6. **Trainer stays text-only; both passes are separate Gemini calls; analyses persist +
   resurface.** The trainer brain (**DeepSeek v4 Pro via OpenRouter** in prod — confirmed;
   Gemini only when `LLM_PROVIDER` is unset) never receives video bytes — it reads the overview
   and the critique as **text**, so the design holds whether or not the trainer is multimodal. Each deep analysis is persisted
   to a `clip_analysis` child table and resurfaced under `[CLIPS_INDEX]` (the photo
   two-pass-completion principle — `docs/superpowers/specs/2026-06-22-photo-2pass-completion-design.md`,
   which explicitly carves clips out for their own table with clip knobs: fps, fidelity,
   timestamped-frame artifacts). A follow-up question is just **another `analyze_clip` call**
   with a narrower `focus` (the first call is the comprehensive critique; later calls are
   targeted re-analyses, returning a frame when one answers better than prose) — there is no
   separate question tool, the same way photos have one deep tool (`ask_about_photo`).
7. **Highlights → inline, expandable frames.** `analyze_clip` returns timestamped highlights;
   it cuts a still per highlight with ffmpeg and stores each as a `photos` row. The coach
   references them **positionally in its reply** as `[etykieta](#frame:<id>)` sentinel links
   that render as **collapsed-by-default, expand-in-place** thumbnails — the exact mechanism
   the inline exercise-video toggles use (`#video:<slug>` → `ExerciseVideoToggle`), transported
   the same way (`collectVideos`-style → `metadata.frames`). Not a grid below the message.
8. **fps from the watched motion.** Pass 1 classifies motion from the actual video; pass 2
   uses `fps = static ? 5 : 10` (10 is safe for everything, 5 ~halves cost on holds/slow
   strength). This removes the earlier weakness where the blind trainer guessed motion. See
   the experiment for why fps fixes rep aliasing + timestamp precision.
9. **Analyze once, persist, never silently re-run.** Fine-grained callouts vary run-to-run
   (measured), so the user sees one stable verdict per question: no "re-analyze" button that
   regenerates the *same* critique (a second run would contradict the first). A **follow-up
   with a different `focus`** is a new, distinct analysis — expected, not a re-run. Highlight
   frames let the user judge borderline claims for themselves.
10. **No in-browser transcode.** Videos are too large to canvas-process like photos. The
    client validates size/duration and uploads raw bytes; the server sniffs the container.

## 4. Storage & data model

**Files:** `{DATA_ROOT}/users/{uid}/clips/{clipId}.{ext}` — sibling of `photos/` and `kb/`,
managed by a new `src/server/clips/` module (mirrors `src/server/photos/`: `validate.ts`,
`fs.ts`, `store.ts`, `watch.ts` (pass 1) + `analyze.ts` (pass 2)). Clip ids are server UUIDs;
the fs helper validates id format and confines resolved paths (same discipline as `photos/fs.ts`).

Two tables, mirroring `photos` (row + describe) + `photo_analysis` (child): the **`clips`** row
holds the upload + the pass-1 overview + the cached Files-API handle; the **`clip_analysis`**
child holds each deep analysis (the comprehensive `analyze_clip` run + any later targeted
follow-ups, which are also `analyze_clip` calls).

**`clips` table** (upload + pass-1 overview; overview fields are the video analogue of photos'
`kind`/`agentNote`/`description`/`describedAt`/`describerModel`):

```
clips
  id              uuid PK (defaultRandom)
  user_id         text NOT NULL → users.id (cascade delete)
  goal_id         uuid NULL            -- active goal at upload; not FK'd (survives archival)
  status          text NOT NULL        -- 'draft' | 'sent'   (default 'draft')
  caption         text NULL            -- reserved (no UI v1)
  mime            text NOT NULL        -- 'video/mp4' | 'video/quicktime' | 'video/webm'
  bytes           int  NOT NULL
  duration_sec    int  NULL            -- true duration from server-side ffprobe (client value advisory only)
  width           int  NULL            -- advisory
  height          int  NULL            -- advisory
  -- pass-1 overview (auto whole-clip watch; written by watchClip):
  exercise        text NULL            -- short PL exercise name
  segment_start   int  NULL            -- sec; start of the exercise portion (pass-2 window)
  segment_end     int  NULL            -- sec; end of the exercise portion
  angle           text NULL            -- 'front'|'side'|'45'|'back'|'overhead'|'other'
  angle_note      text NULL            -- short PL: what this angle shows / can't show
  motion          text NULL            -- 'dynamic'|'static' (→ pass-2 fps)
  observations    jsonb NULL           -- PL[] candidate areas worth a close look
  watched_at      timestamptz NULL
  watcher_model   text NULL
  -- cached Files-API handle (one upload, reused by the deep analysis + follow-ups):
  gemini_file_name       text NULL
  gemini_file_expires_at timestamptz NULL
  created_at      timestamptz NOT NULL default now()
  index (user_id, created_at)
```

**`clip_analysis` table** (child; one row per `analyze_clip` call — the comprehensive critique
and any later targeted follow-ups; mirrors `photo_analysis` plus clip knobs):

```
clip_analysis
  id          uuid PK (defaultRandom)
  clip_id     uuid NOT NULL → clips.id ON DELETE CASCADE
  question    text NOT NULL        -- the trainer's context-rich focus (PL); '' if none
  analysis    text NOT NULL        -- freeform PL critique prose the coach reads
  highlights  jsonb NOT NULL       -- [{ t, label, kind, description, photo_id }] (see §8); may be [] for a targeted follow-up needing no frame
  fps         int  NULL            -- sampling rate used for this call
  model       text NOT NULL        -- analyzer model id
  cost_usd    numeric(10,4) NOT NULL default '0'   -- this analysis's Gemini cost (see §10)
  created_at  timestamptz NOT NULL default now()
  index (clip_id, created_at)      -- "most recent N per clip" for resurfacing
```

**`photos` table gains one column:** `source_clip_id uuid NULL` — provenance for
agent-extracted highlight frames (not FK'd; survives clip deletion). Highlight frames are
ordinary `photos` rows with `status='sent'`, `kind='form'`, `source_clip_id` set,
`description`/`agentNote` populated from the highlight (so the photo describer never touches
them and the coach can recall them later via `[PHOTOS_INDEX]`). The `clip_analysis.highlights`
jsonb records each highlight's resulting `photo_id`.

`draft` = uploaded from composer, not yet attached. `sent` = referenced by a chat message;
permanent. Same reaping policy as photos (drafts older than 24 h cleaned opportunistically).

## 5. Routes (`src/app/api/clips/`)

Mirror the photo routes, with video-appropriate limits:

- **`POST /api/clips`** — multipart (`file` + advisory `duration`/`width`/`height`), auth,
  Node runtime. Validates the **container by magic bytes** (mp4/mov via the `ftyp` box at
  offset 4; webm/mkv via the `0x1A45DFA3` EBML header), caps at `MAX_CLIP_BYTES` (**100 MB**)
  and `MAX_CLIP_DURATION_SEC` (**90 s**). The duration cap is a **real server-side check**:
  after writing the file the route runs **`ffprobe`** (ffmpeg is installed for frame extraction
  anyway) to read the true duration and rejects > 90 s; the client-reported `duration` is
  advisory UX only (fast pre-upload rejection) and is never trusted for the cap. Stores the
  ffprobe duration on the row, inserts a `draft` row, returns `{ id }`. Reaps stale drafts
  opportunistically.
- **`DELETE /api/clips/[id]`** — removes a draft (composer "X"). Drafts only; ownership-checked.
- **`GET /api/clips/[id]`** — authed, ownership-checked, streams the file with the stored
  `Content-Type`, `X-Content-Type-Options: nosniff`, and **HTTP Range support** (so the
  `<video>` element can seek). `Cache-Control: private, immutable`.

**Chat route (`POST /api/chat`)** gains `clipId?: uuid` (single, optional). Server verifies
ownership, flips it `draft → sent`, persists `metadata.clip = { id, mime, durationSec }` on the
user message, then runs **pass 1** (the auto watch, §7/§8) synchronously — like the photo
describer runs before the trainer turn — emitting a `"oglądam nagranie…"` status event first so
the wait isn't dead air. The overview is then in context when the trainer turn starts. `message`
may be empty when a clip is present. No job is enqueued.

## 6. Client: composer, validation, rendering

**Composer** (extend the shared `ChatComposer` + a `useClipAttachment` hook alongside
`usePhotoAttachments`):
- The existing picker menu gains a "nagranie" path with `accept="video/*"` (mobile offers
  the camera). Photos and a clip are mutually exclusive per message in v1 (a clip occupies
  the attachment slot; keep it simple).
- **No canvas processing.** On pick, read duration via a throwaway `<video>`
  `loadedmetadata`; reject > 90 s or > 100 MB with a Polish toast *before* uploading. Then
  upload raw to `POST /api/clips`, showing an upload-progress thumbnail (first-frame poster
  via `<video>` + canvas is optional polish; a generic film tile is fine for v1).
- Send enables when text is non-empty OR a clip is fully uploaded; disabled while uploading
  or streaming. (The streaming-disable is also what prevents a concurrent/fork message during
  the ~20–40 s two-pass turn — §3.)

**Rendering the uploaded clip** (`Message.tsx`): a user bubble with a clip renders a
`<video controls preload="metadata" src="/api/clips/{id}">` (capped height). Missing file →
"nagranie niedostępne" placeholder, never a broken element.

**Rendering the critique with inline frames** — the critique is the trainer's **normal reply**
(the turn that called `analyze_clip`); its prose embeds the highlight frames inline. This
mirrors the inline-video toggle pipeline 1:1 (confirmed against `Message.tsx`, `loop.ts`,
`chatClient.ts`, `historyItems.ts`):

- **Sentinel link in prose.** The coach writes each frame as `[etykieta](#frame:<photoId>)`
  inside the reply text (the `id` is the frame's `photos.id`, from the tool result — never a path).
- **Transport (co-located, no round-trip).** The frame refs ride on the message as
  `metadata.frames = InlineFrameRef[]` where `InlineFrameRef = { id, caption }` — the exact
  pattern as `metadata.videos`. The loop **collects** them off the `analyze_clip` tool result
  (`collectClipFrames`, a sibling of `collectVideos`) and attaches them to the `final` event;
  the chat route persists `metadata.frames`; `historyItems.ts` rehydrates them unconditionally;
  the assistant `ChatItem` carries them.
- **Positional render.** Extend `Message.tsx`'s `react-markdown` custom `<a>` renderer with a
  second branch: `^#frame:(.+)$` → look the id up in a `Map<id, InlineFrameRef>` built from
  `metadata.frames` → render a new **`InlineFrameToggle`** in place; unknown id → plain text
  (the label), never a broken image. `<img>` is phrasing content, so it mounts safely inside
  markdown `<p>`/`<li>`, just like the existing `<iframe>` toggle.
- **`InlineFrameToggle`** (`src/ui/clips/InlineFrameToggle.tsx`, modeled on
  `ExerciseVideoToggle`): collapsed = an inline `🖼 <label>` button (lazy — no image loaded);
  expanded = the full frame `<img src="/api/photos/{id}">` (frames are `photos` rows) + the
  highlight `description` as caption. Tap toggles; the `<img>` mounts only while open.
- **Fallback list.** Any extracted frame the coach didn't link inline renders as a collapsed
  `InlineFrameToggle` in a compact "Klatki z nagrania" group below the message — a frame is
  never lost (mirrors `VideoFallbackList`).

All strings in `messages/pl.json`.

## 7. The turn: ingest watch → trainer reads overview → `analyze_clip` → reply

1. **Pass 1 (auto, in the chat route).** On a clip-bearing message, after marking the clip
   `sent`, the route runs `watchClip(clip_id)` (§8) synchronously — uploads the clip to the
   Files API, caches the handle, and produces the overview — then injects it into trainer
   context as an **id-prefixed** marker:
   `[Nagranie od użytkownika — id {clipId} — ~{Ns}, ujęcie: {angle} ({angle_note}); ćwiczenie:
   {exercise}; ruch: {motion}; segment {start}–{end}s; warto przyjrzeć się: {observations}.
   Aby uzyskać szczegółową analizę z klatkami wywołaj analyze_clip (dodaj kontekst: cel, staż,
   na co zwrócić uwagę).]`
2. **Trainer reasons.** With the overview + goal/profile/the user's concern, the trainer
   decides: is the angle adequate? what to focus on? proceed or ask for a re-film?
3. **Pass 2 (`analyze_clip` tool).** The trainer calls
   `analyze_clip({ clip_id, focus, segment?, fps? })` — `focus` = its context-rich directives;
   `segment` defaults to the overview's; `fps` defaults from `motion`. The tool runs the deep
   critique on the windowed clip + extracts frames (§8), persists a `clip_analysis` row, and
   returns the structured result. A tool-use chip ("Analizuję nagranie…") is the in-turn feedback.
4. **Reply.** The trainer composes the critique via `send_user_message`, weaving
   `[etykieta](#frame:<photoId>)` links for the key highlights.

**Guaranteeing the deep pass runs.** Calling `analyze_clip` after a watch is made **mandatory
by the system prompt** (§9) — except when the overview shows a bad angle / no exercise, where
the trainer should instead ask the user (e.g., for a side re-film); the mock enforces the
sequence in tests (§11). **A deterministic safety net ships in v1** (the trainer is DeepSeek, a
weaker instruction-follower than Gemini, so prompt-only is not enough): after the turn, if the
overview marked the clip `analyzable` yet **no** `clip_analysis` row was written for that clip,
the route re-prompts the trainer **once** with an explicit instruction to call `analyze_clip`.
The retry fires only for `analyzable` clips, so a legitimately-declined bad-angle clip is left
alone; one retry, then the turn proceeds with whatever reply resulted.

## 8. The two vision passes

Both are single-shot `generateContent` calls (the **eyes**; not the agent loop). Pass 1 lives
in `src/server/clips/watch.ts`, pass 2 in `src/server/clips/analyze.ts`. Both record cost via
`recordLlmCall` (`source: 'clip_watch'` / `'clip_analyze'`). Model = `CLIP_ANALYZER_MODEL`
(default `gemini-3.5-flash`), same override pattern as `PHOTO_DESCRIBER_MODEL`. Both reference
the **same uploaded Files-API handle** cached on the `clips` row (one upload per clip).

### Pass 1 — `watchClip(clip_id)` (auto, cheap overview)

Upload disk clip → Files API → poll `PROCESSING→ACTIVE` (5-min deadline) → cache
`gemini_file_name`/`gemini_file_expires_at` on the row → `generateContent` over the **whole
clip at low fps** (≈1–2), `MEDIA_RESOLUTION_LOW`, minimal thinking, `responseMimeType:
'application/json'`. Prompt is conversation-aware (the user's message + recent chat, ≤2000
chars, like `describeNewPhoto`) but light. Output (English keys; Polish values):

```
{ exercise, analyzable,                 // PL name; is there a clear exercise to analyze?
  segment: { start, end },              // sec — the exercise portion (pass-2 window)
  angle, angle_note,                    // 'front'|'side'|… ; PL note on what it shows/can't
  motion,                               // 'dynamic'|'static'
  reps_estimate,                        // int
  observations: [ "<PL>" ] }            // candidate areas worth a close look
```

Written to the `clips` row; injected as the marker (§7). No frames, no `clip_analysis` row.

### Pass 2 — `analyze_clip({ clip_id, focus, segment?, fps? })` (tool, deep, focused)

A normal typed tool (`src/server/agent/tools/clips.ts`), registered in `tools/index.ts`,
audited by the loop. **No job runner, no `agent_jobs`, no proactive message.** `execute`:

1. **Vision call** on the cached handle, **windowed** to the segment:
   ```
   contents = [
     { fileData: { fileUri }, videoMetadata: { startOffset: segment.start,
                                               endOffset: segment.end, fps } },
     buildClipAnalysisPrompt({ focus, recentContext, userMessage, overview }),   // text
   ]
   config = { mediaResolution: MEDIA_RESOLUTION_LOW,
              thinkingConfig: { thinkingLevel: MEDIUM },   // HIGH = a consistency lever (§variance)
              responseMimeType: 'application/json' }
   ```
   The prompt carries: the technique-expert persona; **the trainer's `focus`** (goal/age/concern
   + the overview's angle/observations); the user's message + recent chat; instructions —
   **absolute** timestamps from clip start, a **mandatory brief safety note** for risky moves
   (inconsistently volunteered — measured), the clip may be slow-motion. Output schema:

   ```
   { exercise, reps, confidence,        // confirm on the windowed view
     analysis,                          // freeform PL critique prose the coach reads
     highlights: [{ t,                  // absolute sec from clip start
                    label,              // ≤6 PL words — frame title (the #frame link text)
                    kind,               // 'good' | 'fault'
                    description }] }     // PL — what the frame shows and why it matters
   }
   ```
   `highlights` is the only structurally load-bearing part (frame cutting + `#frame` ids); the
   coaching detail lives in freeform `analysis` (no forced `strengths[]`/`faults[]` arrays,
   which pad — relevant given the run-variance).
2. **Frames** — for each highlight cut a still:
   `ffmpeg -y -i <clip> -ss <t> -frames:v 1 -q:v 2 <out.jpg>` (`-ss` after `-i` = frame-accurate;
   ffmpeg auto-uprights rotated phone clips). `t` is absolute clip time (Gemini reports absolute
   time even on a windowed analysis — confirmed in the experiment), so ffmpeg cuts the original
   file correctly. Insert a `photos` row (`status='sent'`, `kind='form'`, `source_clip_id`,
   `description=highlight.description`, `agentNote=highlight.label`), recording `photo_id` into
   the highlight.
3. **Persist** one `clip_analysis` row (`question`=focus, `analysis`, `highlights` jsonb with
   `photo_id`s, `fps`, `model`, `cost_usd`). Best-effort; a failed insert logs but the trainer
   still gets the result.
4. **Return** `{ exercise, reps, confidence, analysis, highlights:[{…, photo_id}] }`. The loop's
   `collectClipFrames` folds the highlights into `final.frames` → `metadata.frames` on the reply
   (§6); the trainer writes `#frame:<photo_id>` links.

**Budget.** Pass 1 runs in the chat route *before* the trainer turn, so the route checks
`isTrainerOverBudget` itself before the watch — if over, it skips the watch + the turn and
returns `TRAINER_BUDGET_MESSAGE`. Pass 2 is additionally covered by `runAgent`'s start-of-turn
gate. Vision is bounded (one clip per turn) and every call is recorded to `llm_calls`.

## 9. Agent integration (trainer reads text only)

Mirror the photo text-injection + resurfacing pattern (`src/server/agent/context.ts`,
following `2026-06-22-photo-2pass-completion`):
- **`[CLIPS_INDEX]` + resurfaced analyses** — recent clips as one-liners (from the pass-1
  overview), with each clip's most-recent `clip_analysis` rows hung beneath (exactly the
  `[PHOTOS_INDEX]` resurfacing), so analyses survive context compaction:
  ```
  [CLIPS_INDEX]
  - {id} {date} {exercise ?? '(nieobejrzane)'} [{angle}]
      · analiza {date}: {analysis↓120}  (focus: {question↓80})
  ```
  Caps mirror photos: **2 most-recent analyses per clip**, a global char budget (oldest dropped).
- The current message's clip is injected as the id-prefixed overview marker (§7). For an
  in-window historical clip that has a deep analysis, inject
  `[Nagranie od użytkownika — id {clipId} — analiza techniki:\n{latest clip_analysis.analysis}]`.
  Never video bytes.
- `ClipRef { id, mime }` added to `AgentInput` / `recentMessages` / message metadata, alongside
  `PhotoRef`.
- **Follow-ups reuse `analyze_clip` (no separate question tool).** For a detail the first
  critique didn't cover, the trainer calls `analyze_clip` again with a narrower `focus`,
  reusing the cached handle (re-uploading if it has expired). It returns the same structured
  shape and may surface one targeted
  frame when that answers better than prose; each call writes a `clip_analysis` row that
  resurfaces. The trainer should **consult existing analyses in `[CLIPS_INDEX]` first** and
  only re-call when it genuinely needs fresh vision.
- **Inline-frame channel** (mirrors `InlineVideoRef`/`metadata.videos`): define
  `InlineFrameRef { id, caption }` in `src/server/agent/types.ts`; add `collectClipFrames` in
  `loop.ts` (sibling of `collectVideos`); extend the `final` event + client `ServerEvent`/`ChatItem`
  with `frames?`; persist `metadata.frames` in the chat/reconcile routes; rehydrate in
  `historyItems.ts`. The `send_user_message.text` param description must note it may contain
  `#frame:<id>` links (as it already notes `#video:<slug>`). Render wiring is §6.
- **System prompt** (`prompts/system.en.md`, English instructions + Polish examples): when a
  nagranie is attached you already have its overview in context; if the angle is adequate, call
  `analyze_clip` (**enrich `focus` with the goal/training-age/concern** + the overview's
  observations), then discuss, weaving key highlights as `[etykieta](#frame:<id>)` using the
  exact `photo_id`s the tool returned (never invent an id). If the angle can't show what's
  needed, ask the user for a re-film instead. You do not see video — you read overview/analysis
  text; prior analyses appear in `[CLIPS_INDEX]`, so **consult them and don't re-ask**; for an
  uncovered detail call `analyze_clip` again with a narrower `focus`. Record durable
  observations in workbook/profile as usual.

## 10. Cost, privacy, safety, infra

- **Cost** (gemini-3.5-flash): pass 1 (whole clip, low fps, no frames) is cheap (~$0.005–0.02);
  pass 2 (windowed deep) ~$0.02–0.04 typical, ≤ ~$0.15 worst case — often *less* than analyzing
  the full clip because the segment window trims dead footage. A follow-up `analyze_clip` costs
  about the same as the first (Gemini vision dominates), so the prompt steers the trainer to
  consult existing analyses before re-calling. The critique prose is part of the normal trainer
  turn. Every call is recorded to `llm_calls`,
  `source`-tagged (`clip_watch` / `clip_analyze`). Daily cap (`TRAINER_DAILY_BUDGET_USD`) gates
  the turn + the watch (§8 Budget).
- **Per-analysis attribution** (`clip_analysis.cost_usd`): each deep-analysis row stores its own
  Gemini cost; per-clip total = `SUM(cost_usd)` over the clip's rows (+ the pass-1 watch in
  `llm_calls`). Cheap child-table read for cost, without changing the ledger or budget sum. The
  `source`-tagged calls surface per-activity in **`/admin/usage`** (which drills by
  `llm_calls.source`; it superseded the planned `/internal/costs`).
- **Privacy:** clips/frames may contain bystanders or children and are sent to a third-party API
  (Gemini). The one-upload-reused handle means the clip sits on Gemini up to ~48 h (auto-expiry)
  rather than per-call deletion — marginal vs. it being there during analysis anyway. Acceptable
  at n=1 (author); if tightened later, eager-delete the handle after the turn and re-upload for
  any follow-up `analyze_clip`. **Before opening to others:** a consent notice at upload + a
  retention note.
  Frames are stored durably per-user; deleting a clip should also remove its `source_clip_id`
  frames (cleanup helper). **Account deletion** (existing flow) cascades the `clips` /
  `clip_analysis` / frame-`photos` rows via FKs, but must also remove
  `{DATA_ROOT}/users/{uid}/clips/` on disk (mirror the photos cleanup) and best-effort delete
  any still-live cached Gemini files.
- **Infra — ffmpeg:** add `ffmpeg` to the **prod `Dockerfile`** and `Dockerfile.dev` (both are
  Alpine → `apk add ffmpeg`). Frame extraction **and** the upload-time `ffprobe` duration check
  (§5) shell out to it; `ffprobe` ships in the `ffmpeg` package. Confirm host ffmpeg for
  `pnpm test:e2e` (host-run app, not the container) or mock the extractor. `GEMINI_API_KEY` must
  remain present in prod even though the trainer is DeepSeek v4 Pro (OpenRouter) — both vision
  passes call Gemini directly (like the photo describer).
- **Rotation:** Gemini tolerates rotated input; ffmpeg auto-uprights extracted frames. No
  pre-normalization required for correctness.
- **Codecs:** iPhone `.mov`/HEVC and Android `.mp4`/H.264 are expected to work via the Files
  API; if a codec is rejected, the pass returns an error and the reply degrades gracefully (§12).

## 11. Mock & testing

- **Mock (`src/server/llm/gemini-mock.ts`):** `watchClip` and `analyze_clip` go through
  `generateAgentStream`, so they hit `gemini-mock.ts` (not `providers/mock.ts`). Add branches
  keyed on each prompt sentinel returning fake JSON: the overview for the watch; the full
  `{exercise, reps, confidence, analysis, highlights:[…]}` for `analyze_clip` (a follow-up uses
  the same branch with a narrower focus).
- **Mock (`src/server/llm/providers/mock.ts`):** add a trainer branch — when the clip overview
  marker is present, emit an `analyze_clip` tool call, then a `send_user_message` whose `text`
  contains a `[etykieta](#frame:<id>)` link for a returned `photo_id` (exercising inline render +
  fallback). Guard sentinels like the close_day branch guards `!lower.includes('zamykasz dzień')`.
- **Unit (host-side, all mocked):** clip fs path confinement; upload route validation (magic
  bytes, size, duration, auth); chat route clipId ownership + draft→sent + metadata + **pass-1
  watch runs before context build**, writing the overview + caching the handle; `analyze_clip`
  reuses the cached handle, windows via `videoMetadata`, writes **one `clip_analysis` row** +
  frame `photos` rows, returns the structured result (a failed `clip_analysis` persist doesn't
  block it); `collectClipFrames` folds highlights into `final.frames`; a follow-up `analyze_clip`
  with a narrower focus writes its own `clip_analysis` row; context builder `[CLIPS_INDEX]` resurfaces honoring
  the **2-per-clip cap + char budget**, injects the id-prefixed overview marker, asserts **zero**
  video/inlineData parts reach the trainer; the `#frame:<id>` → `InlineFrameToggle` mapping (hit
  renders toggle, unknown id → plain text, unlinked frame → fallback list). Mock Gemini and
  ffmpeg at the module boundary.
- **Component:** `InlineFrameToggle` — collapsed (no `<img>` in DOM), click expands (`<img>` with
  the `/api/photos/{id}` src), click collapses.
- **e2e (Playwright, LLM_MOCK=true):** upload a tiny fixture clip → bubble renders `<video>` →
  the watch produces an overview → mock trainer calls `analyze_clip` (tool chip) → reply renders
  an inline `#frame` toggle that expands in place, an unlinked frame shows in the fallback list,
  both survive a reload (rehydrated from `metadata.frames`). Frame extraction uses a fixture clip
  + real ffmpeg (already installed) or a mocked extractor. Reuse `devLogin` isolation. Mind the
  documented gemini-mock/`next dev` staleness — seed via a dev route if driving the agent proves
  flaky.

## 12. Error handling

- Upload failure / oversize / too-long / bad container: 400 with a code; Polish toast.
- **Pass-1 watch failure** (Files API timeout / not-ACTIVE / codec / parse): degrade — inject a
  minimal marker (`id`, "(nie udało się obejrzeć nagrania)") so the turn proceeds; the trainer
  can still `analyze_clip` (which re-uploads) or ask the user to re-send. Never crash the turn.
- **Pass-2 `analyze_clip` failure:** the tool returns an error result (no `clip_analysis` row, no
  frames); the trainer composes a graceful Polish reply ("nie udało mi się przeanalizować
  nagrania — spróbuj krótszego/jaśniejszego ujęcia"). The turn never crashes.
- Missing clip file at render/analysis time → placeholder / tool error, never a broken UI.
- Over budget: the chat route's pre-watch `isTrainerOverBudget` check (and `runAgent`'s
  start-of-turn gate) returns `TRAINER_BUDGET_MESSAGE`; the watch is skipped and no tool runs.
- Disconnect mid-turn (the synchronous-model cost): the in-turn work is lost and the user
  re-sends. This is the one robustness gap the **durable-turn backbone** (separate spec) closes
  app-wide; bounding clip duration keeps the worst-case wait short until then.

## 13. Out of scope (v1)

Async/durable processing (handled app-wide by `2026-06-22-durable-agent-turns-design.md`);
gallery/timeline; captions UI; multiple clips per message; clips on session logging /
`plan_items.actual`; assistant-generated clips; in-browser transcode; a "re-analyze" button
(deliberately omitted — variance); side-by-side clip comparison; pose-estimation overlays;
clip-to-KB or clip-to-workbook media embedding. Each can layer on the same `clips` library
later.

## 14. Implementation notes (verified against the codebase 2026-06-23)

Every "mirror photos / 1:1 with the inline-video toggle" reference point this spec leans on was
checked and **exists as relied on** (photos row + `photo_analysis` child, `describeNewPhoto`
running synchronously in the chat route, `ask_about_photo`, `[PHOTOS_INDEX]` resurfacing with
`ANALYSES_PER_PHOTO=2` / `ANALYSES_CHAR_BUDGET=1500`, `PhotoRef {id,mime}`, `PHOTO_DESCRIBER_MODEL`
override, `photos/fs.ts` id-regex + path confinement; `InlineVideoRef` + `metadata.videos` +
`collectVideos` + the `react-markdown` `<a>` renderer for `#video:<slug>` + `ExerciseVideoToggle`
+ `VideoFallbackList` + the `send_user_message.text` description note). The design is implementable.
Net-new work and a few **exact-shape gotchas** to respect:

- **The Files API is the only genuinely new infra** — no `ai.files.*` usage exists yet.
  Everything downstream has a working template.
- **`LlmSource` is a closed union** (`src/server/llm/cost.ts`) — add `'clip_watch'` and
  `'clip_analyze'` to it (siblings today: `'photo_describe'`, `'exercise_research'`, …).
- **`videoMetadata` offset format:** `research.ts` passes `startOffset`/`endOffset` as **strings**
  `"<n>s"` (not bare numbers) and passes **no `fps`** today. Pass `fps` as a number; format the
  offsets as `` `${sec}s` ``. Follow the `prototype/analyze-windowed.ts` param shape, not §8's
  loose pseudocode.
- **Budget gate is net-new in the chat route:** `isTrainerOverBudget` lives only inside
  `runAgent` today. Since pass-1 watch runs in the route *before* `runAgent`, import + call it
  there ahead of the watch (§8 Budget).
- **Inline-frame collector dedups by `id`** — `collectVideos` dedups by `slug`, but frames have
  no slug. Model `InlineFrameRef` as `{ id, caption }`, key the render `Map` by `id`. (`<img>` is
  phrasing content, so `InlineFrameToggle` mounts safely inside markdown `<p>`/`<li>`, like the
  iframe toggle.)
- **`clip_analysis.analysis`** intentionally diverges from photos' `photo_analysis.answer`
  (clearer name) — a deliberate, documented divergence, not parity drift.
- **`agent_audit` is automatic** — every tool call is audited by the loop; `analyze_clip` needs
  no per-tool audit code.
- **Mocks:** `watchClip`/`analyze_clip` route through `generateAgentStream` → `gemini-mock.ts`
  (add sentinel branches there); the trainer's `analyze_clip` + `#frame:` reply is exercised in
  `providers/mock.ts` (guard new sentinels like the `!lower.includes('zamykasz dzień')` pattern).
- **Trainer model confirmed = DeepSeek v4 Pro via OpenRouter** (prod `.env`); Gemini 3.5 Flash is
  the eyes. The text-only-trainer premise is correct; `GEMINI_API_KEY` required regardless.

**Recommended hardening (not yet ratified — decide during implementation):** cap `highlights[]`
(~6) to bound the synchronous ffmpeg extraction added to the turn; clamp each highlight `t` to
`[segment.start, segment.end]` before cutting; enforce the photo/clip mutual-exclusivity
**server-side** in the chat route (the spec states it only client-side); on `analyze_clip`,
treat a Gemini "file not found / expired" error as a signal to re-upload and retry once rather
than trusting `gemini_file_expires_at` alone.
