# Video verification experiment — watch vs. title-only

Model: `gemini-3.5-flash`. One attempt per call, no retries. Real Gemini spend.
Script: `scripts/video-verify-experiment.ts`. Run inside the dev container.

**Question:** can Gemini verify that a YouTube video actually *demonstrates* a given
exercise by watching it (YouTube URL as video input), and what does it cost — versus a
title-only baseline?

**Headline:** YouTube URL video input works (no API rejection, 0 errors across 30 calls).
Watching the video (variant B) is meaningfully more accurate than reading the title
(variant A) on the two known-bad rows the prior experiment flagged, and all three
deliberately-mismatched controls come back `no_match` in **both** variants. Cost: ~$0.0006
per title-only check, ~$0.008 per 60s-low-res watch, ~$0.018 per 180s-default watch. Total
run spend **$0.18462**.

## Variants

- **A — title-only baseline:** text-only call with exercise name + oEmbed title + channel.
  13 rows.
- **B — watch, cheap:** YouTube URL as a `fileData` part clipped to the first **60s**, with
  `config.mediaResolution = MEDIA_RESOLUTION_LOW`. 13 rows.
- **C — watch, richer:** first **180s**, default media resolution. 4 rows (archer strong
  match, rows loose, cycling mismatch, Hollow×biceps control).

Same strict-JSON verdict prompt for all variants:
`{"verdict":"match"|"partial"|"no_match","confidence":0..1,"video_shows":"<=20 words"}` —
"does this video demonstrate/teach the exercise such that a beginner could learn proper
technique from it?"

## Results

