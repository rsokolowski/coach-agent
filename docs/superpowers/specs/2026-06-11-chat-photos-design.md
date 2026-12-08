# Chat photos — design

Date: 2026-06-11
Status: approved (brainstormed interactively; all sections reviewed by the user)

## Goal

Let the user attach photos to chat messages so the coach gets visual context:
equipment photos ("this is my home setup"), progression/physique photos, and
form-check photos. Photos must feel native to the chat, persist durably, and be
recallable by the agent later (e.g. compare progression pics months apart).

## Decisions (from brainstorming)

1. **Durable library + agent recall.** Photos are stored permanently per user.
   The model sees them when sent; the agent can list and re-view past photos via
   tools. Not ephemeral, not describe-and-discard.
2. **Surfaces:** main `/chat` composer AND the exercise mini-chat
   (`ExerciseChatSheet` on `/today`). Both already share `useChatStream`.
3. **History window:** photos riding any of the last 10 messages are re-attached
   as image parts every turn (natural follow-ups beat the marginal token cost).
4. **No gallery UI in v1.** Thumbnails in chat bubbles + full-screen lightbox +
   agent recall only. A gallery can be layered on the same library later.
5. **Architecture:** dedicated upload endpoint + filesystem library
   (upload-on-pick), not base64-in-chat-POST, not Gemini Files API (whose files
   expire after ~48 h, incompatible with a durable library).

## Storage & data model

**Files:** `/data/users/{uid}/photos/{photoId}.{ext}` — sibling of `kb/`,
managed by a new `src/server/photos/` module (store + fs helpers). Photo ids are
server-generated UUIDs (no user-controlled path component); the fs helper still
validates id format and confines resolved paths, same discipline as `kb/fs.ts`.

**New `photos` table (Drizzle, `src/server/db/schema.ts`):**

```
photos
  id          uuid PK (defaultRandom)
  user_id     text NOT NULL → users.id (cascade delete)
  goal_id     uuid NULL          -- active goal at upload; photo survives goal archival (no FK)
  status      text NOT NULL      -- 'draft' | 'sent'
  caption     text NULL          -- optional user caption (Polish); no UI in v1, column reserved
  kind        text NULL          -- 'equipment' | 'progress' | 'form' | 'other' — set by the agent
  agent_note  text NULL          -- agent's short Polish description, shown in its photo index
  mime        text NOT NULL      -- 'image/jpeg' | 'image/png' | 'image/webp'
  width       int NOT NULL       -- advisory, reported by client
  height      int NOT NULL       -- advisory, reported by client
  bytes       int NOT NULL
  created_at  timestamptz NOT NULL default now()
  index (user_id, created_at)
```

`draft` = uploaded from the composer but not yet attached to a sent message.
`sent` = referenced by a chat message; permanent.

## Routes

- **`POST /api/photos`** — multipart upload (`file` field + advisory
  `width`/`height` fields), auth required, Node runtime. Validates mime by magic
  bytes (jpeg/png/webp only), caps at 8 MB. Writes the file, inserts a `draft`
  row, returns `{ id }`. Each upload opportunistically deletes that user's
  `draft` photos older than 24 h (file + row) — orphan cleanup without a cron.
- **`DELETE /api/photos/[id]`** — removes a draft (composer "X"). Drafts only;
  `sent` photos are permanent. Ownership-checked.
- **`GET /api/photos/[id]`** — authed, ownership-checked, streams the file with
  correct `Content-Type` and `Cache-Control: private, immutable` (a photo never
  changes for a given id).

**Chat route changes (`POST /api/chat`):** body gains
`photoIds: uuid[] (max 4, optional)`. Server verifies every id belongs to the
requesting user (400 otherwise), flips them `draft → sent`, and persists
`metadata.photos = [{id, mime, width, height}]` on the user message — same
`metadata` pattern as `formAnswers`/`citations`. `message` may be empty when
`photoIds` is non-empty (a photo alone is a valid message); the min(1)
constraint relaxes accordingly.

## Client-side image processing

On pick/paste/drop: canvas re-encode to JPEG, longest edge ≤ 1536 px
(`createImageBitmap` + `drawImage`; browsers honor EXIF orientation during
decode). This simultaneously (a) shrinks uploads to ~100–400 KB, (b) caps Gemini
token cost per image, (c) strips EXIF incl. GPS. iPhone HEIC works because
Safari decodes HEIC natively before the re-encode. Formats the browser can't
decode → Polish error toast. No `sharp` / native deps server-side; the server
validates magic bytes + size and trusts client dims (display-only).

## Composer UX (shared component used by ChatPanel + ExerciseChatSheet)

- Paperclip button left of the input → native picker, `accept="image/*"
  multiple` (mobile offers camera/library automatically; no `capture` attr).
- Desktop: clipboard paste into the input and drag-and-drop onto the chat area
  feed the same attachment flow.
