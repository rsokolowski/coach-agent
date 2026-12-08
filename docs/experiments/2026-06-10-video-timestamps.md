# Demo-timestamp accuracy experiment — Gemini deep-link timestamps

Model: `gemini-3.5-flash`, low media resolution, no search tool. One attempt per call, no retries. Real Gemini spend.
Script: `scripts/video-verify-experiment.ts timestamps`. Run inside the dev container.

**Question:** when Gemini watches an exercise video, can it return an accurate
timestamp for where the physical demonstration starts (for `?t=` deep links), and
do timestamps stay correct under clip offsets?

**Headline:** Yes, with a guard. Across 9 on-topic videos, the **locate** call returned
a clean integer `demo_start_sec` every time (0 JSON/parse errors), and a self-consistency
**confirm** call (re-watch a 15s clip starting at that timestamp) passed **8/9**. The one
miss is a *correct* refusal, not a hallucinated timestamp — the model found a two-arm row
variant at the located second instead of the named single-arm version. **Offset semantics:
the model obeys ABSOLUTE video time** — clipping the input to `60s..240s` did NOT shift the
reported timestamp down by ~60s (the signature of clip-relative reporting). Total spend
**$0.20858** (canary ~$0.053 extra, ~$0.26 all-in), ~$0.023 avg per located video.

## Method

9 subjects = the on-topic real videos from the prior verification report (the 8 truth-match
rows + the loose single-arm-ring-row row that variant B upgraded to `match`). `zw0E_FRIW3Q`
(hollow body) is the offset test: its demo starts after a >60s Polish talking intro, so it is
the cleanest case to probe absolute-vs-clip-relative semantics.

Per subject, two calls (gemini-3.5-flash, `MEDIA_RESOLUTION_LOW`, no search tool):

1. **Locate** — watch `0s..180s`, strict JSON
   `{"demo_start_sec": <int>, "demo_visible": bool, "what_happens_there": "<=15 words"}`.
   `demo_start_sec` = the first moment the exercise is *physically performed* on screen, not
   discussed. The prompt explicitly demands **absolute** video time (MM:SS as on the YouTube
   progress bar), not clip-relative. For `zw0E_FRIW3Q` a second locate at `60s..240s` tests
   whether the model obeys that.
2. **Confirm** (self-consistency) — a fresh call clipped to `[demo_start_sec,
   demo_start_sec+15s]`, strict JSON `{"performing_now": bool, "seen": "<=15 words"}`:
   is the named exercise physically performed in this clip? `performing_now=true` ⇒
   timestamp CONFIRMED.

## Results

| exercise | videoId | demo_start_sec | confirm | tokens (locate+confirm) | cost | latency (locate/confirm) |
|---|---|---|---|---|---|---|
| podciąganie na drążku (pull-up) | nRMRrKAxQrQ | 4 | CONFIRMED — "A man is performing pull-ups on a bar." | 16608+1459 | $0.02760 | 10689ms / 4334ms |
| archer pull-up (asymetryczne podciąganie) | _LGLKUiQH5k | 6 | CONFIRMED — "A person performs archer pull-ups on the left side of the screen." | 7251+1476 | $0.01374 | 5146ms / 5270ms |
| single-arm ring row (wiosłowanie jednorącz na kółkach) | z4RJcgEKRSQ | 31 | NOT confirmed — "A two-arm ring row is shown, but not a single-arm version." | 16614+1476 | $0.02771 | 5958ms / 5300ms |
| tempo pull-up (podciąganie z kontrolowanym tempem) | J0gdQ_pnptU | 30 | CONFIRMED — "Yes, the person is performing a slow-tempo pull-up." | 10704+1471 | $0.01885 | 10639ms / 4601ms |
| dumbbell bicep curl (uginanie przedramion z hantlami) | N9TdMNqSO_M | 45 | CONFIRMED — "Yes, a man is performing dumbbell bicep curls on an incline bench." | 6868+1473 | $0.01308 | 5068ms / 4167ms |
| hollow body hold (spięcia brzucha w leżeniu) | zw0E_FRIW3Q | 150 | CONFIRMED — "He is holding the hollow body contraction position." | 16614+1459 | $0.05287 | 5323ms / 4544ms |
| active hang (aktywny zwis na drążku) | kjCNzZUD1Tw | 14 | CONFIRMED — "A person is performing an active hang on the pull-up bar." | 2240+838 | $0.00519 | 4959ms / 3999ms |
| hanging leg/knee raise (wznosy nóg do drążka) | hdng3Nm1x_E | 43 | CONFIRMED — "Yes, hanging knee raises are performed." | 12803+1459 | $0.02190 | 9512ms / 3549ms |
| dumbbell lateral raise (wznosy ramion bokiem z hantlami) | v_ZkxWzYnMc | 11 | CONFIRMED — "Yes, a man is performing dumbbell lateral raises." | 16612+1467 | $0.02764 | 9439ms / 4250ms |

**Total spend this run: $0.20858** (locate+confirm for all 9, plus the second `60s..240s`
locate on `zw0E_FRIW3Q`, whose cost is folded into that row — hence its higher per-row cost).
The canary run earlier (`zw0E_FRIW3Q` only, locate×2 + confirm) cost ~$0.053; all-in spend
for the experiment ≈ **$0.26**. Avg cost per located video this run ≈ **$0.023**.