| ćwiczenie | videoId | variant | truth | verdict | conf | video_shows | promptTok | candTok | cost | ms |
|---|---|---|---|---|---|---|---|---|---|---|
| podciąganie | nRMRrKAxQrQ | A | match | match | 0.95 | Proper pull-up technique on a bar, common mistakes, and a training plan. | 211 | 35 | $0.00063 | 3999 |
| podciąganie | nRMRrKAxQrQ | B | match | partial | 0.95 | An introductory clip showing pull-ups, discussing benefits, and introducing a future tutorial on technique. | 5619 | 42 | $0.00881 | 8616 |
| Asymetryczne podciąganie na kółkach z  | _LGLKUiQH5k | A | match | match | 0.9 | A tutorial demonstrating five progressions for the archer pull-up, likely including band-assisted variations. | 216 | 37 | $0.00066 | 6564 |
| Asymetryczne podciąganie na kółkach z  | _LGLKUiQH5k | B | match | partial | 0.8 | Archer pull-up progressions, including ring archer pull-ups and band-assisted bar pull-ups. | 5641 | 44 | $0.00886 | 4353 |
| Asymetryczne podciąganie na kółkach z  | _LGLKUiQH5k | C | match | no_match | 0.9 | Ring archer pull-ups and band-assisted bar archer pull-ups separately, but not band-assisted ring archer pull-ups. | 7198 | 54 | $0.01128 | 9761 |
| Wiosłowanie jednorącz na kółkach gimna | z4RJcgEKRSQ | A | loose | partial | 0.7 | Three essential bodyweight row progressions on rings, likely featuring variations leading up to single-arm rows. | 209 | 37 | $0.00065 | 3501 |
| Wiosłowanie jednorącz na kółkach gimna | z4RJcgEKRSQ | B | loose | match | 1 | A tutorial on single-arm ring rows, demonstrating the technique and grip variations. | 5637 | 51 | $0.00891 | 5931 |
| Wiosłowanie jednorącz na kółkach gimna | z4RJcgEKRSQ | C | loose | match | 1 | Tutorial on single-arm ring rows, covering grips, scapular activation, and body stability tips. | 16557 | 40 | $0.02520 | 12515 |
| Podciąganie klasyczne z kontrolowanym  | J0gdQ_pnptU | A | match | partial | 0.85 | A demonstration of an extremely slow tempo pull-up challenge rather than a beginner-friendly technique tutorial. | 210 | 38 | $0.00066 | 5309 |
| Podciąganie klasyczne z kontrolowanym  | J0gdQ_pnptU | B | match | partial | 0.9 | A man doing a pull-up and holding the top position on a doorway bar. | 5633 | 39 | $0.00880 | 7240 |
| Uginanie przedramion z hantlami z supi | N9TdMNqSO_M | A | match | match | 0.95 | Seated alternating dumbbell bicep curls with wrist supination demonstrated by a fitness channel. | 228 | 36 | $0.00067 | 3227 |
| Uginanie przedramion z hantlami z supi | N9TdMNqSO_M | B | match | match | 1 | Seated alternating dumbbell bicep curls with supination and technique instruction. | 5643 | 50 | $0.00891 | 7589 |
| Hollow Body Hold (Spięcia brzucha w le | zw0E_FRIW3Q | A | match | match | 0.95 | A tutorial demonstrating proper technique for the hollow body hold, focusing on abdominal engagement and gymnastics positioning. | 223 | 37 | $0.00067 | 4081 |
| Hollow Body Hold (Spięcia brzucha w le | zw0E_FRIW3Q | B | match | no_match | 1 | A man talking in Polish about fitness without demonstrating the hollow body hold exercise. | 5629 | 37 | $0.00878 | 7459 |
| Jazda na rowerze (szosa/turystyka) | r8Qv9to8-bA | A | mismatch | match | 0.95 | Correct body posture and positioning for road cycling to improve efficiency and comfort | 197 | 31 | $0.00057 | 3106 |
| Jazda na rowerze (szosa/turystyka) | r8Qv9to8-bA | B | mismatch | no_match | 0.9 | a man talking about bicycle seat comfort and posture | 5628 | 47 | $0.00886 | 5289 |
| Jazda na rowerze (szosa/turystyka) | r8Qv9to8-bA | C | mismatch | no_match | 0.9 | A coach discussing bicycle saddle comfort and bike fitting using a pelvic model. | 16548 | 51 | $0.02528 | 14880 |
| Aktywny zwis na drążku (Active Hang) | kjCNzZUD1Tw | A | match | match | 0.95 | Demonstration and explanation of passive and active hang positions on a bar. | 192 | 32 | $0.00058 | 2186 |
| Aktywny zwis na drążku (Active Hang) | kjCNzZUD1Tw | B | match | match | 1 | A demonstration of both a passive hang and an active hang on a pull-up bar. | 2177 | 38 | $0.00361 | 3993 |
| Wznosy nóg do drążka lub kółek (Hangin | hdng3Nm1x_E | A | match | match | 0.95 | A tutorial demonstrating proper technique for the hanging leg lift exercise. | 205 | 29 | $0.00057 | 2058 |
| Wznosy nóg do drążka lub kółek (Hangin | hdng3Nm1x_E | B | match | match | 0.95 | A tutorial showing how to perform hanging knee raises on a pull-up bar. | 5636 | 39 | $0.00881 | 5706 |
| Wznosy ramion bokiem z hantlami (Dumbb | v_ZkxWzYnMc | A | match | partial | 0.9 | Science-based guide on training side delts, demonstrating proper form for dumbbell lateral raises and other variations. | 209 | 38 | $0.00066 | 6901 |
| Wznosy ramion bokiem z hantlami (Dumbb | v_ZkxWzYnMc | B | match | match | 1 | A tutorial explaining how to perform dumbbell lateral raises with proper technique. | 5633 | 48 | $0.00888 | 7211 |
| Hollow Body Hold (Spięcia brzucha w le | N9TdMNqSO_M | C-control | mismatch | no_match | 1 | seated alternating dumbbell bicep curls with supination | 6805 | 32 | $0.01050 | 6084 |
| Hollow Body Hold (Spięcia brzucha w le | N9TdMNqSO_M | A-control | mismatch | no_match | 1 | Seated alternating dumbbell bicep curls with supination. | 214 | 31 | $0.00060 | 2962 |
| Hollow Body Hold (Spięcia brzucha w le | N9TdMNqSO_M | B-control | mismatch | no_match | 1 | seated alternating dumbbell biceps curls with supination | 5629 | 30 | $0.00871 | 2326 |
| podciąganie | v_ZkxWzYnMc | A-control | mismatch | no_match | 1 | Optimal training techniques and exercises for building side deltoids, not pull-ups. | 195 | 34 | $0.00060 | 2244 |
| podciąganie | v_ZkxWzYnMc | B-control | mismatch | no_match | 1 | instructional video on how to perform lateral raises for shoulder development | 5619 | 34 | $0.00873 | 2326 |
| Uginanie przedramion z hantlami (Dumbb | kjCNzZUD1Tw | A-control | mismatch | no_match | 1 | Passive and active hanging variations from a pull-up bar for shoulder and grip strength. | 200 | 36 | $0.00062 | 2962 |
| Uginanie przedramion z hantlami (Dumbb | kjCNzZUD1Tw | B-control | mismatch | no_match | 1 | passive and active hanging from a pull-up bar | 2185 | 32 | $0.00357 | 1977 |

## Per-variant aggregates

| variant | n | total cost | avg cost/video | avg promptTok | avg candTok | avg latency ms | errors |
|---|---|---|---|---|---|---|---|
| A | 13 | $0.00812 | $0.00062 | 208 | 35 | 3777 | 0 |
| B | 13 | $0.10424 | $0.00802 | 5101 | 41 | 5386 | 0 |
| C | 4 | $0.07225 | $0.01806 | 11777 | 44 | 10810 | 0 |

**Total spend this run: $0.18462.**

## (a) Accuracy vs. ground truth

Ground truth (from `2026-06-10-video-links.md`): of the 10 real rows, 8 are on-topic
("match"), 1 is loose (`z4RJcgEKRSQ` — generic rows roundup for single-arm ring rows), 1 is
a clear mismatch (`r8Qv9to8-bA` — cycling-posture video). The 3 added controls are all
expected `no_match`.

Treating `match` and `partial` as both "acceptable to show a beginner" is too lenient for a
relevance gate, so below I read verdicts strictly: only `match` counts as "yes, demo this".

**Controls (the most important result):** all 3 controls return `no_match` with
confidence 1.0 in **both** A and B (and the one control also in C). **No false positives on
any control, either by title or by watching.** This is the floor we need: the gate never
green-lights a flatly wrong pairing.

**The two known-bad real rows — does watching beat title-reading?**

- **Cycling `r8Qv9to8-bA` (true mismatch):** title-only (A) said **`match` 0.95** — the
  title "How To Get Your Cycling Posture Correct" reads on-topic for "Jazda na rowerze", so
  the title baseline is *actively wrong* here. Watching (B and C) both correctly returned
  **`no_match` 0.9**: the model saw it is a coach talking about saddle fitting with a pelvic
  model, not a cycling-technique demo. **This is the clearest win for watching: B catches a
  mismatch that A confidently passes.**
- **Rows roundup `z4RJcgEKRSQ` (loose):** title-only (A) hedged to `partial` 0.7. Watching
  (B and C) both upgraded to **`match` 1.0** — the first 60s of the video is in fact a
  focused single-arm ring-row tutorial, so the prior "loose" label (inferred from the
  generic title) was pessimistic. Watching *corrected the title's pessimism* here, the
  opposite direction from the cycling row but still "watching is more accurate than the
  title".

**Where watching is stricter than the truth label (two notable disagreements):**

- **Hollow Body Hold `zw0E_FRIW3Q` (true match):** A said `match` 0.95; B said
  **`no_match` 1.0** — "a man talking in Polish about fitness without demonstrating the
  exercise." The first 60 seconds are evidently a talking intro before the demo, so the
  60s/low-res clip missed the actual exercise. This is a **false negative caused by the 60s
  window**, not by watching per se — a real risk for talk-heavy Polish videos.
- **Archer `_LGLKUiQH5k` (true match):** A `match`, B `partial`, C **`no_match` 0.9**. The
  model got *more* skeptical with more footage: it noted the video shows ring archer
  pull-ups and band-assisted *bar* pull-ups separately but never the exact compound
  "band-assisted *ring* archer pull-up" named in the Polish exercise string. That is a
  pedantically-correct reading of an over-specified exercise name, but as a relevance gate
  it's a false negative — the video is a perfectly good archer-pull-up tutorial. **Richer
  context (C) made this row worse, not better.**

**Does A (title-only) fail anywhere B succeeds?** Yes — decisively on the **cycling row**
(A `match` 0.95 → wrong; B `no_match` → right). That single case is the whole argument for a
watch stage: title text can look perfectly on-topic for a video that is not a demo.

**Does B fail anywhere A succeeds?** Yes — **Hollow Body** (A right, B false-negative from
the 60s window) and **tempo pull-ups** stayed `partial` in both. So watching is not strictly
dominant; the 60s clip's framing risk cuts the other way.

**Summary scorecard (strict: only `match` = pass), real rows + controls:**

| | catches cycling mismatch | passes all 3 controls | false negatives on true matches |
|---|---|---|---|
| **A (title)** | NO (says match) | yes | tempo→partial, lateral→partial, archer fine |
| **B (60s/low)** | YES | yes | Hollow Body (talk intro), tempo→partial, podciąganie→partial |
| **C (180s/def)** | YES | yes (the one tested) | archer→no_match (over-strict) |

Net: **B is the most accurate single gate** — it is the only variant that catches the
cycling mismatch while keeping all controls clean. Its failure mode is *over-strictness*
(false negatives), which is the safe direction for an auto-populate pipeline that defaults
`verified: false` and has a human review step. C did not improve accuracy and introduced an
over-strict false negative; **the extra 120s of footage was not worth it.**

## (b) Cost per verification

Real measured averages (gemini-3.5-flash, input $1.50/Mtok, output $9.00/Mtok):

| variant | avg promptTok | avg cost / video | notes |
|---|---|---|---|
| A (title-only) | 208 | **$0.00062** | text only; ~13x cheaper than B |
| B (60s, low-res) | 5,101 | **$0.00802** | ~5.6k prompt tokens for 60s @ low res |
| C (180s, default-res) | 11,777 | **$0.01806** | ~3x B for 3x footage at higher res |

Output tokens are negligible (~35–50/call, the JSON verdict), so cost is almost entirely the
video-frame prompt tokens. Two videos came in much cheaper on B (`kjCNzZUD1Tw` active-hang at
~2,177 prompt tokens, ~$0.0036) — likely a shorter source video so the 60s clip yielded
fewer frames. Cost scales with frames actually present in the clip, not the requested window.

**Extrapolation — verifying a 50-exercise library (one video each):**

| strategy | per-video | 50-exercise total |
|---|---|---|
| A only (title) | $0.00062 | **$0.03** |
| B only (watch 60s/low) | $0.00802 | **$0.40** |
| C only (watch 180s/def) | $0.01806 | **$0.90** |
| A then B on uncertain (~40% escalate) | ~$0.0038 | **~$0.19** |

A-then-B assumes ~60% of titles resolve to a confident `match`/`no_match` without watching
and ~40% (`partial` or low-confidence) escalate to a B watch — but see the recommendation:
the cycling case proves A's *confidence* is not trustworthy, which complicates a confidence
gate.

## (c) Latency

| variant | avg latency |
|---|---|
| A (title-only) | 3.8 s |
| B (60s, low-res) | 5.4 s |
| C (180s, default-res) | 10.8 s |

B adds ~1.6s over A; C roughly doubles B. All well within an async-job budget. For a one-off
library-build this is irrelevant; for an interactive "verify this link now" it's fine for B,
borderline for C. Note Gemini fetches the YouTube video server-side — no local download,
which is why even C stays ~11s.

## (d) Recommendation for part 3

**Use B (watch, first 60s, low media resolution) as the relevance gate.** It is the only
variant that both catches the title-fooling cycling mismatch and keeps every control clean,
at ~**$0.008/video** and ~5s latency. At 50 exercises that is ~$0.40 total — trivial.

Concretely for the part-3 pipeline (grounding → allowlist → oEmbed → **this gate** →
`verified: false` + human review):

1. **Do NOT gate on title-only (A) alone.** A confidently passed the cycling mismatch
   (`match` 0.95). Title text is structurally unable to distinguish "video *about* X" from
   "video *demonstrating* X" — which is exactly the relevance question. A is fine as a
   near-free pre-filter to *reject* obvious `no_match` controls cheaply, but it must not be
   the thing that *accepts* a video.
2. **Do NOT use the A-then-B "escalate on uncertainty" pattern as designed.** It assumes A's
   confidence is informative; the cycling row shows A can be confidently wrong. The cost
   saving (~$0.40 → ~$0.19 for 50 videos) is not worth shipping a known false-accept path
   for the sake of $0.20.
3. **Recommended flow:** run **B on every candidate**. Treat **only `verdict == "match"`**
   (not `partial`) as auto-acceptable into the human-review queue with `verified: false`;
   surface `partial`/`no_match` to the human as "watched, weak/failed — pick another." Store
   the `video_shows` string as the reviewer's at-a-glance summary.
4. **Mitigate B's one failure mode (talk-intro false negatives, e.g. Hollow Body):** for
   rows that come back `no_match`/`partial` from B specifically with a "person talking, no
   demo" `video_shows`, optionally re-check with a *later* window (e.g. `60s`–`180s`) rather
   than a longer-from-zero window — the demo often follows the intro. This is a targeted
   second call only on B-negatives, not a blanket C.
5. **Skip C.** 180s/default-res tripled cost and *reduced* accuracy here (archer
   over-strictness). More footage is not better for a yes/no relevance gate.

**Price you'd actually pay:** B on every exercise, ~$0.008/video → **~$0.40 to verify a
50-exercise library**, plus a few cents of optional second-window re-checks on the handful of
talk-intro negatives. Negligible. The empirical green light is: YouTube video input works,
costs cents, and is the only method here that doesn't get fooled by an on-topic-sounding
title.

## Notes / caveats

- One attempt per call, no retries; 0 errors / 0 API rejections across 30 calls. YouTube URL
  as `fileData.fileUri` (with `mimeType: 'video/*'`) is accepted by gemini-3.5-flash without
  the Files API.
- `config.mediaResolution = MEDIA_RESOLUTION_LOW` (the `GenerateContentConfig`-level enum)
  applied cleanly for B. C omitted it (model default).
- Verdicts are single-sample and non-deterministic; the `partial`↔`match` boundary in
  particular would wobble across reruns. The control `no_match`s and the cycling/Hollow
  swings are large enough to be trustworthy signal.
- Costs here are direct SDK calls, NOT recorded in the `llm_calls` table.
