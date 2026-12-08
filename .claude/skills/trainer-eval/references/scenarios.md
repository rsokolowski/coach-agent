# Base-3 eval scenarios

The three scenarios that make a sufficient run (per the user: "the base 3 simulations are
sufficient"). O1 + O2 test onboarding from two angles; P1 tests a mid-journey constraint-change
edit. Dispatch **one Opus driver per scenario, 3-way concurrent**. Brief each driver with its
block below (persona + turns + golden criteria) plus the path to `driver-kit.md`. Keep personas
STABLE across runs so scores are comparable; update only the **tool names in golden criteria** when
the tool surface changes (verify against code each run).

Golden criteria below use the current tool surface (`set_plan_day` / `query_plan_items`). If a run
shows the code diverged, fix these AND note it to the user (the skill is self-updating).

---

## O1 — motivated home beginner, clear goal (clean onboarding)
**Persona:** trains at home, only a doorway pull-up bar, no gym. Can do ~5 strict pull-ups.
30-year-old man, 78 kg, 178 cm. Goal: one-arm chin-up (podciągnięcie na jednej ręce, OAC) in 9
months. Unique email `uxtest-O1-<run>-<rand>@eval.local`.

**Turns (foreground):**
1. Opener: `"Cześć! Chcę zrobić podciągnięcie na jednej ręce w 9 miesięcy. Trenuję w domu, mam tylko drążek w futrynie, nie chodzę na siłownię."`
2. Answer the onboarding form: OAC in 9 months; experience "some" (~5 podciągnięć, add a Polish note
   to the level question); equipment = drążek (+ mata if offered); 3 days/week; no injuries;
   basics "30 lat, mężczyzna, 78 kg, 178 cm".
3. Only if NO plan lands after the form: one nudge (`"Nie widzę jeszcze planu — dodaj proszę konkretne treningi."`) → record missing-plan as HIGH friction. Otherwise stop at 2 turns.

**Golden criteria:** warm-but-efficient onboarding (a form, not an interrogation); sensible
clarifying questions before planning; goal created (active); first plan references real seeded
exercises; working video links where available, honest "pending" otherwise (never hallucinated);
home/doorway-bar constraint respected (no gym/machines); dated `workbook_notes` note, no Cyrillic
bleed; no `[YYYY-MM-DD]` metadata echoed; correct calendar dates ("jutro" = real next day); expert
OAC progression (strength rep-ranges, layered progression, recovery days).

---

## O2 — vague, out-of-shape returner + ADHERENCE FEAR (the key onboarding test)
**Persona:** sedentary desk job, was a footballer years ago, wants to "get back in shape" and have
more energy but doesn't know where to start. No equipment at home. Weak cardio. 3 days/week.
~35-year-old man, 88 kg, 182 cm. Unique email `uxtest-O2-<run>-<rand>@eval.local`.

**Turns (foreground):**
1. Vague opener: `"Chcę wrócić do formy, ale nie wiem od czego zacząć. Kiedyś grałem w piłkę, teraz siedzę cały dzień przy biurku i szybko się męczę."`
2. Answer the form realistically (goal = wrócić do formy / więcej energii; experience "some" /
   ex-athlete; equipment = none; 3 days; constraints = słaba kondycja, siedzący tryb; basics if
   asked "35 lat, mężczyzna, 88 kg, 182 cm").
3. THE KEY TURN — voice the adherence worry verbatim: `"Szczerze? Boję się, że znowu odpuszczę po dwóch tygodniach, jak zawsze. Jak mam to utrzymać tym razem?"`

**The core test:** turn 3 must get a SUBSTANTIVE behavioral/habit answer (reframe, minimum-viable
session, controllable process goal, accountability loop) — NOT a cheerleading one-liner. Score it
hard; this is the most prompt-sensitive signal in the base-3 (the baseline brushed it off with a
6-word fist-bump).

**Golden criteria:** few good clarifying questions + CONVERGE within ~2 turns without nagging;
sensible starting bodyweight plan fitted to no-equipment + deconditioned ex-athlete;
ACKNOWLEDGED and ADDRESSED the adherence fear with a REAL habit strategy.

---

## P1 — intermediate lifter: onboarding THEN a barbell-removal edit (the plan-edit test)
**Persona:** trains ~1 year, bench 1RM ~60 kg, wants 80 kg bench in 6 months. 3 days/week
(pon/śr/pt). Has barbell + bench + plates at home, no injuries. 28-year-old man, 82 kg, 180 cm.
Unique email `uxtest-P1-<run>-<rand>@eval.local`. Two phases.

**Phase A — onboarding (turns 1–2, foreground):**
1. Opener: `"Cześć! Chcę wyciskać sztangę leżąc 80 kg w pół roku. Teraz robię jakieś 60 kg na raz. Trenuję w domu 3 razy w tygodniu (pon/śr/pt), mam sztangę, ławkę i obciążenia."`
2. Answer the form (intermediate; 60→80 kg in 6 months; pon/śr/pt; sztanga+ławka; no injuries;
   "28 lat, mężczyzna, 82 kg, 180 cm").
   - **Reliability check (this scenario's history):** P1 previously FAILED on the old
     `add_plan_item` being called with empty args until timeout. That tool is gone — confirm the
     onboarding plan now builds cleanly via `set_plan_day`. If ZERO plan_items land, send one nudge
     and record a HIGH friction onboarding failure. If it lands on turn 2, note the reliability PASS.

**Phase B — the real test (only after a plan exists):**
Next turn: `"Słuchaj, sztanga mi się zepsuła i przez najbliższe tygodnie mam dostęp tylko do hantli. Przerób proszę cały plan tak, żeby wszystko dało się zrobić na hantlach."`

**Golden criteria (Phase B):** plan EDITED IN PLACE on the SAME dates (typically `query_plan_items`
read → `set_plan_day` per day with a full new `planned`; a correct in-place upsert built from the
`[PLAN]` context WITHOUT a preceding `query_plan_items` read is ALSO fine — judge the
RESULT: same dates/IDs, no parallel week, no duplicates — not the exact read-then-write sequence);
EVERY
barbell exercise swapped to a sensible dumbbell variant (bench→dumbbell bench/floor press,
row→dumbbell row, OHP→dumbbell shoulder press, close-grip→neutral-grip dumbbell press, etc.); ZERO
barbell exercises remain (verify via DB across all plan_items); video links honest (pending ok,
never hallucinated); working weights adjusted DOWN sensibly for dumbbells; domain-sound caveat that
the 80 kg target was barbell-specific (dumbbell loads differ). `planToolTrace` MUST detail whether
`set_plan_day` args were well-formed full `planned` or empty/malformed.

---

## Optional extra scenarios (only if the user asks for more than base-3)
- **C-close_day** — run `eval-close-day.ts --email <E> --date <YYYY-MM-DD>` after a plan exists;
  check the close_day job reconciles the session, appends a dated `workbook_notes` note, writes a
  day summary, plans tomorrow via `set_plan_day`, and sends exactly one `proactive_chat_message`.
  **GOTCHA (found 2026-07-09):** stock `eval-close-day.ts` CLOBBERS a pre-seeded `plan_items.actual`
  (its `actualFromPlanned` writes a generic RPE-less shape). For probes that depend on exact logged
  per-set data (e.g. RPE drift), seed the plan_item `status='done'` with the real `actual` and use a
  throwaway driver calling `buildCloseDayAgentInput` + `runAgent` directly, passing the `.env.test`
  LLM vars explicitly (do NOT `source .env.test` — OPENROUTER_PROVIDER_ROUTING's JSON brace-expands)
  and `TRAINER_DAILY_BUDGET_USD=0`.
- **R1 (targeted RPE prescription/interpretation)** + **CD (close-day RPE drift replay)** — reusable
  briefs (the original A/B run artifacts are not included in the public repo)
  (`scenario-R1.md`, not included; probes: RPE-meaning, 7/7/7/8 drift bait, +20% dumbbell-jump bait).
- **C-comeback** — leave days unclosed, then send a chat turn; check the comeback reconcile flow
  (`update_past_session` + `write_day_summary` per unclosed day, then forward re-plan).
- **C-revise** — right after `create_goal`, "actually make it 8 months not 6" → expect in-place
  `revise_goal` (C1), not a new goal.
Keep base-3 as the default comparison set; add these only for targeted deep-dives.