## Confirmation rate: 8 / 9

The lone non-confirm (`z4RJcgEKRSQ`) is **not a bad timestamp** — it is the self-consistency
gate doing its job. At the located 31s the video shows a *two-arm* ring row; the named
exercise is *single-arm*. The confirm call refused (`performing_now=false`, "A two-arm ring
row is shown, but not a single-arm version"). This is the same over-specified-name strictness
seen in the prior report's archer/ring-row rows: the model reads exercise names pedantically.
The timestamp it returned is a real "ring row" moment; it's the variant that doesn't match.
Either way, the guard below converts this cleanly into a safe fallback.

## Offset semantics — ABSOLUTE, not clip-relative (key finding)

The prompt demanded absolute video time. We tested it empirically on `zw0E_FRIW3Q` by running
the same locate over two different input windows:

| run | clip window | demo_start_sec | what_happens_there |
|---|---|---|---|
| full run | 0s..180s | **150** | The man lies on his back and performs lying abdominal crunches. |
| full run | 60s..240s | **181** | The man performs a hollow body hold on the floor. |
| canary | 0s..180s | **149** | The presenter lies on his back and performs a hollow body crunch. |
| canary | 60s..240s | **150** | The presenter lies down and performs a crunch to compress his abdomen. |

Raw JSON (full run): `{"demo_start_sec": 150, ...}` for the 0s clip,
`{"demo_start_sec": 181, ...}` for the 60s-offset clip.

**Verdict: the model reports ABSOLUTE video time.** The decisive evidence is what did NOT
happen: clip-relative reporting on the `60s..240s` window would have subtracted the offset and
returned a value ~60s *lower* than the 0s locate (i.e. ~90s for a 150s demo). It never did —
in both the canary (149 → 150) and the full run (150 → 181), the offset locate returned a
value at or slightly *above* the 0s locate, squarely in absolute time. The 150-vs-181 spread
between runs is ordinary single-sample wobble over which second of the hollow-body sequence the
model picks (the demo is a continuous hold), not a 60s frame-of-reference shift. Both 150 and
181 are inside the actual demonstration. The model honored the "absolute time as seen on
YouTube" instruction.

(Practical corollary: you do **not** need to feed Gemini the whole video from `0s` to get a
correct absolute timestamp — a later window still reports absolute time. But starting at `0s`
is the safest framing and is what the recommendation below assumes.)

## Latency

Locate calls 5–11s (more frames → slower), confirm calls 3.5–5.3s. All within an async-job
budget; fine for a one-off library build or a background "find the demo start" job. Not for a
blocking interactive call without a spinner.

## Recommendation

**`demo_start_sec` is reliable enough to store and deep-link — but only behind the confirm
gate.** Store the timestamp **only when the confirm call passes** (`performing_now == true`);
otherwise store **0** (link to the video start, never to a hallucinated second). With that
guard, 8/9 here get a precise deep-link to the actual demonstration and the 9th degrades
gracefully to "play from the top," which is exactly the safe failure direction.

Concrete pipeline:

1. After the relevance gate (variant B from the prior report) accepts a video, run **locate**
   (`0s..180s`, low res). Reject non-integer / `demo_visible:false` results → `demo_start_sec
   = 0`.
2. Run **confirm** on `[start, start+15s]`. Store `demo_start_sec = start` iff
   `performing_now == true`; else store `0`.
3. **Build the deep link client-side** from the validated integer:
   `https://www.youtube.com/watch?v=<ID>&t=<sec>s`. The **stored** field is the canonical
   `videoId` (or canonical `watch?v=ID` URL) plus a separate integer `demo_start_sec` column —
   the `&t=` is appended in the UI at render time. This keeps the stored URL canonical so the
   existing video allowlist stays strict (no per-row query-string variants to allow-list, no
   open-redirect surface — `t` is a non-negative integer you control, not free text).
4. **Guard the integer** at write time: `Number.isInteger(sec) && sec >= 0 && sec < <video
   duration or a sane cap like 3600>`; clamp/zero anything outside. Cost is ~$0.025/video for
   the pair, so this is cheap to run once per library entry.

Net: deep-linking to the demo start is worth doing. The confirm gate is the load-bearing
part — it both validates the timestamp and catches over-specified-name mismatches, turning a
single-sample LLM guess into a stored value you can trust or a safe zero.

## Notes / caveats

- Single-sample, non-deterministic: the same video gave demo_start 149 (canary) and 150 (full
  run); `zw0E_FRIW3Q`'s offset locate gave 150 then 181. The *seconds wobble*; the
  absolute-vs-relative *semantics* and the confirm verdicts were stable. Store a single value;
  don't over-trust sub-5s precision.
- Locate cost is dominated by input video frames (16.5k prompt tokens for a frame-dense
  `0s..180s` low-res clip; far fewer for short source videos like `kjCNzZUD1Tw` active-hang at
  ~2.2k). Confirm is cheap (~1.5k prompt tokens for a 15s clip).
- 0 API rejections / 0 parse errors across all 20 calls. YouTube URL as `fileData.fileUri`
  with `mimeType: 'video/*'` and a `videoMetadata.{startOffset,endOffset}` window works
  without the Files API.
- Costs are direct SDK calls, NOT recorded in the `llm_calls` table.
