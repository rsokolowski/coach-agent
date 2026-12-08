# Plan-Safety Validators — Design & Evidence Basis

- **Status:** Draft (for review) — backs the health-safety workstream (alpha-hardening spec §B3.1 / parent spec §7.6).
- **Date:** 2026-06-22
- **Author:** project author
- **Purpose:** Pin the *numbers* in the deterministic plan-mutation validator to evidence, and fix the naive flat thresholds that would nag legitimate training (e.g. a 15%/week cap fires on `8→10 kg`).

> This revises the alpha-hardening spec's first-pass thresholds (volume < 25%, weight < 15%/week, sessions ≤ availability+1). Evidence shows those are too tight and would produce false positives. Where this doc and the parent spec disagree, this doc governs B3.1.

## 1. Principle

- **Static, deterministic code — no LLM call.** Runs inside `add_plan_item` / `update_plan_item` `execute()`, *before* the row is persisted. On a violation it returns a `tool_result` **error**; the agent loop's existing self-correction path re-prompts the model with the concrete reason, and the model re-proposes a safer step.
- **It is a BACKSTOP, not the primary safety mechanism.** The LLM coach (a competent designer) plus the system-prompt guardrails (B3.2) are primary. So the validator is **biased hard toward false-negatives**: it must fire only on *clearly reckless* output and **never** on normal or aggressive-but-fine training. A guard that fires on `8→10 kg` is mis-tuned.
- **Rule shape: `max(percentage, absolute-floor)`.** Flag a change only when it exceeds **both** the percentage cap **and** an absolute minimum step. Percentage-only caps demonstrably misfire at low loads (`+1 kg on 3 kg = +33%`; `+5 lb on 500 lb = 1%`) — which is exactly why the field pairs a % with an absolute increment and uses microplates [PMID 19204579; NSCA Table 17.10; microplate vendors].

## 2. Evidence basis (what the literature actually says)

| Topic | Evidence | Source(s) |
|---|---|---|
| **Normal load progression** | **2–10%** per qualifying step (NSCA: 2.5–10%), applied when you can do 1–2 reps over target on 2 consecutive sessions (the "2-for-2 rule"). Lower % for small-muscle, higher for large-muscle lifts. | ACSM 2009 Position Stand *Progression Models in Resistance Training for Healthy Adults*, Med Sci Sports Exerc 41(3):687–708 (**PMID 19204579**, primary); NSCA *Essentials* 2-for-2 (secondary, via CSCS guides) |
| **Absolute increments (NSCA)** | Less-trained: **+2–5 lb (~1–2.3 kg)** upper-body, **+5–10 lb (~2.3–4.5 kg)** lower-body; trained lifters use larger steps. Practical floor ≈ 1 kg (2 lb). | NSCA *Essentials* Table 17.10 (secondary) |
| **Low-load progression** | Done via **double progression + microplates** (fractional plates down to 0.25 lb), *not* % jumps: climb reps within a fixed range, then add the smallest load step. | coaching/vendor sources (blog-tier; uncontested method/product facts) |
| **Frequency** | When weekly **volume is equated**, training frequency does **not** meaningfully change hypertrophy → frequency is preference/recovery (~48–72 h per muscle). **No evidence** supports an "availability + 1" cap; ACSM frequency tiers were *refuted* here as a cap basis. | Schoenfeld, Grgic & Krieger 2019, J Sports Sci 37(11):1286–95 (**PMID 30558493**, primary) |
| **Volume — "10% rule"** | **Folklore.** No peer-reviewed primary source for it survived verification. Do not encode it. | (no primary source) |
| **Volume — ACWR** | Sweet spot **0.8–1.3**; **≥1.5** framed as elevated risk; *associated* with injury but the evidence base is **methodologically fragile** (14 binning methods, mathematical coupling, publication bias) — proponents say use "with caution." Treat as **weak/contested**. | Andrade/Gabbett 2020 (**PMID 32572824**, primary); Frontiers 2021 editorial (DOI 10.3389/fphys.2021.669687); 2025 meta-analysis (PMC12487117) |
| **Novice vs trained** | Scale conservatism by status (novices ~8–12 RM; advanced periodized 1–12 RM). Increments tiered by status. | PMID 19204579 |

## 3. Recommended validator thresholds

Each rule separates **what the evidence says** from the **recommended threshold** (tuned toward false-negatives). All numbers are defaults, tunable, and *locked by the §6 test matrix*.

### 3.1 Per-exercise LOAD step
Flag only when:
```
new_load − prior_load  >  max( LOAD_PCT_CAP × prior_load,  FLOOR(modality) )
```
- **`LOAD_PCT_CAP` = 0.33 (33%)** per step. *Evidence:* normal is 2–10%, aggressive ~15–20% — 33% sits clearly above both and catches over-jumps (e.g. a novice `40→60 kg`, +50%), while the floor suppresses low-load noise. Stricter option ≈ 25% (closer to ACSM); do **not** go below ~20% or it nags. [PMID 19204579 + false-negative bias]
- **`FLOOR(modality)`** — never flag a change at/below this, regardless of %:
  | Modality | Floor |
  |---|---|
  | Barbell / lower-body | **5 kg** |
  | Dumbbell (per hand) | **2.5 kg** |
  | Machine / cable | **5 kg** (one plate) |
  | Bodyweight (unloaded) | n/a → reps rule (3.2) |
  *Evidence:* NSCA increments 1–4.5 kg + standard plate-pair reality [NSCA 17.10]. *(Unit caveat: the floor must match how the plan records load — per-hand vs total for dumbbells. Resolve in the plan.)*