- On pick each photo immediately shows in a thumbnail strip above the input
  (local preview): spinner while uploading → check on success → red retry state
  on failure. Each thumbnail has an X (calls `DELETE /api/photos/[id]`).
- Max 4 photos per message; picking more keeps the first 4 + Polish toast.
- Send enables when text is non-empty OR ≥ 1 photo is fully uploaded; send is
  disabled while any upload is in flight. Composer disabled while streaming, as
  today.

## Message rendering

- User bubbles render photos as a grid above the text: 1 photo → single large
  (~240 px) thumbnail; 2–4 → two-column grid. Loaded via `GET /api/photos/[id]`.
- Tap → full-screen lightbox (reuse `src/ui/common/Modal.tsx`): dark overlay,
  `object-contain`, tap/Escape closes, swipe/arrows navigate within the
  message's photos.
- `ChatItem` (user kind) gains `photos: [{id, mime, width, height}]`; the chat
  page rebuilds them from `metadata.photos` on reload, so history renders
  identically.
- Missing file → "zdjęcie niedostępne" placeholder tile, never a broken image.
- All strings in `messages/pl.json` (attach label, errors: too large / wrong
  type / too many / failed, alt text, lightbox close). Alt text = caption else
  "Zdjęcie przesłane przez użytkownika".

## Agent integration

**Context (`src/server/agent/context.ts`):**
- New user message → `parts: [{text: timestamped message}, ...inlineData]`
  (base64 read from photo files).
- Historical messages in the 10-message window with `metadata.photos` get image
  parts re-attached the same way. The chat route's history SELECT now also
  pulls `metadata`.
- Missing file at build time → `[zdjęcie niedostępne]` text placeholder; a lost
  file never crashes a turn.
- Preamble gains **`[PHOTOS_INDEX]`**: the user's most recent 50 photos as
  one-liners — `id, date, kind, agent_note ?? caption ?? '(bez opisu)'`.
- `AgentInput.recentMessages` entries and the new-message input gain optional
  photo refs; types in `src/server/agent/types.ts`.

**Tools (registered in `tools/index.ts`, documented in `system.en.md`):**
- **`view_photos({photoIds})`** (max 6) — recall. Validates ownership, returns
  `{ok, photoIds}`; the loop special-cases the result and appends the actual
  `inlineData` parts alongside the `functionResponse` in the same user-role
  content, so the model sees the photos on its next iteration. (If Gemini
  rejects mixed functionResponse+inlineData parts in one content, push the
  images as a separate user-role content immediately after — equivalent
  behavior, decided during implementation.)
- **`set_photo_meta({photoId, kind?, note?})`** — agent curates its own photo
  index (same self-managed-memory ethos as the KB). Audited in `agent_audit`.

**System prompt additions** (English instructions + Polish examples): react to
what's actually visible in user photos; for photos worth remembering set
`kind`/note via `set_photo_meta` and record durable observations in
workbook/profile as usual; use `[PHOTOS_INDEX]` + `view_photos` for look-backs
and comparisons (progression).

**Jobs:** `session_review`/`close_day` run the same loop, so the index and
tools are available there automatically. No extra work.

## Cost

≤ 1536 px image ≈ 250–1000 input tokens (~$0.0004–0.0015/photo/turn at
gemini-3.5-flash pricing). Worst case (photo-heavy history window) adds roughly
half a cent per turn. Bounds: 4 photos/message, 6 per `view_photos` call,
50-entry index. `llm_calls` records usage as usual.

## Error handling

- Upload failures: visible + retryable per-thumbnail in the composer.
- Ownership mismatch / non-draft delete / bad mime / oversize: 400 with a code;
  Polish message in the UI.
- Missing files degrade to placeholders in both UI and model context.

## Testing

- **Unit (host-side, all mocked per project rule):** photo fs path confinement;
  upload route validation (magic bytes, size, auth); chat route photoId
  ownership + draft→sent flip + metadata persistence; context builder inlineData
  injection + placeholder fallback; loop `view_photos` part injection;
  `set_photo_meta` audit write.
- **Mock LLM (`gemini-mock.ts`):** detect image parts in request contents →
  reply "Widzę zdjęcie…"; new `photo-recall` keyword pattern fakes a
  `view_photos` tool call.
- **e2e (Playwright, LLM_MOCK=true):** upload fixture image → thumbnail strip →
  send → bubble renders image → mock acknowledges; lightbox open/close; draft X
  removal. Reuse `devLogin` isolation.

## Out of scope (v1)

- Gallery/timeline screen (layer on later atop the same library).
- Captions UI (column reserved).
- Server-side re-encoding/thumbnailing (`sharp`), image variants/resizing on
  `GET /api/photos/[id]`.
- Video/GIF attachments.
- Assistant-sent images.
- Photo attachments on session logging / `plan_items.actual`.
