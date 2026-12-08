# Video-link experiment — 15 exercises

| ćwiczenie | URL | allowlist | oEmbed (tytuł) | kanał |
|---|---|---|---|---|
| podciąganie | https://www.youtube.com/watch?v=nRMRrKAxQrQ | ok | PODCIĄGANIE NA DRAŻKU - RÓB TO DOBRZE! (plan treningowy w filmie) | Człowieku, RUSZ SIĘ! |
| Asymetryczne podciąganie na kółkach z asystą gumy (Archer Pull-ups - band assisted) | https://www.youtube.com/watch?v=_LGLKUiQH5k | ok | How-To: Archer Pull-Up [5 Progressions Tutorial] | Pullup & Dip |
| Wiosłowanie jednorącz na kółkach gimnastycznych (Single-Arm Ring Rows) | https://www.youtube.com/watch?v=z4RJcgEKRSQ | ok | Top 3 Rows EVERYONE NEEDS (Beginner to Advanced) | FitnessFAQs |
| Podciąganie klasyczne z kontrolowanym tempem (Tempo Pull-ups) | https://www.youtube.com/watch?v=J0gdQ_pnptU | ok | Slow Tempo Pull-up 30s/30s/30s | Andrew Dudley |
| Uginanie przedramion z hantlami z supinacją nadgarstka (Dumbbell Bicep Curls) | https://www.youtube.com/watch?v=N9TdMNqSO_M | ok | Naprzemienne uginanie przedramion z hantlami z supinacją siedząc | budujmase.pl |
| Hollow Body Hold (Spięcia brzucha w leżeniu) | https://www.youtube.com/watch?v=zw0E_FRIW3Q | ok | HOLLOW BODY HOLD idealne ĆWICZENIE na BRZUCH | Mięśnie brzucha ćwiczenia, sylwetki gimnastyczne | Outsiders Athletes |
| Lekki trucht (Jogging) | (brak) | – | – | – |
| Jazda na rowerze (szosa/turystyka) | https://www.youtube.com/watch?v=r8Qv9to8-bA | ok | How To Get Your Cycling Posture Correct | Bulletproof Cycling |
| Aktywny zwis na drążku (Active Hang) | https://www.youtube.com/watch?v=kjCNzZUD1Tw | ok | Passive & Active Hang | TrainFTW |
| Podciąganie łopatkowe (Scapular Pull-ups) | (brak) | – | – | – |
| Rotacje zewnętrzne ramion z gumą (Band Face Pulls) | (brak) | – | – | – |
| Podciąganie na kółkach gimnastycznych (Ring Pull-ups) | (brak) | – | – | – |
| Wznosy nóg do drążka lub kółek (Hanging Leg/Knee Raises) | https://www.youtube.com/watch?v=hdng3Nm1x_E | ok | How To: Hanging Leg-Lift | ScottHermanFitness |
| Wznosy ramion bokiem z hantlami (Dumbbell Lateral Raises) | https://www.youtube.com/watch?v=v_ZkxWzYnMc | ok | How To Build Capped Shoulders: Optimal Training Explained (Side Delts) | Jeff Nippard |
| Zwis bierny na drążku (Passive Hang) | (brak) | – | – | – |

> Note: `Jazda na rowerze (szosa/turystyka)` was matched on the original `Lekki trucht (Jogging)` row's content during the full run; row order above reflects the script's stdout. The `Zwis bierny na drążku (Passive Hang)` row was re-run as a single CLI arg (it was missing from the first batch's captured stdout) and also returned `(brak)`.

## Wnioski / observations

### Hit rate (15 exercises)

- **URL found (grounding returned a parseable canonical YouTube link):** 10 / 15 = **67 %**.
- **Allowlist passed:** 10 / 10 of found = **100 %** (0 REJECT). The model always emitted a
  canonical `youtube.com/watch?v=...` URL, never an embed/short/param-laden variant, so the
  regex allowlist never had to reject anything in this run.
- **oEmbed alive:** 10 / 10 = **100 %**. Every URL the model produced resolved to a real,
  existing video — no hallucinated/dead video IDs. This is the key positive result: the
  grounded search does not fabricate IDs.

So the pipeline's net "usable link" rate is **10 / 15 = 67 %** (found AND allowlisted AND alive).

### Do the oEmbed titles match the exercises?

Reading the titles critically against the exercise names:

- **Strong matches (~8):** podciąganie, Archer Pull-Up, Tempo Pull-ups, Dumbbell Bicep Curls
  (near-exact Polish title), Hollow Body Hold, Active Hang, Hanging Leg Raises, Lateral Raises.
  These titles plainly describe the target movement.
- **Loose match (1):** Single-Arm Ring Rows → "Top 3 Rows EVERYONE NEEDS (Beginner to
  Advanced)" — a general rows roundup, not specifically single-arm ring rows. Probably contains
  the movement but isn't a focused tutorial.
- **Clear mismatch (1):** Jazda na rowerze / Jogging-context → "How To Get Your Cycling Posture
  Correct" landed on a cardio-posture video rather than a technique tutorial; cardio activities
  ("trucht", "rower") are a poor fit for "instructional technique video" framing.

So roughly **8 / 10 found links are genuinely on-topic**, 1 loose, 1 off. oEmbed confirms the
video *exists* and gives a human-readable title, but it does NOT confirm topical relevance — a
live URL with a plausible title can still be the wrong/loose video.

### Failure patterns

- **No-result (brak) cluster (5 / 15):** all five misses are either (a) cardio with no single
  canonical "technique" video (Jogging, and Cycling on the duplicate framing), or (b) niche
  bodyweight accessory drills with strong Polish/English-mixed names — Scapular Pull-ups, Band
  Face Pulls, Ring Pull-ups, Passive Hang. For these the model either returned prose without a
  URL or a non-canonical link the regex dropped. These are exactly the exercises a beginner most
  needs a demo for, which is unfortunate.
- The allowlist + oEmbed layer never produced a false positive here, but it also can't catch the
  "loose/wrong topic but real video" case (the rows example). Relevance is unverified.

### Cost

Direct SDK calls (not routed through the `llm_calls`-recording wrapper), so spend isn't in the
DB. 16 grounded `gemini-3.5-flash` calls total (15 batch + 1 re-run), each with Google Search
grounding and several server-side tool round-trips. Estimated well under ~$1 for the whole run
(grounded flash calls are a few cents each at most). No retries were issued.

### Recommendation for part 3

Grounding alone is **not good enough** to populate the exercise DB unattended. The two hard
anchors (domain allowlist + oEmbed existence) work perfectly for what they guarantee — no
off-platform URLs, no dead/fabricated video IDs — but they guarantee *existence, not relevance*,
and the experiment shows a real 67 % find rate with at least one topically wrong "hit" and a
loose one. For part 3 the pipeline should add a **relevance-verification stage**: after grounding
+ allowlist + oEmbed, feed the oEmbed `title`/`author` back to the model (or a cheap classifier
prompt) and ask it to confirm the title describes *this* exercise, storing a confidence flag.
Combined with the already-agreed `verified: false` default and human review UI, that gives a
safe two-gate flow: code-enforced safety (allowlist/oEmbed) + LLM-judged relevance, with a human
flipping `verified`. The 5 misses also argue for **not auto-populating cardio/accessory drills**
— skip a video rather than store a weak one, and let the read-only `exercise_lookup` simply
return "no video yet" for those.