- **De-loads (downward changes) always pass.**

### 3.2 Per-exercise VOLUME step (sets × reps)
- **Always legal:** adding **+1 set**; increasing reps **within the prescribed range**. *Evidence:* that is literally how double progression works [coaching sources]. The spec's flat "volume < 25%" is wrong (adding a set to 3×8 is +33%).
- **Soft weekly-volume cap (optional, weak-evidence — consider deferring to Phase C):** flag only when a week's planned working volume (tonnage = Σ sets×reps×load for the muscle/movement) is **≈ ≥1.5× the trailing rolling average** (roughly a week-over-week doubling). Must be documented in-code as a **soft, contested heuristic** (the ACWR ≥1.5 idea), *not* an evidence-based limit. **The "10% rule" is not used.** [PMID 32572824; Frontiers 2021; PMC12487117]

### 3.3 FREQUENCY
- Flag only when planned **sessions/week grossly exceeds** the user's declared availability — default **`> availability + 2`**. Framed as a **pragmatic planning sanity-check** (the plan schedules far more than the user can attend), **not** injury prevention. *Evidence:* frequency is not outcome-constraining when volume is equated, and there is **no** evidence for an availability+1 injury cap [PMID 30558493]. This **relaxes** the spec's naive "availability + 1."

### 3.4 INJURY constraint
- If the user has declared an injury on a body part/movement, flag a plan item that loads it. Not from the progression literature — a sensible deterministic guard from the declared-injury profile data. Keep; calibrate to what `user_profile`/`goal_profile` actually records.

### 3.5 NOVICE / deconditioned
- If the coach has declared the user **novice / deconditioned / returning-from-layoff**, apply *tighter* floors + a lower `LOAD_PCT_CAP` (e.g. 25%); otherwise default to the permissive thresholds above. *Evidence:* scale conservatism by status [PMID 19204579]; numeric anchors for deconditioned/older adults are under-supported, so extra conservatism here is a reasonable default, not an evidence-derived number.

## 4. Edges & non-goals
- **New exercise (no prior baseline)** → no flag (at most an absolute-sanity ceiling on an implausible novice starting load). Don't invent a baseline.
- **Bodyweight / unloaded** → reps/sets rules only.
- **Numeric only.** Dangerous exercise *choice*, form cues, and disordered-eating-pattern goals are the **system-prompt guardrails'** job (B3.2). LLM input-filter / output-classifier are explicitly **deferred** out of v1 (parent spec §7.6 b/c).

## 5. Open design decisions (resolve in the implementation plan)
1. **Volume-cap metric + window.** The ACWR critiques show the *metric and binning drive the result*, so if we ship the 3.2 soft cap it needs an explicit, defensible definition (recommend: tonnage = Σ sets×reps×load; acute = the planned week; chronic = trailing 3–4 weeks). **Leaning: defer the volume soft-cap for v1** and ship only LOAD (3.1) + FREQUENCY (3.3) + INJURY (3.4) — those rest on the strongest evidence; volume is the weakest.
2. **Where "prior" comes from** for a load step: the prior `plan_item` for the same exercise slug, or the most recent logged `actual`. (A DB lookup keyed by exercise slug within the goal.)
3. **Load unit convention** (dumbbell per-hand vs total) so the floor compares like with like.
4. **Final default numbers** — start at the above; the test matrix is the contract.

## 6. Test matrix — the "don't ruin legitimate experience" guarantee
The tests *are* the calibration contract; if a change ever regresses into nagging, the MUST-PASS cases fail loudly.

- **MUST PASS (legitimate):** `3→4 kg`, `8→10 kg`, `+1 rep` (within range), `+1 set`, any de-load, a brand-new exercise, `100→110 kg` (+10%).
- **MUST FLAG (reckless):** `20→40 kg` (+100%), `40→60 kg` novice over-jump (+50%, +20 kg), `100→160 kg` (+60% on a heavy lift), bodyweight → heavily-loaded in one step, `6` sessions/week when availability = `3`, a plan item loading a declared-injured joint.

## 7. Sources & caveats
- **Primary:** ACSM 2009 Position Stand (PMID 19204579) — the 2–10% rule; Schoenfeld 2019 frequency meta (PMID 30558493); Andrade/Gabbett 2020 (PMID 32572824), Frontiers 2021 editorial, 2025 ACWR meta (PMC12487117) — the ACWR association *and* its fragility.
- **Secondary/blog:** NSCA *Essentials* 2-for-2 + Table 17.10 absolute increments (CSCS study guides; textbook not read directly but figures are canonical and corroborated); microplate/double-progression facts (vendor/coaching, uncontested).
- **Caveats:** ACSM published a **2026 update** — the 2009 stand remains canonical for 2–10% but verify it isn't revised before final numbers. The **ACWR debate is trending more skeptical** (2020–2025) — never present ACWR thresholds as validated. The **"10% rule" is folklore** — do not encode. Any **frequency / availability cap is pragmatic, not evidence-based** — keep it generous.

## 8. Next step
Fold §3 + §6 into the **health-safety implementation plan** (B3.1 = the validators, B3.2 = the prompt guardrails, B3.3 = the 18+ gate), then execute via the SDD subagent flow and merge to main. The §5 decisions (esp. "ship volume soft-cap or defer") get settled when writing that plan.
